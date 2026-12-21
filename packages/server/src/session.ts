import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  getSessionMessages,
  query,
  type McpServerConfig,
  type Options,
  type PermissionResult,
  type Query,
  type SDKMessage,
  type SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { attachmentsDir } from './attachments.js';
import type {
  CreateSessionRequest,
  Attachment,
  PermissionRequest,
  ServerEvent,
  SessionDetail,
  SessionStatus,
  SessionSummary,
  TranscriptEntry,
} from '@steffe/shared';
import { InputQueue } from './inputQueue.js';
import { HOST_ENV, projectBaseEnv, type SessionSandbox } from './isolagent.js';
import { assistantEntry, historyEntry, localUserEntry, storedEntry, systemEntry, userEntry } from './transcript.js';

export type Emit = (event: ServerEvent) => void;

/** Appended to every session's system prompt, free sessions and agents alike. */
const STYLE = `# Writing style (Steffe)

Everything you write is read by a busy person. Keep it short:
- Lead with the point. Only what the reader needs to know or act on.
- No preambles, recaps, praise, sign-offs, offers ("let me know if…"), or filler.
- Bullets over paragraphs; one line each where possible. No headings in short replies.
- Don't restate the question or narrate what you did step by step.
- If it would need a "tl;dr", it is too long: write only the tl;dr.
This applies to chat replies, reports, questions, PR descriptions and notes.`;

/**
 * Extra configuration for sessions that run as a Steffe agent: inside a Task,
 * or a project's setup agent. Plain sessions (started from the UI) don't have one.
 */
export interface AgentSessionConfig {
  /** null for the project setup agent, which belongs to no task. */
  taskId: string | null;
  role: string;
  /** Appended to Claude Code's default system prompt. */
  systemPromptAppend: string;
  mcpServers?: Record<string, McpServerConfig>;
  disallowedTools?: string[];
  env?: Record<string, string>;
  /** Local plugin directories (Steffe's shared skills). */
  plugins?: string[];
  /**
   * Directories file-editing tools may write to. Anything else is denied.
   * Every other tool is auto-approved: task agents run unattended.
   */
  writableRoots: string[];
  /** Called whenever the agent finishes a turn (see lastAssistantText). */
  onTurnEnd?: (session: ManagedSession) => void;
  /** Called once when the query ends: closed, completed, or crashed (status 'error'). */
  onExit?: (session: ManagedSession) => void;
  /** Called when the set of running background commands (run_in_background shells, monitors) changes. */
  onBackgroundChange?: (session: ManagedSession) => void;
}

/** A command the agent started in the background. The CLI starts a new turn by itself when it ends. */
export interface BackgroundTask {
  id: string;
  type: string;
  description: string;
}

