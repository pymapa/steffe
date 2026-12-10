import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { connect } from 'node:net';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  DbConnection,
  Project,
  RunCheckout,
  RunContainer,
  RunContainerListing,
  RunLine,
  RunOverview,
  RunService,
  RunStatus,
  RunScript,
  StartScriptResult,
  ServerEvent,
  Task,
} from '@steffe/shared';
import { isInside, projectBaseEnv, type Sandboxes } from './isolagent.js';
import type { ProjectStore } from './projects.js';

const exec = promisify(execFile);

/** Lines of output kept per service. */
const KEEP = 5000;
/** Output is sent to the UI in batches at most this often. */
const FLUSH_MS = 150;
const STOP_GRACE_MS = 5000;
const WINDOWS = process.platform === 'win32';
// Colours and cursor movement: the log is shown as plain text.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[@-_]/g;

interface Run {
  status: RunStatus;
  child: ChildProcess | null;
  log: RunLine[];
  pending: RunLine[];
  partial: { out: string; err: string };
  timer: NodeJS.Timeout | null;
  killTimer: NodeJS.Timeout | null;
}

interface TaskSource {
  list(): Task[];
}

/**
 * The project's Run page: starts the project's servers (RunService, a shell command each) in its
 * main checkout or a task's worktree and keeps their output; lists the project's docker containers
 * and the databases its .env files point at.
 */
export class RunManager {
  private readonly runs = new Map<string, Run>();

  constructor(
    private readonly projects: ProjectStore,
    private readonly tasks: TaskSource,
    private readonly sandboxes: Sandboxes,
    private readonly emit: (event: ServerEvent) => void,
  ) {}

  private project(id: string): Project {
    const p = this.projects.get(id);
    if (!p) throw new Error('project not found');
    return p;
  }

  list(): RunStatus[] {
    return [...this.runs.values()].map((r) => r.status);
  }

  /** Where the project's services can run: its main checkout and its tasks' worktrees. */
  checkouts(project: Project): RunCheckout[] {
    const out: RunCheckout[] = [{ path: project.path, label: 'Main checkout' }];
    for (const t of this.tasks.list()) {
      if (t.projectId === project.id && t.worktreePath) out.push({ path: t.worktreePath, label: t.title });
    }
    return out;
  }

  async overview(projectId: string, checkout?: string): Promise<RunOverview> {
    const project = this.project(projectId);
    const checkouts = this.checkouts(project);
    const at = checkouts.find((c) => c.path === checkout)?.path ?? project.path;
    return { checkouts, scripts: await findScripts(at, project.name) };
  }

  async setServices(projectId: string, services: RunService[]): Promise<Project> {
    this.project(projectId);
    const clean: RunService[] = [];
    for (const s of services) {
      const name = String(s.name ?? '').trim();
      const command = String(s.command ?? '').trim();
      if (!name || !command) throw new Error('every service needs a name and a command');
      const ports = (s.ports ?? []).map(Number).filter((n) => Number.isInteger(n) && n > 0 && n < 65536);
      const cwd = String(s.cwd ?? '').trim().replace(/^[./\\]+$/, '');
      if (cwd && (cwd.startsWith('/') || /^[a-zA-Z]:/.test(cwd) || cwd.split(/[/\\]/).includes('..'))) {
        throw new Error(`${name}: the folder must be inside the checkout`);
      }
      clean.push({ id: s.id || randomUUID(), name, command, ...(cwd ? { cwd } : {}), ...(ports.length ? { ports } : {}) });
    }
    const project = await this.projects.update(projectId, { runServices: clean });
    // A removed service stops; its log goes with it.
    for (const [key, run] of this.runs) {
      if (run.status.projectId === projectId && !clean.some((s) => s.id === run.status.serviceId)) {
        this.kill(run);
        this.runs.delete(key);
      }
    }
    this.emit({ type: 'runs.snapshot', runs: this.list() });
    return project;
  }

  /**
   * Start a script of the checkout: the service with its command and folder, made one first if
   * there is none, so it shows with the other servers and is there next time.
   */
  async startScript(projectId: string, script: RunScript, checkout: string): Promise<StartScriptResult> {
    const project = this.project(projectId);
    const services = project.runServices ?? [];
    const cwd = script.cwd ?? '';
    let service = services.find((s) => s.command === script.command && (s.cwd ?? '') === cwd);
    if (!service) {
      const name = cwd ? `${basename(cwd)}: ${script.name}` : script.name;
      const added: RunService = { id: randomUUID(), name, command: script.command, ...(cwd ? { cwd } : {}), ...(script.ports?.length ? { ports: script.ports } : {}) };
      await this.setServices(projectId, [...services, added]);
      service = added;
    }
    return { service, run: await this.start(projectId, service.id, checkout) };
  }

