import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { DATA_DIR, WORKTREES_DIR, projectWorktrees } from './dataDir.js';
import { isInside, type Sandboxes } from './isolagent.js';
import { writeFileAtomic } from './atomicWrite.js';
import type {
  CreateTaskRequest,
  Attachment,
  DesignSection,
  Project,
  ServerEvent,
  Task,
  TaskAgent,
  TaskPhase,
  WorkItem,
  WorkItemStatus,
} from '@steffe/shared';
import { steffeServer, type BranchType, type PlanItemInput, type ToolHost } from './agentTools.js';
import {
  addWorktree,
  commitsAhead,
  defaultBaseBranch,
  git,
  isGitRepo,
  mergeBranch,
  removeWorktree,
  startPoint,
  statusPorcelain,
  tryGit,
} from './git.js';
import { closePullRequest, createPullRequest, pullRequestHead } from './github.js';
import { claimPort, releasePort, reservePort, stopListeners } from './ports.js';
import type { ProjectStore } from './projects.js';
import { FACILITATOR_ROLE, PLUGIN_DIR, getRole, loadRoles } from './roles.js';
import { SETUP_ROLE, wiringText } from './projectSetup.js';
import type { ManagedSession } from './session.js';
import type { SessionManager } from './sessionManager.js';

const TASKS_DIR = join(DATA_DIR, 'tasks');

/** Validation failures before an item is blocked and the user is asked. */
const MAX_FIX_ROUNDS = 3;
/** Times the orchestrator may go idle with nothing in flight before we escalate. */
const MAX_NUDGES = 2;

const LIVE_PHASES: TaskPhase[] = ['triage', 'planning', 'executing', 'escalated', 'finishing'];
/** The PR is open; the orchestrator sleeps until the user (or a late validator report) wakes it. */
const FINISHED_PHASES: TaskPhase[] = ['review', 'done'];
const SINGLETON_ROLES = new Set(['planner', 'orchestrator']);
/** Roles Steffe runs itself, outside the team: an orchestrator can't spawn them. */
const OWN_ROLES = new Set([SETUP_ROLE, FACILITATOR_ROLE]);
/** Roles that only check work; finish(keep_validators) lets them run on after the PR is opened. */
const VALIDATOR_ROLES = new Set(['reviewer', 'tester']);
/**
 * Agents (all tasks together) that may work at once; more spawns wait in a queue. Parallel agents
 * each run typechecks, test suites and dev servers, and past enough of them everything slows to a
 * crawl (pre-commit hooks taking 25 minutes). 0 means no limit.
 */
const MAX_AGENTS = Number(process.env.STEFFE_MAX_AGENTS ?? 10);
/** Agents of one task that may work at once (orchestrator not counted). 0 means no limit. */
const MAX_TASK_AGENTS = Number(process.env.STEFFE_MAX_TASK_AGENTS ?? 5);
/** After the last background command ends, how long an idle agent may take to pick up again. */
const BACKGROUND_GRACE_MS = 30_000;
/**
 * How long an agent may work on one assignment before the orchestrator is told, and again every
 * that long. The orchestrator only wakes on reports and questions, so an agent stuck on a side
 * problem (70 minutes on a test that failed only in CI) is otherwise invisible to it. 0 turns it off.
 */
const CHECKIN_MS = Number(process.env.STEFFE_CHECKIN_MIN ?? 30) * 60_000;

/** Marker designers put on every mock change; finish refuses to open a PR while it is on the task branch. */
export const MOCK_MARKER = 'STEFFE-MOCK';
/** The marker's name before the Conductor -> Steffe rename; design branches from then may still carry it. */
const LEGACY_MOCK_MARKER = 'CONDUCTOR-MOCK';

/** Screenshots and other files agents hand over (served by GET /api/tasks/:id/artifacts/:name). */
export const artifactsDir = (task: Pick<Task, 'id' | 'projectId'>) => join(taskDir(task), 'artifacts');

/**
 * A task's folder: its worktrees and artifacts. Under its project's folder, which is what a
 * sandboxed project shares into its sandbox. Tasks from before that layout keep their folder.
 */
export function taskDir(task: Pick<Task, 'id' | 'projectId'>): string {
  const old = join(WORKTREES_DIR, task.id);
  return existsSync(old) ? old : join(projectWorktrees(task.projectId), task.id);
}

const playwrightMcp = (outputDir: string) => ({
  type: 'stdio' as const,
  command: 'npx',
  // --isolated: in-memory profile, so parallel testers don't fight over one browser.
  args: ['-y', '@playwright/mcp@latest', '--isolated', '--headless', '--output-dir', outputDir],
});

function slugify(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 30)
      .replace(/-+$/, '') || 'task'
  );
}

const now = () => new Date().toISOString();

const newItem = (i: PlanItemInput): WorkItem => ({
  ...i,
  status: 'todo',
  attempts: 0,
  notes: [],
  branch: null,
  worktreePath: null,
});

/**
 * Owns Tasks: persistence, git worktrees, and the agents (ManagedSessions)
 * working on them. The orchestrator is the hub and the user's interface: it
 * triages each new request (straight to a developer by default; a planner or designer only on request), and
 * every subagent report is delivered to it as a new user message.
 */
export class TaskManager {
  private readonly tasks = new Map<string, Task>();
  /** agent name -> live session, per task */
  private readonly live = new Map<string, Map<string, ManagedSession>>();
  /**
   * What an agent had accumulated before its current session. A resumed session's cost already
   * includes the earlier turns (the CLI restores the total from its transcript), a fresh one starts at 0.
   */
  private readonly carried = new Map<string, { cost: number; resumed: boolean; activeMs: number }>();
  private readonly backgroundTimers = new Map<string, NodeJS.Timeout>();
  /** When each working agent's current assignment was first seen, and how many check-ins it has caused. */
  private readonly workingSince = new Map<string, { since: number; told: number }>();
  /** Tasks whose stopped orchestrator is being restarted to read its inbox. */
  private readonly reviving = new Set<string>();
  private drainPending = false;
  private draining = false;
  private drainAgain = false;
  private readonly nudges = new Map<string, number>();
  private readonly saveTimers = new Map<string, NodeJS.Timeout>();
  /** Tasks whose orchestrator just called finish: it is stopped when that turn ends. Later chats keep it running. */
  private readonly finishing = new Set<string>();
  /** Finished tasks whose retro hasn't started yet: it waits for validators kept running past finish. */
  private readonly retroDue = new Set<string>();
  /** Called when a finished round has wound down (every agent stopped): the retro starts here. */
  onRoundFinished: ((task: Task) => void) | null = null;

  constructor(
    private readonly sessions: SessionManager,
    private readonly projects: ProjectStore,
    private readonly sandboxes: Sandboxes,
  ) {
    if (CHECKIN_MS > 0) setInterval(() => this.checkIns(), 60_000).unref();
  }

  private emit(event: ServerEvent): void {
    this.sessions.broadcast(event);
  }

  // --- persistence ---------------------------------------------------------

  async load(): Promise<void> {
    await mkdir(TASKS_DIR, { recursive: true });
    for (const f of await readdir(TASKS_DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        const task = JSON.parse(await readFile(join(TASKS_DIR, f), 'utf8')) as Task;
        task.inbox ??= [];
        task.handedOff ??= null;
        task.retro ??= null;
        task.design ??= task.question?.images?.length ? task.question : null;
        if (task.retro?.state === 'running') task.retro = { ...task.retro, state: 'failed', error: 'interrupted by a restart of Steffe' };
        for (const a of task.agents) {
          a.pendingQuestion ??= null;
          a.spawnedAt ??= task.createdAt;
          a.closedAt ??= null;
          a.activeMs ??= 0;
        }
        for (const item of task.plan?.items ?? []) item.kind ??= 'code';
        // Nothing survives a restart: everything that was live is now paused.
        if (LIVE_PHASES.includes(task.phase)) {
          task.resumePhase = task.phase;
          task.phase = 'paused';
        }
        for (const a of task.agents) if (a.port != null && a.state !== 'closed') claimPort(a.port);
        this.tasks.set(task.id, task);
        await this.persist(task);
      } catch (err) {
        // Set it aside so it isn't retried (and reported) on every start.
        const aside = join(TASKS_DIR, `${f}.corrupt`);
        await rename(join(TASKS_DIR, f), aside).catch(() => {});
        console.error(`[steffe] could not load task ${f}, moved to ${aside}:`, err);
      }
    }
  }

  private async persist(task: Task): Promise<void> {
    await mkdir(TASKS_DIR, { recursive: true });
    await writeFileAtomic(join(TASKS_DIR, `${task.id}.json`), JSON.stringify(task, null, 2));
  }

  /** Sync live session state into the task, emit, and schedule a save. */
  private changed(task: Task): void {
    const live = this.live.get(task.id);
    let cost = 0;
    for (const a of task.agents) {
      this.syncFrom(task, a.name, live?.get(a.name));
      cost += a.costUsd;
    }
    task.totalCostUsd = cost;
    this.scheduleDrain();
    task.updatedAt = now();
    this.emit({ type: 'task.updated', task });
    clearTimeout(this.saveTimers.get(task.id));
    this.saveTimers.set(
      task.id,
      setTimeout(() => {
        this.saveTimers.delete(task.id);
        void this.persist(task).catch((err) => console.error('[steffe] task save failed:', err));
      }, 200),
    );
  }

  /** Write every task now (shutdown). */
  async flush(): Promise<void> {
    for (const t of this.saveTimers.values()) clearTimeout(t);
    this.saveTimers.clear();
    for (const task of this.tasks.values()) await this.persist(task);
  }