/** How long a turn that ended with sends still queued waits for the CLI to start the next one. */
const NEXT_TURN_GRACE_MS = 60_000;

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function isInside(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

interface PendingPermission {
  request: PermissionRequest;
  resolve: (r: PermissionResult) => void;
}

/**
 * One live Claude Code session: wraps a streaming-input `query()` and
 * projects its SDKMessage stream into transcript entries + status updates.
 */
export class ManagedSession {
  readonly id = randomUUID();
  readonly createdAt = new Date().toISOString();
  claudeSessionId: string | null;
  title: string;
  model: string | null;
  status: SessionStatus = 'starting';
  totalCostUsd = 0;
  numTurns = 0;
  lastError: string | null = null;
  updatedAt = this.createdAt;
  /** Text of the most recent assistant message, for agent turn-end handoffs. */
  lastAssistantText = '';
  /** Background commands still running (ambient watchers excluded). */
  backgroundTasks: BackgroundTask[] = [];
  /** Time spent in turns (status running) by this process. */
  private activeMsDone = 0;
  private runningSince: number | null = null;
  /** stop() is interrupting the turn: its result is expected, not an error to show. */
  private stopping = false;
  private turnEnded: (() => void) | null = null;

  readonly transcript: TranscriptEntry[] = [];
  readonly pendingPermissions = new Map<string, PendingPermission>();

  private readonly input = new InputQueue();
  private readonly abort = new AbortController();
  private q: Query | null = null;
  /** Entry id of the assistant message currently being streamed token-by-token. */
  private partialId: string | null = null;
  private partialText = '';
  /** Sends no turn has consumed yet (by uuid): while there are any, a turn's end isn't the session going idle. */
  private readonly unanswered = new Set<string>();
  /** A turn ended with sends still unanswered: if no turn starts for them after all, go idle anyway. */
  private nextTurnTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly req: CreateSessionRequest,
    readonly cwd: string,
    private readonly emit: Emit,
    readonly agent: AgentSessionConfig | null = null,
    /** Set when the project runs in an isolagent sandbox: Claude Code is spawned inside it. */
    private readonly sandbox: SessionSandbox | null = null,
  ) {
    this.claudeSessionId = req.resumeSessionId ?? null;
    this.title = req.title || req.prompt.slice(0, 60).replace(/\s+/g, ' ') || 'New session';
    this.model = req.model ?? null;
  }

  summary(): SessionSummary {
    return {
      id: this.id,
      projectId: this.req.projectId,
      claudeSessionId: this.claudeSessionId,
      title: this.title,
      cwd: this.cwd,
      model: this.model,
      permissionMode: this.req.permissionMode ?? 'default',
      status: this.status,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      totalCostUsd: this.totalCostUsd,
      numTurns: this.numTurns,
      lastError: this.lastError,
      taskId: this.agent?.taskId ?? null,
      role: this.agent?.role ?? null,
    };
  }

  detail(): SessionDetail {
    return { ...this.summary(), transcript: this.transcript };
  }

  /** Spawn the query and start consuming its output in the background. */
  start(): void {
    if (this.req.resumeSessionId) void this.loadHistory(this.req.resumeSessionId);
    const a = this.agent;
    const options: Options = {
      cwd: this.cwd,
      model: this.req.model,
      permissionMode: this.req.permissionMode ?? 'default',
      allowDangerouslySkipPermissions: this.req.permissionMode === 'bypassPermissions',
      resume: this.req.resumeSessionId,
      includePartialMessages: true,
      abortController: this.abort,
      // Load the user's and project's settings/CLAUDE.md just like the CLI does.
      settingSources: ['user', 'project', 'local'],
      systemPrompt: a
        ? { type: 'preset', preset: 'claude_code', append: `${a.systemPromptAppend}\n\n${STYLE}` }
        : { type: 'preset', preset: 'claude_code', append: STYLE },
      canUseTool: (toolName, input, { signal }) =>
        a ? Promise.resolve(this.agentPolicy(toolName, input)) : this.askPermission(toolName, input, signal),
      stderr: (data) => process.stderr.write(`[claude ${this.id.slice(0, 8)}] ${data}`),
      // Always explicit, never the live process.env (see readHistory).
      env: { ...projectBaseEnv(), ...a?.env },
    };
    const sandbox = this.sandbox;
    if (sandbox) {
      options.spawnClaudeCodeProcess = (o) =>
        sandbox.spawn(o, (data) => process.stderr.write(`[claude ${this.id.slice(0, 8)}] ${data}`));
    }
    if (a) {
      options.mcpServers = a.mcpServers;
      options.disallowedTools = a.disallowedTools;
      options.plugins = a.plugins?.map((path) => ({ type: 'local' as const, path }));
    }
    this.q = query({ prompt: this.input, options });
    if (this.req.prompt) this.send(this.req.prompt);
    else this.setStatus('idle');
    void this.consume();
  }

  /**
   * Attachments go straight to the SDK (files saved to disk as their path); the transcript only notes their names.
   * `later` (Steffe's own messages to an agent, such as reports to the orchestrator): never folded
   * into a running turn, it gets a turn of its own once that one ends. The user's messages stay
   * foldable, so they can steer a running turn.
   */
  send(prompt: string, attachments: Attachment[] = [], opts: { later?: boolean } = {}): void {
    if (this.status === 'ended' || this.status === 'error') {
      throw new Error(`session is ${this.status}`);
    }
    const shown = [prompt, ...attachments.map((a) => `📎 ${a.name}`)].filter(Boolean).join('\n');
    this.addEntry(localUserEntry(randomUUID(), shown));
    const uuid = randomUUID();
    this.unanswered.add(uuid);
    this.input.push(prompt, attachments, { uuid, later: opts.later });
    this.setStatus('running');
  }

  async interrupt(): Promise<void> {
    await this.q?.interrupt();
  }

  /** Switch the model for the turns that follow. null is Claude Code's default. */
  async setModel(model: string | null): Promise<void> {
    if (!this.q || this.status === 'ended' || this.status === 'error') throw new Error(`session is ${this.status}`);
    await this.q.setModel(model ?? undefined);
    this.model = model;
    this.addEntry(systemEntry(randomUUID(), `Model set to ${model ?? 'default'}`));
  }

  /** Milliseconds this session has spent working on turns, including the current one. */
  activeMs(): number {
    return this.activeMsDone + (this.runningSince != null ? Date.now() - this.runningSince : 0);
  }

  /**
   * Close, but first interrupt a running turn and wait (briefly) for its result: the cost of a
   * turn is only reported in its result, so closing mid-turn would lose it.
   */
  async stop(timeoutMs = 5000): Promise<void> {
    if (this.status === 'running' && this.q) {
      this.stopping = true;
      const ended = new Promise<void>((resolve) => (this.turnEnded = resolve));
      try {
        await Promise.race([
          this.q.interrupt().then(() => ended),
          new Promise((resolve) => setTimeout(resolve, timeoutMs)),
        ]);
      } catch {
        // The query may already be gone; close regardless.
      }
    }
    this.close();
  }

  close(): void {
    if (this.nextTurnTimer) clearTimeout(this.nextTurnTimer);
    this.nextTurnTimer = null;
    for (const p of this.pendingPermissions.values()) {
      p.resolve({ behavior: 'deny', message: 'session closed' });
    }
    this.pendingPermissions.clear();
    this.input.close();
    this.abort.abort();
    this.q?.close();
    if (this.status !== 'error') this.setStatus('ended');
  }

  resolvePermission(requestId: string, allow: boolean): boolean {
    const p = this.pendingPermissions.get(requestId);
    if (!p) return false;
    this.pendingPermissions.delete(requestId);
    p.resolve(allow ? { behavior: 'allow' } : { behavior: 'deny', message: 'denied by user in Steffe' });
    this.emit({ type: 'permission.resolved', requestId, sessionId: this.id });
    return true;
  }

  /** Unattended permission policy for task agents: allow, except writes outside their roots. */
  private agentPolicy(toolName: string, input: Record<string, unknown>): PermissionResult {
    const a = this.agent!;
    if (EDIT_TOOLS.has(toolName)) {
      const target = String(input.file_path ?? input.notebook_path ?? '');
      const roots = [...a.writableRoots, tmpdir(), '/tmp', '/private/tmp'];
      if (target && roots.some((r) => isInside(r, resolve(this.cwd, target)))) return { behavior: 'allow' };
      return {
        behavior: 'deny',
        message: `Steffe: ${a.role} agents may only write inside ${a.writableRoots.join(', ') || '(nowhere)'}.`,
      };
    }
    if (toolName === 'AskUserQuestion') {
      return {
        behavior: 'deny',
        message:
          a.role === 'setup'
            ? 'Ask the user in plain text in your reply and end your turn.'
            : a.role === 'orchestrator'
            ? 'Ask in plain text in your reply while you are chatting with the user (triage, planning), or with ask_user while work runs.'
            : 'You run unattended. Ask the orchestrator with ask_orchestrator, or report blockers with report.',
      };
    }
    return { behavior: 'allow' };
  }

  private askPermission(toolName: string, input: Record<string, unknown>, signal: AbortSignal): Promise<PermissionResult> {
    // A file the user attached is theirs to show: reading it needs no second yes.
    if (toolName === 'Read' && input.file_path && isInside(attachmentsDir(this.req.projectId), String(input.file_path))) {
      return Promise.resolve({ behavior: 'allow' });
    }
    return new Promise((resolve) => {
      const request: PermissionRequest = {
        id: randomUUID(),
        sessionId: this.id,
        toolName,
        input,
        createdAt: new Date().toISOString(),
      };
      this.pendingPermissions.set(request.id, { request, resolve });
      signal.addEventListener('abort', () => {
        if (this.pendingPermissions.delete(request.id)) {
          resolve({ behavior: 'deny', message: 'aborted' });
          this.emit({ type: 'permission.resolved', requestId: request.id, sessionId: this.id });
        }
      });
      this.emit({ type: 'permission.requested', request });
    });
  }

  /** Show the earlier conversation of a resumed session above anything new. */
  private async loadHistory(claudeSessionId: string): Promise<void> {
    try {
      const entries = await readHistory(claudeSessionId, this.cwd, this.sandbox?.configDir);
      if (entries.length === 0) return;
      entries.push(systemEntry(randomUUID(), 'Resumed session'));
      this.transcript.unshift(...entries);
      for (const entry of entries) this.emit({ type: 'session.entry', sessionId: this.id, entry });
      this.touch();
    } catch (err) {
      process.stderr.write(`[steffe] could not load history for ${claudeSessionId}: ${String(err)}\n`);
    }
  }

  private async consume(): Promise<void> {
    try {
      for await (const msg of this.q!) this.handle(msg);
      if (this.status !== 'error') this.setStatus('ended');
    } catch (err) {
      if (this.abort.signal.aborted) {
        this.setStatus('ended');
      } else {
        this.lastError = err instanceof Error ? err.message : String(err);
        this.addEntry(systemEntry(randomUUID(), `Session error: ${this.lastError}`));
        this.setStatus('error');
      }
    }
    this.agent?.onExit?.(this);
  }

  private handle(msg: SDKMessage): void {
    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init') {
          this.claudeSessionId = msg.session_id;
          this.model = msg.model;
          this.touch();
        } else if (msg.subtype === 'background_tasks_changed') {
          this.backgroundTasks = msg.tasks
            .filter((t) => !t.ambient)
            .map((t) => ({ id: t.task_id, type: t.task_type, description: t.description }));
          this.agent?.onBackgroundChange?.(this);
        } else if (msg.subtype === 'task_notification') {
          this.addEntry(systemEntry(msg.uuid, `Background task ${msg.status}: ${msg.summary}`));
        }
        break;
      case 'stream_event': {
        const ev = msg.event;
        // The CLI starts turns by itself too (a background command finished): show them as running.
        if (ev.type === 'message_start' && this.status === 'idle') this.setStatus('running');
        if (ev.type === 'message_start') {
          if (this.nextTurnTimer) clearTimeout(this.nextTurnTimer);
          this.nextTurnTimer = null;
          this.partialId = msg.uuid;
          this.partialText = '';
        } else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta' && this.partialId) {
          this.partialText += ev.delta.text;
          this.emit({ type: 'session.partial', sessionId: this.id, entryId: this.partialId, text: this.partialText });
        }
        break;
      }
      case 'assistant': {
        const entry = assistantEntry(msg);
        // Clients render streamed text under the stream_event uuid; give the final
        // message the same id so it replaces the placeholder in place.
        if (entry && this.partialId) entry.id = this.partialId;
        this.partialId = null;
        const text = entry?.blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n').trim();
        if (text) this.lastAssistantText = text;
        if (entry) this.addEntry(entry);
        break;
      }
      case 'user': {
        // Tool results come back as synthetic user messages. Skip echoes of our own prompts.
        const entry = userEntry(msg, randomUUID());
        if (entry && entry.blocks.some((b) => b.type !== 'text')) this.addEntry(entry);
        break;
      }
      case 'result':
        this.totalCostUsd = msg.total_cost_usd;
        this.numTurns = msg.num_turns;
        if (this.stopping) {
          this.turnEnded?.();
          this.turnEnded = null;
          break;
        }
        if (msg.subtype !== 'success') {
          this.lastError = msg.errors.join('\n') || msg.subtype;
          this.addEntry(systemEntry(msg.uuid, `Turn ended with ${msg.subtype}: ${this.lastError}`));
        }
        this.partialId = null;
        if (this.morePending(msg)) {
          // A message arrived during the turn (an agent's report, say): the CLI runs it next, so
          // the session isn't idle and its turn-end handling (nudges, no-report checks) would be wrong.
          this.nextTurnTimer = setTimeout(() => {
            this.nextTurnTimer = null;
            if (this.status !== 'running') return;
            this.unanswered.clear();
            this.setStatus('idle');
            this.agent?.onTurnEnd?.(this);
          }, NEXT_TURN_GRACE_MS);
          break;
        }
        this.setStatus('idle');
        this.agent?.onTurnEnd?.(this);
        break;
      default:
        break;
    }
  }

  /** Drop the sends this turn consumed; true when some are still waiting for a turn of their own. */
  private morePending(msg: SDKResultMessage): boolean {
    const consumed = msg.user_message_uuids ?? (msg.user_message_uuid ? [msg.user_message_uuid] : null);
    if (consumed) for (const u of consumed) this.unanswered.delete(u);
    else this.unanswered.clear(); // an older CLI echoes nothing to go by
    return this.unanswered.size > 0 || (msg.queued_turn_count ?? 0) > 0;
  }

  private addEntry(entry: TranscriptEntry): void {
    this.transcript.push(entry);
    this.touch();
    this.emit({ type: 'session.entry', sessionId: this.id, entry });
  }

  private setStatus(status: SessionStatus): void {
    if (status === 'running' && this.runningSince == null) this.runningSince = Date.now();
    if (status !== 'running' && status !== 'starting' && this.runningSince != null) {
      this.activeMsDone += Date.now() - this.runningSince;
      this.runningSince = null;
    }
    this.status = status;
    this.touch();
  }

  rename(title: string): void {
    this.title = title;
    this.touch();
  }

  private touch(): void {
    this.updatedAt = new Date().toISOString();
    this.emit({ type: 'session.updated', session: this.summary() });
  }
}