  log(projectId: string, serviceId: string): RunLine[] {
    return this.runs.get(key(projectId, serviceId))?.log ?? [];
  }

  async start(projectId: string, serviceId: string, checkout: string): Promise<RunStatus> {
    const project = this.project(projectId);
    const service = project.runServices?.find((s) => s.id === serviceId);
    if (!service) throw new Error('service not found');
    if (!this.checkouts(project).some((c) => c.path === checkout)) throw new Error('not a checkout of this project');
    const k = key(projectId, serviceId);
    const prev = this.runs.get(k);
    if (prev && live(prev.status)) throw new Error(`${service.name} is already running`);
    const cwd = resolve(checkout, service.cwd ?? '');
    if (!isInside(checkout, cwd)) throw new Error('the folder must be inside the checkout');

    const sandboxed = this.sandboxes.on(project);
    const run: Run = {
      status: {
        projectId,
        serviceId,
        state: 'starting',
        checkout,
        pid: null,
        exitCode: null,
        startedAt: new Date().toISOString(),
        endedAt: null,
        sandboxed,
      },
      child: null,
      log: prev?.log ?? [],
      pending: [],
      partial: { out: '', err: '' },
      timer: null,
      killTimer: null,
    };
    this.runs.set(k, run);
    this.update(run);
    // The service folder's or the checkout's Python venv (a sandbox has its own tools).
    const venv = sandboxed ? null : await venvBin([cwd, checkout]);
    const where = sandboxed ? ', in the sandbox' : venv ? `, with ${relative(checkout, dirname(venv)) || dirname(venv)} on PATH` : '';
    this.sys(run, `$ ${service.command}   (in ${cwd}${where})`);

    let child: ChildProcess;
    try {
      // A podman command fails at once while podman's VM is down: start it first, if the user wants that.
      if (!sandboxed && project.runStartPodman && USES_PODMAN.test(service.command)) {
        const state = await podmanMachineState();
        if (state === 'stopped') {
          this.sys(run, 'Podman is not running: starting it (podman machine start)…');
          await this.startPodman();
          this.sys(run, 'Podman started.');
        } else if (state === 'starting') {
          this.sys(run, 'Podman is starting: waiting for it…');
          await waitForPodman();
          this.sys(run, 'Podman is up.');
        }
      }
      if (!sandboxed && /(^|[\s;&|(])podman(\.exe)?\s+compose\b/i.test(service.command)) {
        const missing = await composeProviderMissing(venv);
        if (missing) throw new Error(missing);
      }
      if (run.status.state !== 'starting') return run.status; // stopped meanwhile
      if (sandboxed) {
        child = await this.sandboxes.spawnShell(project, cwd, service.command);
        if (service.ports?.length) await this.sandboxes.publishPorts(project, service.ports);
      } else {
        child = spawn(WINDOWS ? service.command : 'sh', WINDOWS ? [] : ['-c', service.command], {
          cwd,
          shell: WINDOWS,
          windowsHide: true,
          // Its own process group, so stop reaches what the command started (npm -> vite, ...).
          detached: !WINDOWS,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: withVenv({ ...projectBaseEnv(), FORCE_COLOR: '0' }, venv),
        });
      }
    } catch (err) {
      this.sys(run, `could not start: ${err instanceof Error ? err.message : String(err)}`);
      run.status = { ...run.status, state: 'failed', endedAt: new Date().toISOString() };
      this.update(run);
      throw err;
    }
    run.child = child;
    child.stdout?.setEncoding('utf8').on('data', (d: string) => this.output(run, 'out', d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => this.output(run, 'err', d));
    child.once('spawn', () => {
      run.status = { ...run.status, state: 'running', pid: child.pid ?? null };
      this.update(run);
    });
    child.once('error', (err) => {
      this.sys(run, `error: ${err.message}`);
      if (run.child === child && child.exitCode === null && !child.pid) this.ended(run, null, 'failed');
    });
    child.once('close', (code, signal) => {
      if (run.child !== child) return;
      for (const stream of ['out', 'err'] as const) if (run.partial[stream]) this.output(run, stream, '\n');
      const stopping = run.status.state === 'stopping';
      this.sys(run, stopping ? 'stopped' : signal ? `ended by ${signal}` : `exited with code ${code}`);
      this.ended(run, code, stopping || code === 0 ? 'exited' : 'failed');
    });
    return run.status;
  }

  async stop(projectId: string, serviceId: string): Promise<void> {
    const run = this.runs.get(key(projectId, serviceId));
    if (!run || !run.child || !live(run.status)) return;
    run.status = { ...run.status, state: 'stopping' };
    this.update(run);
    this.sys(run, 'stopping…');
    this.kill(run);
    const project = this.projects.get(projectId);
    const ports = project?.runServices?.find((s) => s.id === serviceId)?.ports;
    // Ending `isolagent exec` may leave the server running inside: free its ports there.
    if (project && run.status.sandboxed && ports?.length) {
      const script = 'for p in "$@"; do if command -v fuser >/dev/null; then fuser -k -TERM -n tcp "$p"; fi; done; true';
      await this.sandboxes.exec(project, project.path, 'sh', ['-c', script, 'sh', ...ports.map(String)]).catch(() => {});
    }
  }

  clear(projectId: string, serviceId: string): void {
    const run = this.runs.get(key(projectId, serviceId));
    if (!run) return;
    run.log = [];
    run.pending = [];
  }

  /** Stop every service of a project (it is removed), or all of them (Steffe shuts down). */
  stopAll(projectId?: string): void {
    for (const [k, run] of this.runs) {
      if (projectId && run.status.projectId !== projectId) continue;
      this.kill(run);
      if (projectId) this.runs.delete(k);
    }
  }

  private kill(run: Run): void {
    const child = run.child;
    if (!child?.pid || child.exitCode !== null) return;
    const pid = child.pid;
    if (WINDOWS) {
      // cmd.exe's children aren't in a group: kill the tree.
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
      return;
    }
    const signal = (sig: NodeJS.Signals) => {
      try {
        if (run.status.sandboxed) child.kill(sig);
        else process.kill(-pid, sig);
      } catch {
        // already gone
      }
    };
    signal('SIGTERM');
    run.killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) signal('SIGKILL');
    }, STOP_GRACE_MS);
    run.killTimer.unref();
  }

  private ended(run: Run, code: number | null, state: 'exited' | 'failed'): void {
    if (run.killTimer) clearTimeout(run.killTimer);
    run.child = null;
    run.status = { ...run.status, state, exitCode: code, endedAt: new Date().toISOString() };
    this.update(run);
  }

  private update(run: Run): void {
    this.emit({ type: 'run.updated', run: run.status });
  }

  private sys(run: Run, text: string): void {
    this.push(run, { stream: 'sys', text, at: new Date().toISOString() });
  }

  private output(run: Run, stream: 'out' | 'err', data: string): void {
    const parts = (run.partial[stream] + data).split('\n');
    run.partial[stream] = parts.pop() ?? '';
    const at = new Date().toISOString();
    for (const raw of parts) {
      // A progress bar redraws its line with \r: keep what it shows last.
      const text = raw.replace(/\r$/, '').split('\r').pop()!.replace(ANSI, '');
      this.push(run, { stream, text, at });
    }
  }

  private push(run: Run, line: RunLine): void {
    run.log.push(line);
    if (run.log.length > KEEP) run.log.splice(0, run.log.length - KEEP);
    run.pending.push(line);
    run.timer ??= setTimeout(() => {
      run.timer = null;
      const lines = run.pending.splice(0);
      if (lines.length) this.emit({ type: 'run.log', projectId: run.status.projectId, serviceId: run.status.serviceId, lines });
    }, FLUSH_MS);
  }

  // --- containers (docker, else podman) -----------------------------------------

  /** The container engine that answered last, per project (a sandbox may have another than here). */
  private readonly engines = new Map<string, Engine>();
  private podmanStarting: Promise<void> | null = null;

  /** Start podman's VM on this machine (`podman machine start`); one start at a time. */
  async startPodman(): Promise<void> {
    this.podmanStarting ??= exec('podman', ['machine', 'start'], { timeout: 300_000, windowsHide: true })
      .then(
        () => undefined,
        (err: { stderr?: string; message: string }) => {
          // Started by someone else meanwhile is fine.
          if (!/already running/i.test(err.stderr ?? err.message)) throw new Error(`podman machine start: ${(err.stderr || err.message).trim()}`);
        },
      )
      .finally(() => {
        this.podmanStarting = null;
      });
    return this.podmanStarting;
  }

  /** Whether the project starts podman's VM when one of its servers runs podman. */
  async setStartPodman(projectId: string, on: boolean): Promise<Project> {
    this.project(projectId);
    return this.projects.update(projectId, { runStartPodman: on });
  }

  private async engineExec(project: Project, engine: Engine, args: string[]): Promise<{ stdout: string; stderr: string }> {
    if (this.sandboxes.on(project)) return this.sandboxes.exec(project, project.path, engine, args);
    return exec(engine, args, { maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  }

  /** Run a command with the project's engine: the one that listed its containers. */
  private async engine(project: Project, args: string[]): Promise<{ stdout: string; stderr: string }> {
    const engine = this.engines.get(project.id);
    if (!engine) throw new Error('no container engine found');
    return this.engineExec(project, engine, args);
  }

  /**
   * The project's containers: those of a compose project in one of its checkouts, or named like a
   * checkout's folder (compose's default project name). Asks docker, and podman when docker is
   * missing or not running.
   */
  async containers(projectId: string): Promise<RunContainerListing> {
    const project = this.project(projectId);
    const failures: string[] = [];
    let found: { engine: Engine; list: RawContainer[] } | null = null;
    let podmanStopped = false;
    const order: Engine[] = this.engines.get(project.id) === 'podman' ? ['podman', 'docker'] : ['docker', 'podman'];
    for (const engine of order) {
      try {
        const format = engine === 'podman' ? 'json' : '{{json .}}';
        const { stdout } = await this.engineExec(project, engine, ['ps', '-a', '--no-trunc', '--format', format]);
        found = { engine, list: parseContainers(stdout) };
        break;
      } catch (err) {
        const e = err as { stderr?: string; message: string; code?: string | number };
        // Not installed (here, or in the sandbox: sh's "not found", exit 127).
        if (e.code === 'ENOENT' || e.code === 127 || /command not found|not recognized/i.test(e.stderr ?? '')) continue;
        if (engine === 'podman' && PODMAN_DOWN.test(e.stderr || e.message)) podmanStopped = true;
        failures.push(engineFailure(engine, e.stderr || e.message));
      }
    }
    if (!found) {
      this.engines.delete(project.id);
      const reason = failures.join(' ') || 'Neither docker nor podman is installed.';
      // The Start Podman button only works for a VM on this machine.
      return { available: false, engine: null, reason, containers: [], podmanStopped: podmanStopped && !this.sandboxes.on(project) };
    }
    this.engines.set(project.id, found.engine);

    const checkouts = this.checkouts(project).map((c) => c.path);
    const names = new Set(checkouts.map(composeName));
    const containers: RunContainer[] = [];
    for (const c of found.list) {
      const dir = c.labels['com.docker.compose.project.working_dir'] ?? c.labels['io.podman.compose.working_dir'] ?? null;
      const composeProject = c.labels['com.docker.compose.project'] ?? c.labels['io.podman.compose.project'] ?? null;
      const ours =
        (dir && checkouts.some((p) => samePath(p, dir) || isInside(p, dir))) ||
        (composeProject && names.has(composeProject));
      if (!ours) continue;
      containers.push({
        id: c.id,
        name: c.name,
        image: c.image,
        state: c.state,
        status: c.status,
        ports: c.ports,
        composeService: c.labels['com.docker.compose.service'] ?? null,
      });
    }
    containers.sort((a, b) => a.name.localeCompare(b.name));
    return { available: true, engine: found.engine, reason: null, containers, podmanStopped: false };
  }

  private async ownContainer(project: Project, id: string): Promise<void> {
    const { containers } = await this.containers(project.id);
    if (!containers.some((c) => c.id === id || c.name === id)) throw new Error('not a container of this project');
  }

  /** A container's last lines, stdout and stderr merged in time order. */
  async containerLogs(projectId: string, id: string, tail: number): Promise<string> {
    const project = this.project(projectId);
    await this.ownContainer(project, id);
    const out = await this.engine(project, ['logs', '--timestamps', '--tail', String(Math.min(Math.max(tail, 1), 5000)), id]);
    const lines = [...out.stdout.split('\n'), ...out.stderr.split('\n')].filter((l) => l.trim());
    // Each line starts with an RFC 3339 timestamp, so text order is time order.
    lines.sort();
    return lines.map((l) => l.replace(ANSI, '')).join('\n');
  }

  async containerAction(projectId: string, id: string, action: 'start' | 'stop' | 'restart'): Promise<void> {
    const project = this.project(projectId);
    await this.ownContainer(project, id);
    await this.engine(project, [action, id]);
  }

  // --- databases ---------------------------------------------------------------

  /** Databases the checkout's .env files point at, each checked with a TCP connect from this machine. */
  async databases(projectId: string, checkout?: string): Promise<DbConnection[]> {
    const project = this.project(projectId);
    const root = this.checkouts(project).find((c) => c.path === checkout)?.path ?? project.path;
    const dirs = new Set<string>([root]);
    for (const s of project.runServices ?? []) if (s.cwd) dirs.add(resolve(root, s.cwd));
    for (const d of await subdirs(root)) dirs.add(d);
    for (const group of ['packages', 'apps', 'services']) for (const d of await subdirs(join(root, group))) dirs.add(d);

    const found: Omit<DbConnection, 'reachable' | 'latencyMs' | 'error'>[] = [];
    for (const dir of dirs) {
      for (const name of await envFiles(dir)) {
        const text = await readFile(join(dir, name), 'utf8').catch(() => '');
        const file = relative(root, join(dir, name)).replace(/\\/g, '/');
        found.push(...parseDatabases(parseEnv(text), file));
      }
    }
    const seen = new Set<string>();
    const unique = found.filter((d) => {
      const k = `${d.file}|${d.source}|${d.host}:${d.port}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return Promise.all(unique.map(async (d) => ({ ...d, ...(await probe(d.host, d.port)) })));
  }
}

type Engine = 'docker' | 'podman';

interface RawContainer {
  id: string;
  name: string;
  image: string;
  state: string;
  status: string;
  ports: string;
  labels: Record<string, string>;
}

/** What podman says when its VM (Windows, macOS) is down. */
const PODMAN_DOWN = /podman machine|connect to Podman|Podman socket/i;
/** A command that runs podman (podman compose up, npm run x && podman ..., podman-compose). */
const USES_PODMAN = /(^|[\s;&|(])podman(-compose)?(\.exe)?\s/i;

/** State of podman's default VM on this machine; null where podman has none (Linux) or is missing. */
async function podmanMachineState(): Promise<'running' | 'starting' | 'stopped' | null> {
  try {
    const { stdout } = await exec('podman', ['machine', 'list', '--format', 'json'], { windowsHide: true, timeout: 15_000 });
    const machines = JSON.parse(stdout || '[]') as { Default?: boolean; Running?: boolean; Starting?: boolean }[];
    const m = machines.find((x) => x.Default) ?? machines[0];
    if (!m) return null;
    return m.Running ? 'running' : m.Starting ? 'starting' : 'stopped';
  } catch {
    return null;
  }
}

/** Wait (up to 5 minutes) for a podman VM that someone else is starting. */
async function waitForPodman(): Promise<void> {
  const until = Date.now() + 300_000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1000));
    const state = await podmanMachineState();
    if (state === 'running') return;
    if (state === 'stopped') throw new Error('Podman stopped while starting');
  }
  throw new Error('Podman did not start in 5 minutes');
}

/** Why an installed engine could not list containers, with what to do about the usual cause. */
function engineFailure(engine: Engine, text: string): string {
  if (engine === 'podman' && PODMAN_DOWN.test(text)) {
    return 'Podman is not running: start it with `podman machine start`.';
  }
  if (engine === 'docker' && /daemon|docker_engine|pipe/i.test(text)) return 'Docker is not running.';
  return `${engine}: ${text.trim().split('\n')[0]}`;
}

interface PodmanPort {
  host_ip?: string;
  host_port?: number;
  container_port?: number;
  protocol?: string;
}

/** `docker ps --format '{{json .}}'` (an object per line) or `podman ps --format json` (an array). */
export function parseContainers(stdout: string): RawContainer[] {
  const text = stdout.trim();
  if (!text) return [];
  let items: Record<string, unknown>[] = [];
  if (text.startsWith('[')) {
    items = JSON.parse(text) as Record<string, unknown>[];
  } else {
    for (const line of text.split('\n')) {
      try {
        if (line.trim()) items.push(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // not a container line
      }
    }
  }
  return items.map((c) => {
    const labels: Record<string, string> = {};
    if (typeof c.Labels === 'string') {
      for (const part of c.Labels.split(',')) {
        const i = part.indexOf('=');
        if (i > 0) labels[part.slice(0, i)] = part.slice(i + 1);
      }
    } else if (c.Labels && typeof c.Labels === 'object') {
      Object.assign(labels, c.Labels);
    }
    const port = (p: PodmanPort) =>
      p.host_port ? `${p.host_ip || '0.0.0.0'}:${p.host_port}->${p.container_port}/${p.protocol ?? 'tcp'}` : `${p.container_port}/${p.protocol ?? 'tcp'}`;
    return {
      id: String(c.ID ?? c.Id ?? ''),
      name: Array.isArray(c.Names) ? c.Names.join(', ') : String(c.Names ?? ''),
      image: String(c.Image ?? ''),
      state: String(c.State ?? '').toLowerCase(),
      status: String(c.Status ?? ''),
      ports: Array.isArray(c.Ports) ? (c.Ports as PodmanPort[]).map(port).join(', ') : String(c.Ports ?? ''),
      labels,
    };
  });
}

const key = (projectId: string, serviceId: string) => `${projectId}:${serviceId}`;
const live = (s: RunStatus) => s.state === 'starting' || s.state === 'running' || s.state === 'stopping';

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => resolve(p).replace(/\\/g, '/').replace(/\/$/, '');
  return WINDOWS ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/** docker compose's default project name for a folder. */
function composeName(dir: string): string {
  return basename(dir).toLowerCase().replace(/[^a-z0-9_-]/g, '');
}

const SKIP = new Set(['node_modules', 'dist', 'build', 'target', 'vendor', 'venv', '.venv', '__pycache__']);

async function subdirs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP.has(e.name)).map((e) => join(dir, e.name));
}

async function envFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isFile() && /^\.env(\.[\w.-]+)?$/.test(e.name) && !/\.(example|sample|template|dist)$/.test(e.name))
    .map((e) => e.name)
    .sort();
}

export function parseEnv(text: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z_][\w.]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    const q = v[0];
    if ((q === '"' || q === "'") && v.lastIndexOf(q) > 0) v = v.slice(1, v.lastIndexOf(q));
    else v = v.replace(/\s+#.*$/, '');
    vars.set(m[1], v);
  }
  return vars;
}

const DEFAULT_PORT: Record<string, number> = {
  postgres: 5432,
  mysql: 3306,
  mongodb: 27017,
  redis: 6379,
  sqlserver: 1433,
  clickhouse: 8123,
  amqp: 5672,
};

function kindOf(scheme: string): string | null {
  const s = scheme.toLowerCase().replace(/\+.*$/, '');
  if (s === 'postgres' || s === 'postgresql' || s === 'pg') return 'postgres';
  if (s === 'mysql' || s === 'mariadb' || s === 'mysql2') return 'mysql';
  if (s === 'mongodb') return 'mongodb';
  if (s === 'redis' || s === 'rediss' || s === 'valkey') return 'redis';
  if (s === 'sqlserver' || s === 'mssql') return 'sqlserver';
  if (s === 'clickhouse') return 'clickhouse';
  if (s === 'amqp' || s === 'amqps') return 'amqp';
  return null;
}

type FoundDb = Omit<DbConnection, 'reachable' | 'latencyMs' | 'error'>;

export function parseDatabases(vars: Map<string, string>, file: string): FoundDb[] {
  const out: FoundDb[] = [];
  for (const [k, v] of vars) {
    const m = v.match(/^([a-z][a-z0-9+]*):\/\//i);
    const kind = m && kindOf(m[1]);
    if (!kind) continue;
    // mongodb+srv and multi-host strings have no single host:port to check.
    if (/\+srv:/i.test(v)) continue;
    let url: URL;
    try {
      url = new URL(v.replace(/^[^:]+:/, 'http:'));
    } catch {
      continue;
    }
    if (!url.hostname) continue;
    if (url.password) url.password = '***';
    out.push({
      source: k,
      file,
      kind,
      display: `${m![1]}:${url.href.slice('http:'.length)}`,
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: Number(url.port) || DEFAULT_PORT[kind],
    });
  }
  // DB_HOST + DB_PORT style, and libpq's PGHOST / PGPORT.
  for (const [k, host] of vars) {
    const m = k.match(/^(.*?)(HOST|HOSTNAME|SERVER)$/);
    if (!m || !host || /:\/\//.test(host)) continue;
    const prefix = m[1];
    const kind = /PG|POSTGRES/i.test(prefix)
      ? 'postgres'
      : /MYSQL|MARIA/i.test(prefix)
        ? 'mysql'
        : /MONGO/i.test(prefix)
          ? 'mongodb'
          : /REDIS/i.test(prefix)
            ? 'redis'
            : /MSSQL|SQLSERVER/i.test(prefix)
              ? 'sqlserver'
              : /DB_|DATABASE_/i.test(prefix)
                ? guessKind(vars, prefix)
                : null;
    if (!kind) continue;
    const portKey = [`${prefix}PORT`].find((p) => vars.has(p));
    const port = Number(portKey ? vars.get(portKey) : DEFAULT_PORT[kind]) || DEFAULT_PORT[kind];
    if (!port) continue;
    const name = vars.get(`${prefix}NAME`) ?? vars.get(`${prefix}DATABASE`) ?? vars.get(`${prefix}DB`) ?? '';
    out.push({
      source: portKey ? `${k} + ${portKey}` : k,
      file,
      kind,
      display: `${host}:${port}${name ? `/${name}` : ''}`,
      host,
      port,
    });
  }
  return out;
}

function guessKind(vars: Map<string, string>, prefix: string): string {
  const hint = `${vars.get(`${prefix}CONNECTION`) ?? ''} ${vars.get(`${prefix}ENGINE`) ?? ''} ${vars.get(`${prefix}DIALECT`) ?? ''} ${vars.get(`${prefix}TYPE`) ?? ''} ${vars.get(`${prefix}PORT`) ?? ''}`;
  if (/mysql|maria|3306/i.test(hint)) return 'mysql';
  if (/mongo|27017/i.test(hint)) return 'mongodb';
  if (/mssql|sqlserver|1433/i.test(hint)) return 'sqlserver';
  return 'postgres';
}

function probe(host: string, port: number): Promise<{ reachable: boolean; latencyMs: number | null; error: string | null }> {
  return new Promise((done) => {
    const t0 = Date.now();
    const sock = connect({ host, port });
    const finish = (r: { reachable: boolean; latencyMs: number | null; error: string | null }) => {
      sock.destroy();
      done(r);
    };
    sock.setTimeout(2000, () => finish({ reachable: false, latencyMs: null, error: 'timed out' }));
    sock.once('connect', () => finish({ reachable: true, latencyMs: Date.now() - t0, error: null }));
    sock.once('error', (e: NodeJS.ErrnoException) =>
      finish({ reachable: false, latencyMs: null, error: e.code === 'ECONNREFUSED' ? 'connection refused' : e.code ?? e.message }),
    );
  });
}


// --- scripts -----------------------------------------------------------------------

const COMPOSE_FILES = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'];
/** Script names that start something long-running, rather than build, test or lint. */
const SERVER_SCRIPT = /^(dev|start|serve|server|watch|preview|up)\b|:(dev|start|serve|server|watch)\b/i;

/** The folder a command is found in: `first` (a venv's bin) before PATH, PATHEXT on Windows; null if none. */
async function findOnPath(name: string, first: string[] = []): Promise<string | null> {
  const exts = WINDOWS ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of [...first, ...(process.env[pathKey(process.env)] ?? '').split(delimiter)]) {
    if (!dir) continue;
    const files = await readdir(dir).catch(() => [] as string[]);
    const have = new Set(WINDOWS ? files.map((f) => f.toLowerCase()) : files);
    if (exts.some((e) => have.has(WINDOWS ? `${name}${e}`.toLowerCase() : name))) return dir;
  }
  return null;
}

const onPath = async (name: string, first: string[] = []) => (await findOnPath(name, first)) !== null;

/** The environment's PATH variable (Windows spells it Path). */
function pathKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
}

const VENVS = ['.venv', 'venv'];

/**
 * The bin folder (Scripts on Windows) of the first Python virtualenv in these folders: a server
 * runs with it first on PATH, as in an activated venv, so `python` and the project's own tools
 * (podman-compose, alembic, ...) are the venv's.
 */
async function venvBin(dirs: string[]): Promise<string | null> {
  for (const dir of dirs) {
    for (const v of VENVS) {
      const bin = join(dir, v, WINDOWS ? 'Scripts' : 'bin');
      if (await stat(join(bin, WINDOWS ? 'python.exe' : 'python')).then(() => true, () => false)) return bin;
    }
  }
  return null;
}

function withVenv(env: NodeJS.ProcessEnv, bin: string | null): NodeJS.ProcessEnv {
  if (!bin) return env;
  const key = pathKey(env);
  return { ...env, [key]: `${bin}${delimiter}${env[key] ?? ''}`, VIRTUAL_ENV: dirname(bin) };
}

/**
 * `podman compose` only hands the work to docker-compose or podman-compose (on PATH, or in the
 * venv the server runs with), and fails at once without either: why; null when one is there.
 */
async function composeProviderMissing(venv: string | null): Promise<string | null> {
  const first = venv ? [venv] : [];
  if ((await onPath('docker-compose', first)) || (await onPath('podman-compose', first))) return null;
  return 'podman compose needs docker-compose or podman-compose on PATH or in the checkout\'s .venv, and finds neither. Run the project\'s own command for its containers instead, or install one of them.';
}

/** Folders of the workspace packages named in package.json `workspaces` or pnpm-workspace.yaml (`dir` and `dir/*`). */
async function workspaceDirs(root: string, rootPkg: PackageJson | null): Promise<string[]> {
  const patterns: string[] = [];
  const ws = rootPkg?.workspaces;
  if (Array.isArray(ws)) patterns.push(...ws);
  else if (ws && Array.isArray(ws.packages)) patterns.push(...ws.packages);
  const pnpm = await readFile(join(root, 'pnpm-workspace.yaml'), 'utf8').catch(() => '');
  for (const m of pnpm.matchAll(/^\s*-\s*['"]?([^'"#\n]+?)['"]?\s*$/gm)) patterns.push(m[1]);
  // Common layouts, for repos that don't declare workspaces.
  patterns.push('*', 'packages/*', 'apps/*', 'services/*');
  const dirs: string[] = [];
  for (const p of patterns) {
    if (p.startsWith('!')) continue;
    const clean = p.replace(/\/+$/, '');
    if (clean.endsWith('/*') || clean === '*') dirs.push(...(await subdirs(clean === '*' ? root : join(root, clean.slice(0, -2)))));
    else if (!clean.includes('*')) dirs.push(resolve(root, clean));
  }
  return dirs;
}

interface PackageJson {
  name?: string;
  scripts?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
}

const readPackage = (dir: string) =>
  readFile(join(dir, 'package.json'), 'utf8').then((t) => JSON.parse(t) as PackageJson, () => null);

/** The checkout's scripts: every package.json script of the root and its packages, compose `up`, Django. */
async function findScripts(root: string, projectName: string): Promise<RunScript[]> {
  const out: RunScript[] = [];
  const top = await readdir(root).catch(() => [] as string[]);
  const runner = top.includes('pnpm-lock.yaml')
    ? 'pnpm'
    : top.includes('yarn.lock')
      ? 'yarn'
      : top.includes('bun.lockb') || top.includes('bun.lock')
        ? 'bun'
        : 'npm';
  const run = (name: string) => (runner === 'npm' ? `npm run ${name}` : `${runner} run ${name}`);

  const compose = COMPOSE_FILES.find((f) => top.includes(f));
  if (compose) {
    const engine = (await onPath('docker')) || !(await onPath('podman')) ? 'docker' : 'podman';
    const file = compose.startsWith('docker-') ? ` -f ${compose}` : '';
    const venv = await venvBin([root]);
    // `podman compose` without a provider can only fail: not offered.
    if (engine === 'docker' || !(await composeProviderMissing(venv))) {
      const fromVenv = engine === 'podman' && venv && !(await onPath('docker-compose')) && !(await onPath('podman-compose'));
      out.push({
        group: projectName,
        name: `${engine} compose up`,
        command: `${engine} compose${file} up`,
        detail: fromVenv ? `${compose} (podman-compose from .venv)` : compose,
        server: true,
      });
    }
  }

  const rootPkg = await readPackage(root);
  const seen = new Set<string>();
  for (const dir of [root, ...(await workspaceDirs(root, rootPkg))]) {
    const key = resolve(dir).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const pkg = dir === root ? rootPkg : await readPackage(dir);
    if (!pkg?.scripts) continue;
    const cwd = relative(root, dir).replace(/\\/g, '/');
    const group = cwd || projectName;
    const entries = Object.entries(pkg.scripts).filter(([name]) => !/^(pre|post)/.test(name) || !pkg.scripts![name.replace(/^(pre|post)/, '')]);
    for (const [name, detail] of entries) {
      const port = detail.match(/(?:--port[ =]|-p |PORT=)(\d{2,5})\b/)?.[1];
      out.push({
        group,
        name,
        command: run(name),
        ...(cwd ? { cwd } : {}),
        ...(port ? { ports: [Number(port)] } : {}),
        detail,
        server: SERVER_SCRIPT.test(name),
      });
    }
  }

  if (top.includes('manage.py')) {
    out.push({ group: projectName, name: 'runserver', command: 'python manage.py runserver', ports: [8000], detail: 'manage.py', server: true });
  }
  return out;
}