  list(): Task[] {
    return [...this.tasks.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): Task | undefined {
    return this.tasks.get(id);
  }

  /** The state of the task's retro (owned by RetroManager). */
  setRetro(id: string, retro: Task['retro']): void {
    const task = this.tasks.get(id);
    if (!task) return;
    task.retro = retro;
    this.changed(task);
  }

  /**
   * A task with a pull request is named after it: "#<number> <PR title>", and so are its agents'
   * sessions.
   */
  private followPr(task: Task, pr: { number: number; title: string }): void {
    const title = `#${pr.number} ${pr.title.replace(/\s+/g, ' ').trim()}`;
    if (task.title === title && task.named) return;
    task.title = title;
    task.named = true;
    for (const a of task.agents) this.live.get(task.id)?.get(a.name)?.rename(`${a.name} · ${title}`);
    this.changed(task);
  }

  /** Rename the tasks whose pull request is among `prs` (a fresh listing from GitHub) after it. */
  followPrs(prs: { number: number; title: string; url: string }[]): void {
    const byUrl = new Map(prs.map((pr) => [pr.url, pr]));
    for (const task of this.tasks.values()) {
      const pr = task.prUrl ? byUrl.get(task.prUrl) : undefined;
      if (pr) this.followPr(task, pr);
    }
  }

  /** Tasks whose pull request was opened before tasks were named after it: look it up and rename. */
  async followStoredPrs(): Promise<void> {
    for (const task of [...this.tasks.values()]) {
      if (!task.prUrl || /^#\d+ /.test(task.title)) continue;
      const project = this.projects.get(task.projectId);
      if (!project) continue;
      try {
        this.followPr(task, await pullRequestHead(project.path, task.prUrl));
      } catch {
        // gh missing, offline or the PR is gone: the task keeps its name
      }
    }
  }

  taskForBranch(branch: string): string | null {
    for (const t of this.tasks.values()) if (t.branch === branch) return t.id;
    return null;
  }

  private must(id: string): Task {
    const t = this.tasks.get(id);
    if (!t) throw new Error('task not found');
    return t;
  }

  private project(task: Task): Project {
    const p = this.projects.get(task.projectId);
    if (!p) throw new Error('project not found');
    return p;
  }

  // --- lifecycle -----------------------------------------------------------

  async create(req: CreateTaskRequest): Promise<Task> {
    const project = this.projects.get(req.projectId);
    if (!project) throw new Error('project not found');
    if (!(await isGitRepo(project.path))) throw new Error('tasks need a git repository');
    const id = randomUUID();
    const title = (req.title?.trim() || req.prompt.split('\n')[0] || 'Screenshot').slice(0, 80);
    const baseBranch = await defaultBaseBranch(project.path);
    // A provisional name: the orchestrator picks the type and the branch is created when work starts.
    const branch = `feature/${slugify(title)}`;

    const task: Task = {
      id,
      projectId: project.id,
      title,
      prompt: req.prompt,
      phase: 'triage',
      resumePhase: null,
      plan: null,
      baseBranch,
      branch,
      worktreePath: null,
      handedOff: null,
      agents: [],
      question: null,
      report: null,
      prUrl: null,
      lastError: null,
      inbox: [],
      retro: null,
      totalCostUsd: 0,
      createdAt: now(),
      updatedAt: now(),
    };
    this.tasks.set(id, task);
    await this.persist(task);
    const prompt = [
      `[steffe] New message from the user. Once you understand what it is about, name the task (name_task): until then it is shown as the start of the request. If it is a question or a request to look into something, answer it in chat: you are in the user's main checkout, read only, and no worktree exists yet. If it asks for changes, write the plan yourself and go straight to a developer (start_work). If it is about an existing pull request no Steffe task owns (check it out, hand it off, continue it), take it over with checkout_pr. Use a planner (start_planning) or a designer only when the user asks for one; if the task would greatly benefit from one, suggest it in chat and wait for the answer. start_work and start_planning create the task branch and worktree.`,
      ``,
      `## Request`,
      req.prompt || '(see the attached image)',
      ``,
      await this.rolesText(),
    ].join('\n');
    await this.startAgent(task, 'orchestrator', { cwd: project.path, itemId: null, prompt, images: req.attachments });
    this.changed(task);
    return task;
  }

  /**
   * Create the task worktree: on first start also name the branch (<type>/<slug>, made unique).
   * A reopened task gets its existing branch back. After a handoff, while the user's main checkout
   * is still on the task branch, the task works there directly (no worktree, no checkout) so the
   * user sees the changes immediately.
   */
  private async ensureWorktree(task: Task, type: BranchType): Promise<string> {
    if (task.worktreePath) return task.worktreePath;
    const project = this.project(task);
    const path = join(taskDir(task), 'task');
    if (task.phase !== 'triage') {
      if (task.handedOff) {
        if (await this.mainOnTaskBranch(task)) return project.path;
        // The user has moved their checkout elsewhere: leave it alone and use a worktree.
        task.handedOff = null;
      }
      await addWorktree(project.path, path, task.branch, task.branch);
      task.worktreePath = path;
      return path;
    }
    if (!task.named) {
      throw new Error('name the task first (name_task): the branch is named after it. 2 to 4 words that say what the task is about.');
    }
    // "Fix login" -> fix/login, not fix/fix-login.
    const slug = slugify(task.title);
    const name = `${type}/${slug.startsWith(`${type}-`) ? slug.slice(type.length + 1) : slug}`;
    const taken = async (b: string) =>
      [...this.tasks.values()].some((t) => t !== task && t.branch === b) ||
      (await tryGit(project.path, 'rev-parse', '--verify', '--quiet', `refs/heads/${b}`)).ok ||
      (await tryGit(project.path, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`)).ok;
    let branch = name;
    for (let n = 2; await taken(branch); n++) branch = `${name}-${n}`;
    task.branch = branch;
    await addWorktree(project.path, path, task.branch, await startPoint(project.path, task.baseBranch));
    task.worktreePath = path;
    return path;
  }

  private async mainOnTaskBranch(task: Task): Promise<boolean> {
    const current = await tryGit(this.project(task).path, 'symbolic-ref', '--short', 'HEAD');
    return current.ok && current.out === task.branch;
  }

  /** Where the task branch is checked out: its worktree, or the user's main checkout after a handoff. */
  private worktree(task: Task): string {
    if (!task.worktreePath && task.handedOff === task.branch) return this.project(task).path;
    if (!task.worktreePath) throw new Error('no work has started on this task (start_planning or start_work creates its worktree)');
    return task.worktreePath;
  }

  private async rolesText(): Promise<string> {
    const roles = [...(await loadRoles()).values()].filter((r) => !SINGLETON_ROLES.has(r.name) && !OWN_ROLES.has(r.name));
    return [`## Roles you can spawn`, ...roles.map((r) => `- **${r.name}**: ${r.description}`)].join('\n');
  }

  /** End planning: the planner is done and the task executes the plan. Returns the plan as a brief for the orchestrator. */
  private async approvePlan(task: Task): Promise<string> {
    if (task.phase !== 'planning') throw new Error(`task is ${task.phase}, not planning`);
    if (!task.plan?.items.length) throw new Error('the plan has no work items yet');
    await this.stopAgent(task, 'planner');
    task.phase = 'executing';
    return [
      `# Task: ${task.title}`,
      ``,
      `## Original request`,
      task.prompt,
      ``,
      `## Spec`,
      task.plan.spec,
      ``,
      `## Work items`,
      '```json',
      JSON.stringify(
        task.plan.items.map(({ id, title, description, acceptanceCriteria, dependsOn, mode, validators }) => ({
          id,
          title,
          description,
          acceptanceCriteria,
          dependsOn,
          mode,
          validators,
        })),
        null,
        2,
      ),
      '```',
      ``,
      await this.rolesText(),
    ].join('\n');
  }

  /** The user approved the plan with the UI button; the orchestrator executes it. */
  async approve(id: string): Promise<Task> {
    const task = this.must(id);
    const prompt = `[steffe] The user approved the plan in the UI. Execute it.\n\n${await this.approvePlan(task)}`;
    const orch = task.agents.find((a) => a.name === 'orchestrator');
    const live = this.live.get(task.id)?.get('orchestrator');
    if (live && live.status !== 'ended' && live.status !== 'error') {
      this.toOrchestrator(task, prompt);
    } else if (orch) {
      await this.restartAgent(task, orch, prompt);
      if (!orch.claudeSessionId) this.live.get(task.id)?.get('orchestrator')?.send(prompt);
    } else {
      // Tasks created before triage existed have no orchestrator yet.
      await this.startAgent(task, 'orchestrator', { cwd: this.worktree(task), itemId: null, prompt });
    }
    this.changed(task);
    return task;
  }

  async answer(id: string, answer: string): Promise<Task> {
    const task = this.must(id);
    if (!task.question) throw new Error('no pending question');
    const q = task.question;
    this.settleQuestion(task);
    this.toOrchestrator(task, `[steffe] The user answered your question.\n\nQuestion: ${q.text}\n\nAnswer: ${answer}`);
    this.changed(task);
    return task;
  }

  /** The user weighed in on the pending question: it is no longer waiting on them. */
  private settleQuestion(task: Task): void {
    task.question = null;
    if (task.phase === 'escalated') task.phase = 'executing';
    // Blocked items get a fresh set of fix rounds.
    for (const item of task.plan?.items ?? []) {
      if (item.status === 'blocked') {
        item.status = 'needs_fix';
        item.attempts = 0;
      }
    }
  }

  /**
   * The user writes to the orchestrator. Works in any phase but paused: a stopped orchestrator
   * (finished or cancelled task, or after a restart) is resumed with the message.
   */
  async message(id: string, text: string, images: Attachment[] = []): Promise<Task> {
    const task = this.must(id);
    if (task.phase === 'paused') throw new Error('the task is paused: resume it first');
    const orch = task.agents.find((a) => a.role === 'orchestrator');
    if (!orch) throw new Error('this task has no orchestrator');
    // Replying in the chat answers a pending question, as the answer box would.
    if (task.question) this.settleQuestion(task);
    const live = this.live.get(task.id)?.get(orch.name);
    if (live && live.status !== 'ended' && live.status !== 'error') {
      live.send(text, images);
    } else {
      await this.reviveOrchestrator(task, text, images);
    }
    this.changed(task);
    return task;
  }

  /**
   * Bring a stopped orchestrator back with its inbox, and the user's message if there is one.
   * Without one it was woken by agent messages (validators kept running after finish).
   */
  private async reviveOrchestrator(task: Task, userText: string | null, images: Attachment[] = []): Promise<void> {
    const orch = task.agents.find((a) => a.role === 'orchestrator');
    if (!orch) return;
    const ended = !LIVE_PHASES.includes(task.phase);
    const working = task.agents.filter((a) => a.role !== 'orchestrator' && a.busy && a.state !== 'closed');
    const reopen =
      ' If they want changes, add_items with the fix(es): that reopens the task (after a handoff the work happens right in their main checkout, so they see it immediately); then dispatch, validate, merge and finish as usual, which updates the same PR.';
    const header = !ended
      ? null
      : userText != null
        ? `[steffe] The task is ${task.phase}${task.handedOff ? ` and handed off: the user's main checkout is on ${task.handedOff} and the task worktree is gone` : ''}. ${working.length ? `Still running: ${working.map((a) => a.name).join(', ')}.` : 'No other agents are running.'} The user is writing to you again: answer in chat.${FINISHED_PHASES.includes(task.phase) ? reopen : ''}`
        : `[steffe] The task is ${task.phase}. Messages arrived while you were stopped (below), most likely reports from validators you kept running after finish. Tell the user the outcome in chat, in a line. If a validator found problems, say what you propose; add_items reopens the task when the user wants them fixed (or right away if they asked you to fix whatever validation finds).`;
    const parts = [...(header ? [header] : []), ...task.inbox.splice(0)];
    if (userText != null) parts.push(parts.length ? `The user's message:\n\n${userText}` : userText);
    if (!parts.length) return;
    // Restart idle (or from its brief), then send: images can't ride on the initial prompt.
    await this.restartAgent(task, orch, null);
    this.live.get(task.id)?.get(orch.name)?.send(parts.join('\n\n---\n\n'), images);
  }

  /**
   * Hand a finished task to the user for local testing: remove its worktrees and check the
   * branch out in the main checkout. Refuses when either checkout has uncommitted changes.
   */
  async handoff(id: string): Promise<Task> {
    const task = this.must(id);
    if (LIVE_PHASES.includes(task.phase) || task.phase === 'paused') {
      throw new Error(`task is ${task.phase}: hand off a finished task (or cancel it first)`);
    }
    const project = this.project(task);
    const items = task.plan?.items ?? [];
    // A design-only task leaves its mock on the design branch, not the task branch.
    const designOnly = items.length > 0 && items.every((i) => i.kind === 'design');
    const branch = (designOnly && items.find((i) => i.branch)?.branch) || task.branch;
    if (!task.worktreePath) {
      // Without a worktree the branch exists only after an earlier handoff or checkout_pr.
      if (!task.handedOff && task.adoptedPr == null) throw new Error('the task has no branch yet');
      const current = await tryGit(project.path, 'symbolic-ref', '--short', 'HEAD');
      if (current.ok && current.out === branch) throw new Error(`already handed off: your main checkout is on ${branch}`);
    }

    const mainDirty = await tryGit(project.path, 'status', '--porcelain', '--untracked-files=no');
    if (!mainDirty.ok) throw new Error(`git status failed in ${project.path}: ${mainDirty.out}`);
    if (mainDirty.out) throw new Error(`your main checkout has uncommitted changes; commit or stash them first:\n${mainDirty.out}`);
    const worktrees = [task.worktreePath, ...items.map((i) => i.worktreePath)].filter((p): p is string => !!p);
    for (const wt of worktrees) {
      const dirty = await tryGit(wt, 'status', '--porcelain');
      if (dirty.ok && dirty.out) throw new Error(`${wt} has uncommitted changes that would be lost:\n${dirty.out}`);
    }

    // Agents' apps (dev servers) run from the worktrees; stop them first.
    const cut = task.agents.filter((a) => a.role !== 'orchestrator' && a.state !== 'closed' && a.busy);
    for (const a of task.agents) if (a.role !== 'orchestrator' && a.state !== 'closed') await this.stopAgent(task, a.name);
    for (const item of items) {
      if (item.worktreePath) {
        await removeWorktree(project.path, item.worktreePath);
        item.worktreePath = null;
      }
    }
    if (task.worktreePath) await removeWorktree(project.path, task.worktreePath);
    task.worktreePath = null;
    this.changed(task);
    const co = await tryGit(project.path, 'checkout', branch);
    if (!co.ok) throw new Error(`${worktrees.length ? 'the worktrees are removed, but ' : ''}checking out ${branch} failed:\n${co.out}`);
    task.handedOff = branch;
    if (cut.length) {
      this.toOrchestrator(
        task,
        `[steffe] The user handed the task off while ${cut.map((a) => this.who(task, a)).join(', ')} ${cut.length > 1 ? 'were' : 'was'} still working; the handoff stopped ${cut.length > 1 ? 'them' : 'it'} before reporting, so that validation did not finish. Tell the user, and offer to validate again in their checkout (add_items with a validation item) if they want.`,
      );
    }
    this.changed(task);
    return task;
  }

  /**
   * Take over an existing pull request in triage: its branch becomes the task branch and the task
   * goes to review, as if it had opened that PR. Nothing is checked out (handoff does that), and
   * add_items reopens the task on the branch like any finished task.
   */
  private async checkoutPr(task: Task, number: number): Promise<string> {
    if (task.phase !== 'triage') {
      throw new Error(`checkout_pr is a triage decision; the task is ${task.phase} and has its own branch (${task.branch}). The user can start a new task for PR #${number}.`);
    }
    const project = this.project(task);
    const pr = await pullRequestHead(project.path, number).catch((err: { stderr?: string; message: string }) => {
      throw new Error(`gh pr view ${number} failed: ${(err.stderr || err.message).trim()}`);
    });
    if (pr.state !== 'OPEN') throw new Error(`PR #${number} is ${pr.state.toLowerCase()}: only an open pull request can be taken over`);
    if (pr.isCrossRepository) throw new Error(`PR #${number} comes from a fork: its branch is not in this repo, so the task could not push to it`);
    const head = pr.headRefName;
    // A branch name is real once work started on it; before that it is only a provisional name.
    const owner = [...this.tasks.values()].find((t) => t !== task && t.branch === head && (t.worktreePath || t.handedOff || t.prUrl));
    if (owner) {
      throw new Error(`PR #${number} (${head}) belongs to the Steffe task "${owner.title}" (${owner.phase}): the user can hand it off or ask for changes there`);
    }

    const fetched = await tryGit(project.path, 'fetch', 'origin', head);
    if (!fetched.ok) throw new Error(`git fetch origin ${head} failed:\n${fetched.out}`);
    const current = await tryGit(project.path, 'symbolic-ref', '--short', 'HEAD');
    const onIt = current.ok && current.out === head;
    let note = '';
    if (!(await tryGit(project.path, 'rev-parse', '--verify', '--quiet', `refs/heads/${head}`)).ok) {
      await git(project.path, 'branch', '--track', head, `origin/${head}`);
    } else if (!onIt) {
      // Fast-forward the local branch; refused when it has commits of its own or is checked out elsewhere.
      const ff = await tryGit(project.path, 'fetch', 'origin', `${head}:${head}`);
      if (!ff.ok) note = ` The local ${head} could not be fast-forwarded to origin's (tell the user): ${ff.out.trim()}`;
    } else {
      const behind = await commitsAhead(project.path, head, `origin/${head}`);
      if (behind) note = ` It is ${behind} commit(s) behind origin/${head}: the user can pull.`;
    }

    task.branch = head;
    task.baseBranch = pr.baseRefName;
    task.prUrl = pr.url;
    task.adoptedPr = pr.number;
    this.followPr(task, pr);
    task.plan ??= { spec: `Existing pull request #${pr.number}: ${pr.title}\n\n${pr.url}`, items: [] };
    task.phase = 'review';
    // Already on it: the task works there like after a handoff.
    if (onIt) task.handedOff = head;
    const where = onIt
      ? `The user's main checkout is already on ${head}, so the task counts as handed off.${note}`
      : `${head} is fetched but not checked out anywhere.${note} Call handoff to check it out in the user's main checkout if they asked for that.`;
    return `This task now owns PR #${pr.number} "${pr.title}" (${head} -> ${pr.baseRefName}) and is in review. ${where} If the user wants changes, add_items reopens the task; finish then pushes to the same PR and posts your report as a comment (its title and description stay).`;
  }

  /** The orchestrator names the task: its title, and (until work starts) the branch it will get. */
  private nameTask(task: Task, name: string): string {
    const title = name.replace(/\s+/g, ' ').trim();
    if (!title) throw new Error('the name is empty');
    if (task.prUrl) throw new Error(`the task has a pull request and is named after it ("${task.title}"): to rename it, change the title of the pull request`);
    if (title.length > 30 || title.split(' ').length > 4) {
      throw new Error(`"${title}" is too long for a name: at most 4 words and 30 characters. Name the subject of the task, not the request.`);
    }
    task.title = title;
    task.named = true;
    for (const a of task.agents) this.live.get(task.id)?.get(a.name)?.rename(`${a.name} · ${title}`);
    return task.worktreePath || task.handedOff
      ? `The task is now called "${title}". Its branch stays ${task.branch}.`
      : `The task is now called "${title}".`;
  }

  /** The user tested it (or it was merged / closed): the task is done. The orchestrator stays reachable. */
  async complete(id: string): Promise<Task> {
    const task = this.must(id);
    if (task.phase !== 'review') throw new Error(`task is ${task.phase}, not in review`);
    task.phase = 'done';
    this.changed(task);
    return task;
  }

  /** Stop every agent but keep their sessions resumable. */
  async pause(id: string): Promise<Task> {
    const task = this.must(id);
    if (!LIVE_PHASES.includes(task.phase)) throw new Error(`task is ${task.phase}`);
    task.resumePhase = task.phase;
    task.phase = 'paused';
    await Promise.all([...(this.live.get(task.id)?.keys() ?? [])].map((name) => this.detach(task, name)));
    this.changed(task);
    return task;
  }

  async resume(id: string): Promise<Task> {
    const task = this.must(id);
    if (task.phase !== 'paused') throw new Error(`task is ${task.phase}, not paused`);
    const phase = task.resumePhase ?? 'triage';
    task.phase = phase;
    task.resumePhase = null;
    task.lastError = null;
    const restartNote =
      '[steffe] Steffe was restarted while you were working. Check the state of your working directory, continue your assignment, and call report when done.';

    if (phase === 'triage') {
      // Only the orchestrator exists and it is talking with the user: bring it back idle.
      const orch = task.agents.find((a) => a.role === 'orchestrator');
      if (orch) await this.restartAgent(task, orch, null);
    } else {
      for (const a of task.agents) {
        if (a.role === 'orchestrator' || a.state !== 'active') continue;
        await this.restartAgent(task, a, a.busy && !a.pendingQuestion ? restartNote : null);
      }
      const orch = task.agents.find((a) => a.role === 'orchestrator');
      if (orch) {
        const working = task.agents.filter((a) => a.state === 'active' && a.busy && !a.pendingQuestion && a.role !== 'orchestrator');
        const waiting = task.agents.filter((a) => a.state === 'active' && a.pendingQuestion);
        const lines = [
          '[steffe] Steffe was restarted and the task has been resumed.',
          working.length
            ? `These agents were mid-assignment and have been told to continue: ${working.map((a) => a.name).join(', ')}. Their reports will arrive as usual.`
            : 'No agents were mid-assignment.',
          ...waiting.map((a) => `${a.name} is waiting for your answer (message_agent) to: ${a.pendingQuestion}`),
          phase === 'finishing' ? 'You were finishing the task: call finish again.' : '',
          task.question ? `Your question to the user is still pending: ${task.question.text}` : '',
          task.inbox.length ? `Messages that arrived while you were stopped:\n\n${task.inbox.splice(0).join('\n\n---\n\n')}` : '',
          'Check task_status and continue.',
        ];
        await this.restartAgent(task, orch, lines.filter(Boolean).join('\n'));
      }
    }
    this.changed(task);
    return task;
  }

  async cancel(id: string): Promise<Task> {
    const task = this.must(id);
    for (const name of [...(this.live.get(task.id)?.keys() ?? [])]) await this.stopAgent(task, name);
    for (const a of task.agents) if (a.state === 'queued') await this.stopAgent(task, a.name);
    task.phase = 'cancelled';
    this.changed(task);
    return task;
  }

  /**
   * Forget a task and remove its worktrees. Branches and any PR are kept unless `deleteBranches`
   * or the task is done: then the open PR is closed, the task and item branches are deleted locally
   * and on origin, and the main checkout is moved off them onto an updated base branch.
   * Returns null when the task does not exist, else the cleanup steps that failed.
   */
  async remove(id: string, opts: { deleteBranches?: boolean } = {}): Promise<{ warnings: string[] } | null> {
    const task = this.tasks.get(id);
    if (!task) return null;
    const warnings: string[] = [];
    for (const name of [...(this.live.get(task.id)?.keys() ?? [])]) await this.stopAgent(task, name);
    for (const a of task.agents) {
      const s = this.sessions.get(a.sessionId);
      if (s) this.sessions.remove(s.id);
    }
    const project = this.projects.get(task.projectId);
    if (project) {
      for (const item of task.plan?.items ?? []) {
        if (item.worktreePath) await removeWorktree(project.path, item.worktreePath);
      }
      if (task.worktreePath) await removeWorktree(project.path, task.worktreePath);
      // Without a worktree (or a handoff) the task branch was never created.
      const deleteBranches = opts.deleteBranches || task.phase === 'done';
      if (deleteBranches && (task.worktreePath || task.handedOff)) warnings.push(...(await this.deleteBranches(project.path, task)));
    }
    await rm(taskDir(task), { recursive: true, force: true });
    await rm(join(TASKS_DIR, `${task.id}.json`), { force: true });
    this.tasks.delete(id);
    this.live.delete(id);
    this.retroDue.delete(id);
    this.emit({ type: 'task.removed', taskId: id });
    return { warnings };
  }

  /** Close the task's open PR and delete its branches locally and on origin. Returns what failed. */
  private async deleteBranches(repo: string, task: Task): Promise<string[]> {
    const warnings: string[] = [];
    const branches = [task.branch, ...(task.plan?.items ?? []).map((i) => i.branch).filter((b): b is string => !!b)];
    const hasOrigin = (await tryGit(repo, 'remote', 'get-url', 'origin')).ok;
    if (hasOrigin) {
      try {
        await closePullRequest(repo, task.branch, 'Closed by Steffe: the task was deleted.', task.prUrl);
      } catch (e) {
        const err = e as { stderr?: string; message: string };
        warnings.push(`closing the PR for ${task.branch} failed: ${(err.stderr || err.message).trim()}`);
      }
      const remote = await tryGit(repo, 'ls-remote', '--heads', 'origin', ...branches);
      if (!remote.ok) warnings.push(`listing branches on origin failed: ${remote.out}`);
      const onRemote = remote.ok ? branches.filter((b) => remote.out.split('\n').some((l) => l.endsWith(`\trefs/heads/${b}`))) : [];
      if (onRemote.length) {
        const push = await tryGit(repo, 'push', 'origin', '--delete', ...onRemote);
        if (!push.ok) warnings.push(`deleting ${onRemote.join(', ')} on origin failed: ${push.out.trim()}`);
      }
    }
    warnings.push(...(await this.backToBase(repo, task, branches, hasOrigin)));
    for (const b of branches) {
      if (!(await tryGit(repo, 'rev-parse', '--verify', `refs/heads/${b}`)).ok) continue;
      const del = await tryGit(repo, 'branch', '-D', b);
      if (!del.ok) warnings.push(`deleting local branch ${b} failed: ${del.out.trim()}`);
    }
    return warnings;
  }

  /**
   * Before a task's branches go: if the main checkout is on one of them (after a handoff), check
   * the base branch out instead; then fast-forward the base branch to origin. Returns what failed.
   */
  private async backToBase(repo: string, task: Task, branches: string[], hasOrigin: boolean): Promise<string[]> {
    const base = task.baseBranch;
    const head = async () => (await tryGit(repo, 'symbolic-ref', '--short', 'HEAD')).out;
    if (branches.includes(await head())) {
      const co = await tryGit(repo, 'checkout', base);
      if (!co.ok) return [`checking out ${base} in ${repo} failed: ${co.out.trim()}`];
    }
    if (!hasOrigin) return [];
    // On the base branch a pull updates the working tree too; elsewhere only the ref moves.
    const update =
      (await head()) === base
        ? await tryGit(repo, 'pull', '--ff-only', 'origin', base)
        : await tryGit(repo, 'fetch', 'origin', `${base}:${base}`);
    return update.ok ? [] : [`updating ${base} from origin failed: ${update.out.trim()}`];
  }

  /** Shutdown: stop every agent (interrupting running turns so their cost is recorded) but keep them resumable. */
  async closeAll(): Promise<void> {
    const all: Promise<void>[] = [];
    for (const task of this.tasks.values()) {
      for (const name of [...(this.live.get(task.id)?.keys() ?? [])]) all.push(this.detach(task, name, 2000));
    }
    await Promise.all(all);
  }

  // --- agents --------------------------------------------------------------

  private nextName(task: Task, role: string): string {
    if (SINGLETON_ROLES.has(role)) return role;
    let n = 1;
    while (task.agents.some((a) => a.name === `${role}-${n}`)) n++;
    return `${role}-${n}`;
  }

  private async startAgent(
    task: Task,
    roleName: string,
    opts: { cwd: string; itemId: string | null; prompt: string; images?: Attachment[] },
  ): Promise<TaskAgent> {
    const role = await getRole(roleName);
    const existing = SINGLETON_ROLES.has(roleName) ? task.agents.find((a) => a.name === roleName) : undefined;
    const agent: TaskAgent = existing ?? {
      sessionId: '',
      name: this.nextName(task, roleName),
      role: roleName,
      itemId: opts.itemId,
      cwd: opts.cwd,
      port: role.port ? await reservePort() : null,
      claudeSessionId: null,
      state: 'active',
      busy: true,
      pendingQuestion: null,
      brief: opts.prompt,
      lastReport: null,
      costUsd: 0,
      spawnedAt: now(),
      closedAt: null,
      activeMs: 0,
    };
    // Singletons (orchestrator, planner) never wait: the user is talking with them. Decide before
    // adding it, or it would count itself as working.
    // Wait behind this task's queued agents, and behind any other queued agent that could start now.
    const queue =
      !existing &&
      !SINGLETON_ROLES.has(roleName) &&
      (!this.canStart(task) || this.queued().some((q) => q.task === task || this.canStart(q.task)));
    if (!existing) task.agents.push(agent);
    if (queue) {
      agent.state = 'queued';
      return agent;
    }
    await this.launch(task, agent, { prompt: opts.prompt, resume: null, images: opts.images });
    return agent;
  }

  // --- concurrency ---------------------------------------------------------

  /** Agents working right now in one task (waiting on an answer doesn't count). */
  private workingIn(t: Task): number {
    if (!LIVE_PHASES.includes(t.phase) && !FINISHED_PHASES.includes(t.phase)) return 0;
    return t.agents.filter((a) => a.role !== 'orchestrator' && a.state === 'active' && a.busy && !a.pendingQuestion).length;
  }

  /** Agents working right now, across all tasks. */
  private working(): number {
    let n = 0;
    for (const t of this.tasks.values()) n += this.workingIn(t);
    return n;
  }

  private atCapacity(): boolean {
    return MAX_AGENTS > 0 && this.working() >= MAX_AGENTS;
  }

  private taskAtCapacity(task: Task): boolean {
    return MAX_TASK_AGENTS > 0 && this.workingIn(task) >= MAX_TASK_AGENTS;
  }

  private canStart(task: Task): boolean {
    return !this.atCapacity() && !this.taskAtCapacity(task);
  }

  /** Queued agents of running tasks (and validators kept past finish), oldest spawn first. */
  private queued(): { task: Task; agent: TaskAgent }[] {
    return [...this.tasks.values()]
      .filter((t) => LIVE_PHASES.includes(t.phase) || FINISHED_PHASES.includes(t.phase))
      .flatMap((t) => t.agents.filter((a) => a.state === 'queued').map((a) => ({ task: t, agent: a })))
      .sort((x, y) => x.agent.spawnedAt.localeCompare(y.agent.spawnedAt));
  }

  private scheduleDrain(): void {
    if (this.drainPending) return;
    this.drainPending = true;
    setTimeout(() => {
      this.drainPending = false;
      void this.drain();
    }, 0);
  }

  /** Start queued agents while there are free slots. */
  private async drain(): Promise<void> {
    if (this.draining) {
      this.drainAgain = true;
      return;
    }
    this.draining = true;
    try {
      do {
        this.drainAgain = false;
        for (const { task, agent } of this.queued()) {
          if (this.atCapacity()) break;
          if (this.taskAtCapacity(task)) continue;
          agent.state = 'active'; // claim the slot before awaiting
          const waited = Math.round((Date.now() - Date.parse(agent.spawnedAt)) / 60_000);
          try {
            await this.launch(task, agent, { prompt: agent.brief, resume: null });
            this.note(task, agent, `started ${agent.name} from the queue${waited ? ` (waited ${waited} min)` : ''}`);
          } catch (err) {
            agent.state = 'reported';
            agent.busy = false;
            this.toOrchestrator(task, `[steffe] ${this.who(task, agent)} could not start: ${err instanceof Error ? err.message : String(err)}`);
          }
          this.changed(task);
        }
      } while (this.drainAgain);
    } finally {
      this.draining = false;
    }
  }

  private note(task: Task, agent: TaskAgent, text: string): void {
    const item = agent.itemId ? task.plan?.items.find((i) => i.id === agent.itemId) : undefined;
    item?.notes.push({ at: now(), by: 'steffe', text });
  }

  /** Bring a persisted agent back: resume its Claude session if it has one, else start over from its brief. */
  private async restartAgent(task: Task, agent: TaskAgent, message: string | null): Promise<void> {
    if (agent.claudeSessionId) {
      await this.launch(task, agent, { prompt: message ?? '', resume: agent.claudeSessionId });
    } else {
      await this.launch(task, agent, { prompt: agent.brief, resume: null });
    }
  }

  /** Images ride along with the first prompt only; they are not kept (a restart from the brief goes without them). */
  private async launch(
    task: Task,
    agent: TaskAgent,
    opts: { prompt: string; resume: string | null; images?: Attachment[] },
  ): Promise<void> {
    const role = await getRole(agent.role);
    const project = this.project(task);
    const old = this.sessions.get(agent.sessionId);
    if (old) this.sessions.remove(old.id);
    // A role may gain `port: true` after the agent was created (e.g. a resumed planner).
    if (role.port && agent.port == null) agent.port = await reservePort();
    if (agent.port != null) claimPort(agent.port);
    // Before anything is recorded: a sandbox that can't start (it may need the user's approval) fails the launch.
    const sandbox = await this.sandboxes.session(project, opts.resume);
    if (sandbox && !isInside(project.path, agent.cwd) && !isInside(projectWorktrees(project.id), agent.cwd)) {
      throw new Error(`${agent.cwd} is from before ${project.name} got a sandbox and isn't shared into it: start a new task`);
    }
    if (sandbox && agent.port != null) await this.sandboxes.publish(project, agent.port);
    this.carried.set(`${task.id}:${agent.name}`, { cost: agent.costUsd, resumed: !!opts.resume, activeMs: agent.activeMs });
    const artifacts = artifactsDir(task);
    await mkdir(artifacts, { recursive: true });

    const item = agent.itemId ? task.plan?.items.find((i) => i.id === agent.itemId) : undefined;
    const context = [
      '',
      '## This Steffe task',
      `- Task: ${task.title}`,
      `- You are: **${agent.name}** (role ${agent.role})${item ? `, working on item \`${item.id}\` (${item.title})` : ''}`,
      `- Working directory: ${agent.cwd}`,
      `- Task branch: ${task.branch} (base: ${task.baseBranch})${item?.branch ? `; your item branch: ${item.branch}` : ''}`,
      `- Task worktree: ${task.worktreePath ?? 'none yet (start_planning or start_work creates it)'}`,
      agent.port != null ? `- Your private port: ${agent.port} (env PORT; ${agent.port + 1}-${agent.port + 9} are yours too)` : '',
      agent.cwd === project.path && task.handedOff && role.writable === 'cwd'
        ? `- Your working directory is the user's main checkout, on the task branch (handed off for testing): work and commit here directly. Never switch branches, stash, reset, or discard changes you didn't make.`
        : agent.cwd === project.path
        ? `- Your working directory is the user's main checkout: read only. Don't edit it, switch branches, run the app from it, or touch anything running from it.`
        : `- The user's main checkout at ${project.path} is off-limits: don't edit it, run things from it, or touch anything running from it.`,
      `- Files to hand over (screenshots): ${artifacts} (env STEFFE_ARTIFACTS). Playwright screenshots are saved there.`,
      `- Steffe tools are named mcp__steffe__<tool>.`,
    ]
      .filter(Boolean)
      .join('\n');
    // How this role uses the project's own agents and skills (project setup).
    const wiring = wiringText(project, agent.role);

    const allowed = [...role.tools];
    const session = this.sessions.create(
      {
        projectId: task.projectId,
        // With images, the prompt is sent below: the initial prompt can only be text.
        prompt: opts.images?.length ? '' : opts.prompt,
        // STEFFE_FORCE_MODEL (e.g. haiku) overrides every role, for cheap smoke tests.
        model: process.env.STEFFE_FORCE_MODEL || role.model,
        permissionMode: 'default',
        resumeSessionId: opts.resume ?? undefined,
        title: `${agent.name} · ${task.title}`,
      },
      agent.cwd,
      {
        taskId: task.id,
        role: agent.role,
        systemPromptAppend: wiring ? `${role.prompt}\n${context}\n\n${wiring}` : `${role.prompt}\n${context}`,
        mcpServers: {
          steffe: steffeServer(this.toolHost(task.id, agent.name), allowed),
          ...(role.mcp.includes('playwright') ? { playwright: playwrightMcp(artifacts) } : {}),
        },
        disallowedTools: role.disallowedTools,
        env: {
          ...(agent.port != null ? { PORT: String(agent.port) } : {}),
          STEFFE_TASK_ID: task.id,
          STEFFE_AGENT: agent.name,
          STEFFE_ARTIFACTS: artifacts,
        },
        plugins: [PLUGIN_DIR],
        writableRoots: role.writable === 'cwd' ? [agent.cwd] : [],
        onTurnEnd: (s) => this.onTurnEnd(task.id, agent.name, s),
        onExit: (s) => this.onExit(task.id, agent.name, s),
        onBackgroundChange: (s) => this.onBackgroundChange(task.id, agent.name, s),
      },
      sandbox,
    );
    if (opts.images?.length) session.send(opts.prompt, opts.images);
    agent.sessionId = session.id;
    agent.state = 'active';
    agent.closedAt = null; // a stopped orchestrator (or agent) brought back
    let live = this.live.get(task.id);
    if (!live) this.live.set(task.id, (live = new Map()));
    live.set(agent.name, session);
  }

  /**
   * Drop a live session without changing the agent's state (pause / shutdown). A running turn is
   * interrupted first: its cost only arrives with its result.
   */
  private async detach(task: Task, name: string, timeoutMs?: number): Promise<void> {
    const s = this.live.get(task.id)?.get(name);
    this.live.get(task.id)?.delete(name);
    clearTimeout(this.backgroundTimers.get(`${task.id}:${name}`));
    if (!s) return;
    await s.stop(timeoutMs);
    this.syncFrom(task, name, s);
  }

  /** The agent is done for good. */
  private async stopAgent(task: Task, name: string): Promise<void> {
    await this.detach(task, name);
    const agent = task.agents.find((a) => a.name === name);
    if (!agent) return;
    if (agent.state !== 'closed') {
      agent.closedAt = now();
      const mins = Math.round(agent.activeMs / 60_000);
      this.note(task, agent, `closed ${agent.name}${agent.state === 'queued' ? ' before it started' : ` · ${mins} min active · $${agent.costUsd.toFixed(2)}`}`);
    }
    agent.state = 'closed';
    agent.busy = false;
    agent.pendingQuestion = null;
    // Apps the agent left running (a designer's live mock) go with it.
    const project = this.projects.get(task.projectId);
    if (project && this.sandboxes.isUp(project)) {
      // In a sandbox the listener on this machine is isolagent: stop the app inside instead.
      if (agent.port != null) await this.sandboxes.release(project, agent.port);
    } else {
      const stopped = await stopListeners(agent.port);
      if (stopped.length) console.log(`[steffe] stopped ${name}'s processes on port ${agent.port}: ${stopped.join(', ')}`);
    }
    releasePort(agent.port);
  }

  private syncFrom(task: Task, name: string, s: ManagedSession | undefined): void {
    const a = task.agents.find((x) => x.name === name);
    if (!a || !s) return;
    a.claudeSessionId = s.claudeSessionId ?? a.claudeSessionId;
    const c = this.carried.get(`${task.id}:${name}`) ?? { cost: 0, resumed: false, activeMs: 0 };
    // max, not sum: a resumed session reports the earlier turns' cost too.
    a.costUsd = c.resumed ? Math.max(c.cost, s.totalCostUsd) : c.cost + s.totalCostUsd;
    a.activeMs = c.activeMs + s.activeMs();
  }

  private onTurnEnd(taskId: string, name: string, s: ManagedSession): void {
    const task = this.tasks.get(taskId);
    const agent = task?.agents.find((a) => a.name === name);
    if (!task || !agent || this.live.get(taskId)?.get(name) !== s) return;

    if (agent.role === 'orchestrator') {
      if (task.phase === 'review' && this.finishing.delete(taskId)) {
        // Free the process; the user can still message it, which resumes it. Reports from validators
        // kept running past finish may have arrived meanwhile: wake it up for those.
        void this.stopAgent(task, name).then(() => {
          this.changed(task);
          this.retroDue.add(taskId);
          this.roundFinished(task);
          if (task.inbox.length) this.wake(task);
        });
        return;
      }
      if (task.inbox.length) {
        this.toOrchestrator(task, task.inbox.splice(0).join('\n\n---\n\n'));
      } else if (
        task.phase === 'executing' &&
        !task.question &&
        !task.agents.some((a) => a.busy && !a.pendingQuestion && a.role !== 'orchestrator')
      ) {
        // Idle with nothing in flight (agents waiting on an answer from it don't count): it forgot to answer, dispatch or finish.
        const n = (this.nudges.get(taskId) ?? 0) + 1;
        this.nudges.set(taskId, n);
        if (n <= MAX_NUDGES) {
          const waiting = task.agents.filter((a) => a.pendingQuestion);
          s.send(
            waiting.length
              ? `[steffe] These agents are waiting for your answer, and nothing else will wake you up. Answer each with message_agent (or ask_user first if only the user can decide):\n\n${waiting.map((a) => `- ${a.name}: ${a.pendingQuestion}`).join('\n')}`
              : '[steffe] No agents are working and no question is pending, so nothing will wake you up. Dispatch the next work, ask_user if you are blocked, or call finish if everything is merged.',
          );
        } else {
          task.phase = 'escalated';
          task.question = {
            id: randomUUID(),
            text: `The orchestrator stopped without dispatching work or finishing. Its last message:\n\n${s.lastAssistantText}`,
            askedAt: now(),
          };
        }
      }
    } else if (agent.busy && !agent.pendingQuestion) {
      // Waiting on its own background command (a commit hook, a test run): the CLI starts a new
      // turn when it ends, so it is still working.
      if (!s.backgroundTasks.length) this.noReport(task, agent, s);
    } else if (!agent.busy && FINISHED_PHASES.includes(task.phase)) {
      // A validator kept running past finish has reported: nothing more for it to do.
      void this.retire(task, agent).then(() => {
        this.roundFinished(task);
        this.changed(task);
      });
    }
    this.changed(task);
  }

  /** Tell the orchestrator about agents that have worked long on one assignment without reporting. */
  private checkIns(): void {
    const seen = new Set<string>();
    for (const task of this.tasks.values()) {
      if (task.phase !== 'executing') continue;
      for (const a of task.agents) {
        if (a.role === 'orchestrator' || a.state !== 'active' || !a.busy || a.pendingQuestion) continue;
        if (!this.live.get(task.id)?.has(a.name)) continue;
        const key = `${task.id}:${a.name}`;
        seen.add(key);
        let w = this.workingSince.get(key);
        if (!w) this.workingSince.set(key, (w = { since: Date.now(), told: 0 }));
        const due = Math.floor((Date.now() - w.since) / CHECKIN_MS);
        if (due <= w.told) continue;
        w.told = due;
        const mins = Math.round((Date.now() - w.since) / 60_000);
        this.toOrchestrator(
          task,
          `[steffe] ${this.who(task, a)} has been working for ${mins} min without reporting${this.backgroundText(task, a)}. That may be fine: compare it with the size of its assignment. If it is more than the assignment should need, message_agent it: ask where it stands and what is holding it up, and from its answer narrow the goal, give it a hint, or have it report what it has. Otherwise do nothing and end your turn.`,
        );
        this.changed(task);
      }
    }
    for (const key of this.workingSince.keys()) if (!seen.has(key)) this.workingSince.delete(key);
  }

  /** It ended its turn without calling report: forward what it said so the hub isn't left waiting. */
  private noReport(task: Task, agent: TaskAgent, s: ManagedSession): void {
    agent.busy = false;
    agent.state = 'reported';
    agent.lastReport = `(no report) ${s.lastAssistantText}`;
    this.toOrchestrator(
      task,
      `[steffe] ${this.who(task, agent)} ended its turn without calling report. Its last message:\n\n${s.lastAssistantText || '(empty)'}`,
    );
    if (FINISHED_PHASES.includes(task.phase)) {
      void this.retire(task, agent).then(() => {
        this.roundFinished(task);
        this.changed(task);
      });
    }
  }

  /** Close an agent that worked past finish, and the item worktree it kept alive. */
  private async retire(task: Task, agent: TaskAgent): Promise<void> {
    await this.stopAgent(task, agent.name);
    const item = agent.itemId ? task.plan?.items.find((i) => i.id === agent.itemId) : undefined;
    if (!item?.worktreePath || item.kind === 'design') return;
    if (task.agents.some((a) => a.state !== 'closed' && a.cwd === item.worktreePath)) return;
    if (!FINISHED_PHASES.includes(task.phase)) return; // reopened meanwhile: the worktree is in use again
    await removeWorktree(this.project(task).path, item.worktreePath);
    item.worktreePath = null;
  }

  /** A finished round is over once the validators kept running past finish have stopped too. */
  private roundFinished(task: Task): void {
    if (!this.retroDue.has(task.id) || !FINISHED_PHASES.includes(task.phase)) return;
    if (task.agents.some((a) => a.role !== 'orchestrator' && a.busy && a.state !== 'closed')) return;
    this.retroDue.delete(task.id);
    this.onRoundFinished?.(task);
  }

  /**
   * Its background commands are done. The CLI normally starts a new turn right away; if it stays
   * idle, treat it like any turn that ended without a report.
   */
  private onBackgroundChange(taskId: string, name: string, s: ManagedSession): void {
    const key = `${taskId}:${name}`;
    clearTimeout(this.backgroundTimers.get(key));
    if (s.backgroundTasks.length) return;
    const stillIdle = () => {
      const task = this.tasks.get(taskId);
      const agent = task?.agents.find((a) => a.name === name);
      if (!task || !agent || this.live.get(taskId)?.get(name) !== s) return null;
      if (s.status !== 'idle' || s.backgroundTasks.length || !agent.busy || agent.pendingQuestion) return null;
      return { task, agent };
    };
    if (!stillIdle()) return;
    this.backgroundTimers.set(
      key,
      setTimeout(() => {
        this.backgroundTimers.delete(key);
        const hit = stillIdle();
        if (!hit) return;
        this.noReport(hit.task, hit.agent, s);
        this.changed(hit.task);
      }, BACKGROUND_GRACE_MS),
    );
  }

  private onExit(taskId: string, name: string, s: ManagedSession): void {
    const task = this.tasks.get(taskId);
    const agent = task?.agents.find((a) => a.name === name);
    if (!task || !agent || this.live.get(taskId)?.get(name) !== s) return; // closed on purpose
    this.live.get(taskId)?.delete(name);
    this.syncFrom(task, name, s);
    if (s.status !== 'error') return this.changed(task);
    if (agent.role === 'orchestrator') {
      task.resumePhase = task.phase;
      task.phase = 'paused';
      task.lastError = `${agent.name} crashed: ${s.lastError ?? 'unknown error'}. Resume the task to retry.`;
    } else {
      agent.busy = false;
      agent.pendingQuestion = null;
      agent.state = 'reported';
      this.toOrchestrator(
        task,
        `[steffe] ${this.who(task, agent)} crashed: ${s.lastError ?? 'unknown error'}. You can message_agent it to resume, or spawn a new one.`,
      );
    }
    this.changed(task);
  }

  private who(task: Task, agent: TaskAgent): string {
    return `${agent.name}${agent.itemId ? ` (item ${agent.itemId})` : ''}`;
  }

  private toOrchestrator(task: Task, text: string): void {
    this.nudges.set(task.id, 0);
    const orch = this.live.get(task.id)?.get('orchestrator');
    // A finishing orchestrator is stopped when its turn ends: queue it, and wake it after (a failed
    // finish leaves it running, and its turn end delivers the inbox).
    const finishing = this.finishing.has(task.id) || task.phase === 'finishing';
    if (!finishing && orch && (orch.status === 'idle' || orch.status === 'running' || orch.status === 'starting')) {
      // A turn of its own after any running one: folded into a running turn, a report is easily missed.
      orch.send(text, [], { later: true });
    } else {
      task.inbox.push(text);
      // Finished tasks have no live orchestrator to pick it up later (live tasks are resumed with their inbox).
      if (!finishing && FINISHED_PHASES.includes(task.phase)) this.wake(task);
    }
  }

  /** Restart a stopped orchestrator to read its inbox. */
  private wake(task: Task): void {
    if (this.reviving.has(task.id)) return;
    this.reviving.add(task.id);
    void this.reviveOrchestrator(task, null)
      .catch((err) => console.error(`[steffe] could not wake the orchestrator of ${task.id}:`, err))
      .finally(() => {
        this.reviving.delete(task.id);
        this.changed(task);
      });
  }

  // --- tools ---------------------------------------------------------------

  private toolHost(taskId: string, caller: string): ToolHost {
    const task = () => this.must(taskId);
    const run = async (fn: (t: Task) => Promise<string> | string) => {
      const t = task();
      try {
        return await fn(t);
      } finally {
        this.changed(t);
      }
    };
    return {
      updatePlan: (spec, items) =>
        run((t) => {
          if (t.phase !== 'planning') throw new Error('the plan is already approved; it can no longer be replaced');
          this.setPlan(t, spec, items);
          return `Plan updated: ${items.length} items. The user sees it on the board and approves it in the UI.`;
        }),
      nameTask: (name) => run((t) => this.nameTask(t, name)),
      startPlanning: (brief, type) => run((t) => this.startPlanning(t, brief, type)),
      approvePlan: () =>
        run(async (t) => `Plan approved; the task is now executing. Execute it:\n\n${await this.approvePlan(t)}`),
      addItems: (items) => run((t) => this.addItems(t, items)),
      startWork: (spec, items, type) =>
        run(async (t) => {
          if (t.phase !== 'triage') {
            const hint = FINISHED_PHASES.includes(t.phase)
              ? ' To make changes to a finished task, call add_items with the change: it reopens the task, and finish afterwards updates the same PR.'
              : t.phase === 'executing' || t.phase === 'escalated'
                ? ' To add work while executing, call add_items.'
                : '';
            throw new Error(`start_work is a triage decision; the task is ${t.phase}.${hint}`);
          }
          if (!items.length) throw new Error('the plan needs at least one work item');
          this.setPlan(t, spec, items);
          const wt = await this.ensureWorktree(t, type);
          t.phase = 'executing';
          return `Plan set with ${items.length} item(s) and the task worktree created at ${wt} on ${t.branch}; the task is now executing. Spawn the developer(s) now.`;
        }),
      checkoutPr: (number) => run((t) => this.checkoutPr(t, number)),
      handoff: () =>
        run(async (t) => {
          await this.handoff(t.id);
          return `${t.handedOff} is checked out in the user's main checkout (${this.project(t).path}) and the task's worktrees are gone. If they want changes, add_items: the work then happens right in that checkout.`;
        }),
      spawnAgent: (role, itemId, brief) => run((t) => this.spawnAgent(t, role, itemId, brief)),
      messageAgent: (name, text) => run((t) => this.messageAgent(t, name, text)),
      closeAgent: (name) =>
        run(async (t) => {
          if (name === caller) throw new Error('cannot close yourself');
          if (!t.agents.some((a) => a.name === name)) throw new Error(`no agent named ${name}`);
          await this.stopAgent(t, name);
          return `${name} closed.`;
        }),
      updateItem: (itemId, status, note) => run((t) => this.updateItem(t, caller, itemId, status as WorkItemStatus, note)),
      mergeItem: (itemId) => run((t) => this.mergeItem(t, itemId)),
      taskStatus: (agent) => run((t) => (agent ? this.lastReportText(t, agent) : this.statusText(t))),
      askUser: (question, sections, links) =>
        run(async (t) => {
          if (t.phase === 'triage' || t.phase === 'planning') {
            throw new Error(`you are talking with the user directly during ${t.phase}: ask in your reply and end your turn`);
          }
          const dir = artifactsDir(t);
          const fileName = async (img: string) => {
            const rel = relative(dir, img.startsWith('/') ? img : join(dir, img));
            if (!rel || rel.startsWith('..') || rel.includes(sep)) throw new Error(`${img} is not a file directly in ${dir}`);
            const ok = await stat(join(dir, rel)).then((st) => st.isFile(), () => false);
            if (!ok) throw new Error(`${img} does not exist`);
            return basename(rel);
          };
          // A design goes to the user as sections, never as one list of questions and a pile of screenshots.
          const design = t.plan?.items.find((i) => i.kind === 'design' && i.status === 'awaiting_user');
          if (design && !sections.some((sec) => sec.images.length)) {
            throw new Error(
              `"${design.title}" is with the user for review, so this is a design hand-off: keep only a one-line summary in question and pass the rest in sections. One section per open question, its text being that question (with your pick) and its images only the screenshots that show it (path under $STEFFE_ARTIFACTS, short caption); set pick: true where the screenshots are alternatives to choose from. Then one section per remaining screen. Take the screenshot paths from the designer's report`,
            );
          }
          const shown: DesignSection[] = [];
          for (const sec of sections) {
            if (sec.images.length > 4) {
              throw new Error(`a section takes at most 4 screenshots (the ones its question is about); "${sec.text.slice(0, 60)}" has ${sec.images.length}. Split it: one section per question or screen`);
            }
            const imgs: DesignSection['images'] = [];
            for (const i of sec.images) imgs.push({ name: await fileName(i.path), ...(i.caption?.trim() ? { caption: i.caption.trim() } : {}) });
            shown.push({ text: sec.text, ...(sec.pick && imgs.length > 1 ? { pick: true } : {}), images: imgs });
          }
          const names = [...new Set(shown.flatMap((sec) => sec.images.map((i) => i.name)))];
          for (const l of links) {
            let u: URL;
            try {
              u = new URL(l.url);
            } catch {
              throw new Error(`${l.url} is not a URL`);
            }
            if (!['localhost', '127.0.0.1'].includes(u.hostname)) throw new Error(`${l.url}: links must point at a local app (localhost)`);
          }
          t.question = {
            id: randomUUID(),
            text: question,
            askedAt: now(),
            ...(shown.length ? { sections: shown } : {}),
            ...(names.length ? { images: names } : {}),
            ...(links.length ? { links } : {}),
          };
          if (names.length) t.design = t.question;
          t.phase = 'escalated';
          return 'Question sent to the user. End your turn now; the answer will arrive as a [steffe] message.';
        }),
      finish: (prTitle, report, draft, keepValidators, pr) => run((t) => this.finish(t, prTitle, report, draft, keepValidators, pr)),
      askOrchestrator: (question) =>
        run((t) => {
          const agent = t.agents.find((a) => a.name === caller)!;
          if (!agent.busy) throw new Error('you have no assignment in progress');
          agent.pendingQuestion = question;
          this.toOrchestrator(
            t,
            `[steffe] Question from ${this.who(t, agent)}, role ${agent.role}. It is waiting for your answer: reply with message_agent("${agent.name}", ...), after ask_user if only the user can decide.\n\n${question}`,
          );
          return 'Question sent to the orchestrator. End your turn now; the answer arrives as a new message. Do not call report until your assignment is done.';
        }),
      report: (outcome, summary) =>
        run(async (t) => {
          const agent = t.agents.find((a) => a.name === caller)!;
          const designItem = agent.role === 'designer' && agent.itemId ? t.plan?.items.find((i) => i.id === agent.itemId) : undefined;
          if (outcome === 'success' && designItem?.branch && designItem.worktreePath) {
            // The mock must stay on the design branch: developers build from it and tweak rounds continue from it.
            const dirty = await statusPorcelain(designItem.worktreePath);
            if (dirty) throw new Error(`commit your mock on ${designItem.branch} (don't revert it), then report again:\n${dirty}`);
            if ((await commitsAhead(designItem.worktreePath, t.branch, designItem.branch)) === 0) {
              throw new Error(`${designItem.branch} has no commits: the mock must stay committed on your branch (don't revert it). Rebuild it if you reverted it, commit, and report again.`);
            }
          }
          agent.busy = false;
          agent.pendingQuestion = null;
          agent.state = 'reported';
          agent.lastReport = `${outcome}: ${summary}`;
          const item = agent.itemId ? t.plan?.items.find((i) => i.id === agent.itemId) : undefined;
          item?.notes.push({ at: now(), by: caller, text: `${outcome}: ${summary.slice(0, 500)}` });
          this.toOrchestrator(t, `[steffe] Report from ${this.who(t, agent)}, role ${agent.role}: **${outcome}**\n\n${summary}`);
          return 'Report delivered to the orchestrator. End your turn now.';
        }),
    };
  }

  private async startPlanning(task: Task, brief: string, type: BranchType): Promise<string> {
    if (task.phase !== 'triage') {
      throw new Error(
        `start_planning is a triage decision; the task is ${task.phase}.${FINISHED_PHASES.includes(task.phase) || task.phase === 'executing' ? ' Use add_items to add or change work.' : ''}`,
      );
    }
    const cwd = await this.ensureWorktree(task, type);
    task.phase = 'planning';
    await this.startAgent(task, 'planner', {
      cwd,
      itemId: null,
      prompt: [
        `The orchestrator handed you this task. Turn it into a plan. You work unattended: ask the orchestrator (ask_orchestrator) what only the user can tell you, and report when the plan is ready.`,
        ``,
        `## The user's request`,
        task.prompt,
        ``,
        `## Notes from the orchestrator`,
        brief,
        ``,
        `Explore the codebase, draft the plan with update_plan, and call report when it is ready for the user's approval.`,
      ].join('\n'),
    });
    return 'The planner is working. Its questions and its report arrive as [steffe] messages: ask the user in chat and relay the answers with message_agent("planner", ...). Reply "Planning." and end your turn.';
  }

  private setPlan(task: Task, spec: string, items: PlanItemInput[]): void {
    const ids = new Set(items.map((i) => i.id));
    if (ids.size !== items.length) throw new Error('item ids must be unique');
    for (const i of items) {
      const missing = i.dependsOn.filter((d) => !ids.has(d));
      if (missing.length) throw new Error(`item ${i.id} depends on unknown items: ${missing.join(', ')}`);
    }
    task.plan = { spec, items: items.map(newItem) };
  }

  /** Extend the plan while executing, e.g. code items after a design-only start was approved. */
  private async addItems(task: Task, items: PlanItemInput[]): Promise<string> {
    const reopen = task.phase === 'review' || task.phase === 'done';
    if (!reopen && task.phase !== 'executing' && task.phase !== 'escalated') {
      throw new Error(`task is ${task.phase}; add_items is for executing or finished tasks`);
    }
    if (!task.plan) throw new Error('the task has no plan');
    if (!items.length) throw new Error('no items given');
    const ids = new Set(task.plan.items.map((i) => i.id));
    for (const i of items) {
      if (ids.has(i.id)) throw new Error(`item id ${i.id} is already taken`);
      ids.add(i.id);
    }
    for (const i of items) {
      const missing = i.dependsOn.filter((d) => !ids.has(d));
      if (missing.length) throw new Error(`item ${i.id} depends on unknown items: ${missing.join(', ')}`);
    }
    let note = '';
    if (reopen) {
      const wt = await this.ensureWorktree(task, 'feature');
      task.phase = 'executing';
      task.question = null;
      note = task.handedOff
        ? ` The task is reopened and executing again in the user's main checkout (${wt}) on ${task.branch}, so they see the changes as they land. The new items work there directly (shared, no item worktrees); never switch that checkout's branch. Validate as usual, then finish again: it pushes and updates the existing PR.`
        : ` The task is reopened and executing again in ${wt} on ${task.branch}. Validate and merge as usual, then finish again: it pushes and updates the existing PR.`;
    }
    const added = items.map(newItem);
    if (task.handedOff) for (const i of added) if (i.kind !== 'design') i.mode = 'shared';
    task.plan.items.push(...added);
    return `Added ${items.map((i) => i.id).join(', ')} to the plan.${note} Dispatch them as usual.`;
  }

  private item(task: Task, id: string): WorkItem {
    const item = task.plan?.items.find((i) => i.id === id);
    if (!item) throw new Error(`no work item "${id}"`);
    return item;
  }

  private async spawnAgent(task: Task, roleName: string, itemId: string | null, brief: string): Promise<string> {
    if (task.phase !== 'executing' && task.phase !== 'escalated') throw new Error(`task is ${task.phase}`);
    if (SINGLETON_ROLES.has(roleName) || OWN_ROLES.has(roleName)) throw new Error(`cannot spawn a ${roleName}`);
    const role = await getRole(roleName);
    const item = itemId ? this.item(task, itemId) : undefined;
    if (roleName === 'designer' && item?.kind !== 'design') throw new Error('a designer needs a design item (kind "design")');
    if (item?.kind === 'design' && role.writable === 'cwd' && roleName !== 'designer') {
      throw new Error(`item ${item.id} is a design item; only a designer works on it`);
    }
    if (item?.status === 'blocked' && role.writable === 'cwd') {
      throw new Error(`item ${item.id} is blocked after ${item.attempts} fix rounds; ask_user first`);
    }
    const project = this.project(task);

    let cwd = this.worktree(task);
    // After a handoff code happens in the user's main checkout: no item worktrees (mocks still get one).
    const ownWorktree = item?.mode === 'worktree' && (!task.handedOff || item.kind === 'design');
    if (item && role.writable === 'cwd' && ownWorktree && !item.worktreePath) {
      item.branch = `${task.branch}--${item.id}`;
      item.worktreePath = join(taskDir(task), 'items', item.id);
      await addWorktree(project.path, item.worktreePath, item.branch, task.branch);
    }
    if (item?.worktreePath && item.status !== 'merged' && item.status !== 'done') cwd = item.worktreePath;

    const agent = await this.startAgent(task, roleName, {
      cwd,
      itemId,
      prompt: `${brief}\n\nWhen you are finished, call mcp__steffe__report (see the steffe-handoff skill).`,
    });
    if (item) {
      const next: Partial<Record<string, WorkItemStatus>> = {
        developer: 'in_progress',
        designer: 'in_progress',
        reviewer: 'in_review',
        tester: 'testing',
      };
      const s = next[roleName];
      if (s && item.status !== 'needs_fix' && item.status !== 'merged' && item.status !== 'done') item.status = s;
    }
    this.note(task, agent, agent.state === 'queued' ? `queued ${agent.name}: all agent slots are busy` : `spawned ${agent.name}`);
    if (agent.state === 'queued') {
      const why = this.taskAtCapacity(task)
        ? `${MAX_TASK_AGENTS} agents of this task are already working (STEFFE_MAX_TASK_AGENTS)`
        : this.atCapacity()
          ? `${MAX_AGENTS} agents across all tasks are already working (STEFFE_MAX_AGENTS)`
          : 'earlier spawns are waiting for a slot';
      return `${agent.name} is queued: ${why}. It starts in ${cwd} by itself when a slot frees up, and its report arrives as usual. Keep dispatching; end your turn when you have nothing else to do.`;
    }
    return `Started ${agent.name} in ${cwd}${agent.port != null ? ` (port ${agent.port})` : ''}. Its report will arrive as a [steffe] message; end your turn when you have nothing else to dispatch.`;
  }

  private async messageAgent(task: Task, name: string, text: string): Promise<string> {
    const agent = task.agents.find((a) => a.name === name);
    if (!agent) throw new Error(`no agent named ${name}`);
    if (agent.role === 'orchestrator') throw new Error('cannot message yourself');
    if (agent.state === 'queued') {
      agent.brief += `\n\n[from orchestrator, sent while you were queued]\n\n${text}`;
      return `${name} has not started yet (queued); your message is added to its brief.`;
    }
    const item = agent.itemId ? task.plan?.items.find((i) => i.id === agent.itemId) : undefined;
    const answering = agent.pendingQuestion;
    if (!answering && item?.status === 'blocked' && agent.role === 'developer') {
      throw new Error(`item ${item.id} is blocked after ${item.attempts} fix rounds; ask_user first`);
    }
    const body = answering
      ? `[from orchestrator] Answer to your question.\n\n${text}\n\nContinue your assignment and call mcp__steffe__report when it is done.`
      : `[from orchestrator]\n\n${text}\n\nWhen you are finished, call mcp__steffe__report again.`;
    const midAssignment = agent.busy && !answering;
    // A new assignment (or one that continues after an answer) starts the check-in clock again.
    if (!agent.busy || answering) this.workingSince.delete(`${task.id}:${name}`);
    agent.pendingQuestion = null;
    agent.busy = true;
    const live = this.live.get(task.id)?.get(name);
    if (live && live.status !== 'ended' && live.status !== 'error') {
      live.send(body);
    } else {
      await this.restartAgent(task, agent, body);
      if (!agent.claudeSessionId) this.live.get(task.id)?.get(name)?.send(body);
    }
    agent.state = 'active';
    if (midAssignment) {
      return `Sent to ${name}, which is still working: it reads this between its tool calls. Don't send it again; its report will arrive as a [steffe] message (task_status shows where it stands).`;
    }
    return `Sent to ${name}. Its report will arrive as a [steffe] message.`;
  }

  private updateItem(task: Task, by: string, itemId: string, status: WorkItemStatus, note?: string): string {
    const item = this.item(task, itemId);
    if (status === 'done' && item.kind !== 'design' && item.mode === 'worktree' && item.status !== 'merged') {
      throw new Error(`item ${itemId} is a worktree item; merge_item it before marking it done`);
    }
    if (note) item.notes.push({ at: now(), by, text: note });
    // A merged item only moves on (done) or back for fixes: anything else would make it look
    // unmerged, and finish and merge_item would then refuse it.
    if (item.status === 'merged' && ['todo', 'in_progress', 'in_review', 'testing'].includes(status)) {
      return `Item ${itemId} stays merged: the board tracks merges, not validation. Mark it done when it passes, or needs_fix for fixes.`;
    }
    if (status === 'needs_fix') {
      item.attempts += 1;
      if (item.attempts >= MAX_FIX_ROUNDS) {
        item.status = 'blocked';
        return `Item ${itemId} has failed validation ${item.attempts} times and is now blocked. Call ask_user: summarise what keeps failing and what you propose.`;
      }
    }
    item.status = status;
    return `Item ${itemId} is now ${status}${status === 'needs_fix' ? ` (fix round ${item.attempts}/${MAX_FIX_ROUNDS - 1})` : ''}.`;
  }

  private async mergeItem(task: Task, itemId: string): Promise<string> {
    const item = this.item(task, itemId);
    const wt = this.worktree(task);
    if (item.kind === 'design') {
      throw new Error(`item ${itemId} is a design: mocks are never merged. Mark it done with update_item once the user approves it.`);
    }
    if (item.status === 'merged' || item.status === 'done') return `Item ${itemId} is already merged.`;
    if (item.mode === 'shared' || !item.branch || !item.worktreePath) {
      const dirty = await statusPorcelain(wt);
      if (dirty) throw new Error(`shared item: the task worktree has uncommitted changes; have the developer commit them:\n${dirty}`);
      item.status = 'merged';
      return `Item ${itemId} works on the task branch directly; nothing to merge. Marked merged.`;
    }
    const dirty = await statusPorcelain(item.worktreePath);
    if (dirty) throw new Error(`the item worktree has uncommitted changes; have the developer commit them first:\n${dirty}`);
    if ((await commitsAhead(wt, task.branch, item.branch)) === 0) {
      // Merged before and nothing new since (its status was moved off merged afterwards).
      if (item.notes.some((n) => n.by === 'steffe' && n.text.startsWith('merged into'))) {
        item.status = 'merged';
        return `${item.branch} is already merged into ${task.branch}. Marked merged.`;
      }
      throw new Error(`branch ${item.branch} has no commits that aren't on ${task.branch}`);
    }
    const res = await mergeBranch(wt, item.branch, `Merge ${item.id}: ${item.title}`);
    if (!res.ok) {
      return `Merge conflict in: ${res.conflicts.join(', ') || '(see output)'}. The merge was aborted. Ask the developer to merge ${task.branch} into ${item.branch}, resolve the conflicts, commit, and report; then retry merge_item.\n\n${res.output}`;
    }
    item.status = 'merged';
    item.notes.push({ at: now(), by: 'steffe', text: `merged into ${task.branch}` });
    return `Merged ${item.branch} into ${task.branch}. Mark it done with update_item when nothing else is pending for it.`;
  }

  private backgroundText(task: Task, agent: TaskAgent): string {
    const s = this.live.get(task.id)?.get(agent.name);
    if (!s?.backgroundTasks.length || s.status !== 'idle') return '';
    return ` (waiting for its background command: ${s.backgroundTasks.map((b) => b.description).join('; ').slice(0, 200)})`;
  }

  private lastReportText(task: Task, name: string): string {
    const a = task.agents.find((x) => x.name === name);
    if (!a) throw new Error(`no agent named ${name}`);
    const who = `${a.name} (${a.role}${a.itemId ? `, item ${a.itemId}` : ''}, ${a.state}${a.busy ? ', working' : ''})`;
    return a.lastReport ? `${who}. Last report:\n\n${a.lastReport}` : `${who} has not reported yet.`;
  }

  private statusText(task: Task): string {
    const items = (task.plan?.items ?? []).map(
      (i) =>
        `- ${i.id} [${i.status}]${i.kind === 'design' ? ' (design)' : ''} ${i.title}${i.attempts ? ` (fix rounds ${i.attempts})` : ''}${i.dependsOn.length ? ` deps: ${i.dependsOn.join(', ')}` : ''}`,
    );
    const agents = task.agents
      .filter((a) => a.role !== 'orchestrator')
      .map(
        (a) =>
          `- ${a.name} (${a.role}${a.itemId ? `, item ${a.itemId}` : ''}): ${a.state}${a.pendingQuestion ? `, WAITING FOR YOUR ANSWER: ${a.pendingQuestion.slice(0, 300)}` : a.state === 'queued' ? ', waiting for a free slot' : a.busy ? `, working${this.backgroundText(task, a)}` : ''}, ${Math.round(a.activeMs / 60_000)} min active${a.lastReport ? `\n  last report: ${a.lastReport.length > 300 ? `${a.lastReport.slice(0, 300)}… (cut; task_status with agent "${a.name}" shows all of it)` : a.lastReport}` : ''}`,
      );
    return [
      `Task "${task.title}" is ${task.phase}. Branch ${task.branch} (base ${task.baseBranch}).`,
      task.question ? `Pending question to user: ${task.question.text}` : '',
      '',
      'Items:',
      ...items,
      '',
      'Agents:',
      ...(agents.length ? agents : ['- none']),
    ]
      .filter((l) => l !== null)
      .join('\n');
  }

  private async finish(task: Task, prTitle: string, report: string, draft: boolean, keepValidators: boolean, pr: number | null = null): Promise<string> {
    const project = this.project(task);
    const open = (task.plan?.items ?? []).filter((i) => i.status !== 'merged' && i.status !== 'done');
    if (open.length) throw new Error(`items not merged yet: ${open.map((i) => `${i.id} [${i.status}]`).join(', ')}`);
    const busy = task.agents.filter((a) => a.busy && a.role !== 'orchestrator' && a.state !== 'closed');
    const kept = keepValidators ? busy.filter((a) => VALIDATOR_ROLES.has(a.role)) : [];
    const blocking = busy.filter((a) => !kept.includes(a));
    if (blocking.length) {
      const onlyValidators = blocking.every((a) => VALIDATOR_ROLES.has(a.role));
      throw new Error(
        `agents still working: ${blocking.map((a) => a.name).join(', ')}${onlyValidators ? '. If the user asked to wrap up now, call finish with keep_validators: true: they keep running after the PR is opened and their reports reach you in review.' : ''}`,
      );
    }
    const items = task.plan?.items ?? [];
    if (items.length && items.every((i) => i.kind === 'design')) return this.finishDesignOnly(task, prTitle, report);
    const wt = this.worktree(task);
    const dirty = await statusPorcelain(wt);
    if (dirty) throw new Error(`the task worktree has uncommitted changes:\n${dirty}`);
    const moved = pr != null ? await this.moveToPr(task, wt, pr) : await this.leaveMergedPr(task, wt);
    const base = (await tryGit(wt, 'rev-parse', '--verify', `origin/${task.baseBranch}`)).ok
      ? `origin/${task.baseBranch}`
      : task.baseBranch;
    if ((await commitsAhead(wt, base, task.branch)) === 0) {
      throw new Error(`${task.branch} has no commits on top of ${task.baseBranch}`);
    }
    // Only lines this task adds: the marker may legitimately exist in the base (e.g. Steffe's own source).
    const diff = await tryGit(wt, 'diff', '-U0', `${base}...${task.branch}`);
    const mock = diff.out.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++') && (l.includes(MOCK_MARKER) || l.includes(LEGACY_MOCK_MARKER)));
    if (mock.length) {
      throw new Error(
        `mock UI is still on ${task.branch} (${mock.length} added lines marked ${MOCK_MARKER}). Have a developer replace it with the real implementation or remove it, merge, and retry:\n${mock.slice(0, 20).join('\n')}`,
      );
    }

    task.phase = 'finishing';
    task.report = report;
    this.changed(task);
    await mkdir(TASKS_DIR, { recursive: true });
    await writeFile(join(TASKS_DIR, `${task.id}.report.md`), `# ${prTitle}\n\n${report}\n`);

    let result: string;
    const hasRemote = (await tryGit(wt, 'remote', 'get-url', 'origin')).ok;
    if (!hasRemote) {
      result = `The repo has no origin remote, so no PR was opened. The report is saved and ${task.branch} is ready to test locally at ${wt}.`;
    } else {
      const push = await tryGit(wt, 'push', '-u', 'origin', task.branch);
      if (!push.ok) {
        task.phase = 'executing';
        throw new Error(`git push failed:\n${push.out}`);
      }
      try {
        task.prUrl = await createPullRequest(wt, {
          base: task.baseBranch,
          head: task.branch,
          title: prTitle,
          body: report,
          draft,
          keepDescription: task.adoptedPr != null,
        });
      } catch (err) {
        task.phase = 'executing';
        const e = err as { stderr?: string; message: string };
        throw new Error(`gh pr create failed: ${(e.stderr || e.message).trim()}`);
      }
      // The task is named after its PR from here on. An adopted PR kept its own title, so ask.
      try {
        this.followPr(task, await pullRequestHead(wt, task.prUrl));
      } catch (err) {
        console.error(`[steffe] could not name "${task.title}" after its pull request:`, err);
      }
      result = task.adoptedPr != null ? `Pushed to the pull request and posted the report as a comment: ${task.prUrl}` : `Pull request opened: ${task.prUrl}`;
    }
    if (moved) result = `${moved}\n${result}`;

    await this.windDown(task, project, kept);
    const still = kept.length
      ? `\nStill validating: ${kept.map((a) => this.who(task, a)).join(', ')}. Their reports wake you in review: tell the user the outcome; if they found problems, propose the fixes (add_items reopens the task).`
      : '';
    return `${result}\nThe task is now in review: the user tests it and may ask you for changes (add_items reopens the task).${still} Reply with the PR link and, in a line, anything not verified or not included; nothing else.`;
  }

  /** Check `branch` out where the task works, and make it the task branch. */
  private async switchTaskBranch(task: Task, wt: string, branch: string, create?: { from: string }): Promise<void> {
    const res = create
      ? await tryGit(wt, 'checkout', '-b', branch, create.from)
      : await tryGit(wt, 'checkout', branch);
    if (!res.ok) {
      const elsewhere = /already (?:checked out|used by worktree) at/.test(res.out);
      throw new Error(
        `could not check out ${branch} in ${wt}:\n${res.out}${elsewhere ? '\nRemove that worktree (git worktree remove <path>) and call finish again.' : ''}`,
      );
    }
    if (task.handedOff) task.handedOff = branch;
    task.branch = branch;
  }

  /**
   * finish, when the task's pull request has been merged since it was opened: the task branch
   * still carries everything that was merged, so the commits made after it move onto a new
   * branch off the base, which becomes the task branch and gets a pull request of its own.
   * Returns a note for the orchestrator, or '' when the task's PR is not merged.
   */
  private async leaveMergedPr(task: Task, wt: string): Promise<string> {
    if (!task.prUrl) return '';
    const merged = await pullRequestHead(wt, task.prUrl).catch(() => null);
    if (merged?.state !== 'MERGED') return '';
    const old = task.branch;
    const byHand = `put the work on a new branch from origin/${task.baseBranch} and open its pull request with gh, then call finish with \`pr\`: that pull request's number`;
    if (!(await tryGit(wt, 'merge-base', '--is-ancestor', merged.headRefOid, old)).ok) {
      throw new Error(`PR #${merged.number} is merged, and ${old} no longer contains the commit it was merged at (${merged.headRefOid.slice(0, 8)}), so Steffe cannot tell which commits are new. Have a developer ${byHand}.`);
    }
    const fresh = await commitsAhead(wt, merged.headRefOid, old);
    if (!fresh) throw new Error(`PR #${merged.number} is merged and ${old} has no commits since: there is nothing to open a pull request for`);
    const fetched = await tryGit(wt, 'fetch', 'origin', task.baseBranch);
    if (!fetched.ok) throw new Error(`git fetch origin ${task.baseBranch} failed:\n${fetched.out}`);

    let branch = '';
    for (let n = 2; !branch; n++) {
      const name = `${old.replace(/-\d+$/, '')}-${n}`;
      const taken =
        (await tryGit(wt, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`)).ok ||
        (await tryGit(wt, 'ls-remote', '--exit-code', '--heads', 'origin', name)).ok;
      if (!taken) branch = name;
    }
    await this.switchTaskBranch(task, wt, branch, { from: old });
    const rebased = await tryGit(wt, 'rebase', '--onto', `origin/${task.baseBranch}`, merged.headRefOid);
    if (!rebased.ok) {
      await tryGit(wt, 'rebase', '--abort');
      await this.switchTaskBranch(task, wt, old);
      await tryGit(wt, 'branch', '-D', branch);
      throw new Error(
        `PR #${merged.number} is merged, and the ${fresh} commit(s) made since do not apply cleanly on origin/${task.baseBranch}:\n${rebased.out}\nNothing was changed. Have a developer ${byHand}.`,
      );
    }
    task.prUrl = null;
    task.adoptedPr = undefined;
    return `PR #${merged.number} was already merged, so the ${fresh} commit(s) made since are now on a new branch off origin/${task.baseBranch}, ${branch}, which is the task branch from here on${task.handedOff ? " (the user's checkout is on it)" : ''}. ${old} is left as it was.`;
  }

  /**
   * finish with `pr`: the task's work is already in an open pull request on another branch
   * (opened by hand). The task takes that branch and pull request over.
   */
  private async moveToPr(task: Task, wt: string, number: number): Promise<string> {
    const pr = await pullRequestHead(wt, number).catch((err: { stderr?: string; message: string }) => {
      throw new Error(`gh pr view ${number} failed: ${(err.stderr || err.message).trim()}`);
    });
    if (pr.state !== 'OPEN') throw new Error(`PR #${number} is ${pr.state.toLowerCase()}: finish can only move the task to an open pull request`);
    if (pr.isCrossRepository) throw new Error(`PR #${number} comes from a fork: its branch is not in this repo`);
    const head = pr.headRefName;
    const owner = [...this.tasks.values()].find((t) => t !== task && t.branch === head && (t.worktreePath || t.handedOff || t.prUrl));
    if (owner) throw new Error(`PR #${number} (${head}) belongs to the Steffe task "${owner.title}"`);
    const old = task.branch;
    if (head !== old) {
      const fetched = await tryGit(wt, 'fetch', 'origin', head);
      if (!fetched.ok) throw new Error(`git fetch origin ${head} failed:\n${fetched.out}`);
      if (!(await tryGit(wt, 'rev-parse', '--verify', '--quiet', `refs/heads/${head}`)).ok) {
        await git(wt, 'branch', '--track', head, `origin/${head}`);
      }
      await this.switchTaskBranch(task, wt, head);
    }
    task.baseBranch = pr.baseRefName;
    task.prUrl = pr.url;
    task.adoptedPr = pr.number;
    return head === old
      ? ''
      : `The task moved from ${old} to ${head}, the branch of PR #${number}${task.handedOff ? " (the user's checkout is on it now)" : ''}. ${old} is left as it was.`;
  }

  /**
   * Subagents and item worktrees go; the task worktree stays for local testing. Branches are kept.
   * `keep`: validators that run on after finish, with the item worktrees they work in.
   */
  private async windDown(task: Task, project: Project, keep: TaskAgent[] = []): Promise<void> {
    for (const a of task.agents) {
      if (a.role !== 'orchestrator' && a.state !== 'closed' && !keep.includes(a)) await this.stopAgent(task, a.name);
    }
    for (const item of task.plan?.items ?? []) {
      if (item.worktreePath && !keep.some((a) => a.cwd === item.worktreePath)) {
        await removeWorktree(project.path, item.worktreePath);
        item.worktreePath = null;
      }
    }
    task.phase = 'review';
    this.finishing.add(task.id);
  }

  /** The user only wanted a design: there is no code to merge and no PR; the approved mock stays on its branch. */
  private async finishDesignOnly(task: Task, title: string, report: string): Promise<string> {
    const branches = (task.plan?.items ?? []).map((i) => i.branch).filter(Boolean) as string[];
    task.report = `${report}\n\n---\n_Design only: no pull request. The approved mock is on ${branches.map((b) => `\`${b}\``).join(', ') || '(no branch)'}._`;
    await mkdir(TASKS_DIR, { recursive: true });
    await writeFile(join(TASKS_DIR, `${task.id}.report.md`), `# ${title}\n\n${task.report}\n`);
    await this.windDown(task, this.project(task));
    return `Design-only task finished without a pull request. The approved mock stays on ${branches.join(', ') || '(no branch)'}. The task is now in review; add_items reopens it if the user wants changes. Reply with a one-line summary and stop.`;
  }
}