/** Transcript of a stored (not live) Claude Code session, e.g. a closed task agent. */
export function readHistory(claudeSessionId: string, cwd: string, configDir?: string | null): Promise<TranscriptEntry[]> {
  // A sandboxed session's transcript is in its sandbox's config dir, and the SDK only finds
  // transcripts through CLAUDE_CONFIG_DIR. So reads take turns and set it for their duration.
  // Sessions are spawned with an explicit env, so the swap never reaches one.
  const run = historyTurn.then(async () => {
    const dir = configDir ?? HOST_ENV.CLAUDE_CONFIG_DIR;
    if (dir) process.env.CLAUDE_CONFIG_DIR = dir;
    else delete process.env.CLAUDE_CONFIG_DIR;
    try {
      const messages = await getSessionMessages(claudeSessionId, { dir: cwd });
      return messages.flatMap((m) => {
        const e = historyEntry(m);
        return e ? [e] : [];
      });
    } finally {
      if (HOST_ENV.CLAUDE_CONFIG_DIR) process.env.CLAUDE_CONFIG_DIR = HOST_ENV.CLAUDE_CONFIG_DIR;
      else delete process.env.CLAUDE_CONFIG_DIR;
    }
  });
  historyTurn = run.catch(() => {});
  return run;
}

let historyTurn: Promise<unknown> = Promise.resolve();

/**
 * A stored session's transcript with the time of every entry (readHistory's entries carry the
 * time they were read: the SDK's reader drops timestamps). Reads Claude Code's session file
 * itself; null when it isn't where it is expected, so callers can fall back to readHistory.
 */
export async function readTimedHistory(claudeSessionId: string, configDir?: string | null): Promise<TranscriptEntry[] | null> {
  if (!/^[\w-]+$/.test(claudeSessionId)) return null;
  const root = join(configDir ?? HOST_ENV.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');
  for (const dir of await readdir(root).catch(() => [] as string[])) {
    const raw = await readFile(join(root, dir, `${claudeSessionId}.jsonl`), 'utf8').catch(() => null);
    if (raw == null) continue;
    const entries: TranscriptEntry[] = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        const e = storedEntry(JSON.parse(line) as Record<string, unknown>);
        if (e) entries.push(e);
      } catch {
        // A half-written last line.
      }
    }
    return entries;
  }
  return null;
}
