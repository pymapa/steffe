import { Blocks, GitBranch, Plus } from 'lucide-react';
import type { CheckoutHead, PermissionRequest, Project, ProjectCatalog, RunStatus, SandboxStatus, SessionSummary, Task, Todo } from '@steffe/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { STATUS_LABEL, taskStatus } from '../lib/taskStatus';
import { setupSession } from './SetupView';

/** The "needs you" mark on a row. */
const WARN_BADGE = 'rounded-full bg-[var(--warn)] px-1.5 py-0 text-[11px] font-bold text-black';

export type Selection =
  | { kind: 'new-task' }
  | { kind: 'new-session' }
  | { kind: 'prs' }
  | { kind: 'pr'; number: number }
  | { kind: 'task'; id: string }
  | { kind: 'session'; id: string }
  | { kind: 'setup' }
  | { kind: 'sandbox' }
  | { kind: 'todos' }
  | { kind: 'run' };

interface Props {
  project: Project;
  sessions: SessionSummary[];
  tasks: Task[];
  permissions: PermissionRequest[];
  catalog: ProjectCatalog | null;
  todos: Todo[] | null;
  sandbox: SandboxStatus | null;
  runs: RunStatus[];
  /** What the main checkout has checked out. */
  head: CheckoutHead | null;
  selection: Selection | null;
  onSelect: (sel: Selection) => void;
  /** Opens the agents & skills window. */
  onOpenCatalog: () => void;
}

/**
 * Left column of the active project: its sessions (tasks) take the room; free sessions are one
 * line each below; the project's pages and the agents & skills button sit at the bottom.
 */
export function Sidebar(p: Props) {
  const is = (sel: Selection) =>
    p.selection?.kind === sel.kind && ('id' in sel ? 'id' in p.selection && p.selection.id === sel.id : true);
  const tasks = p.tasks.filter((t) => t.projectId === p.project.id);
  // Free sessions: plain Claude Code, no task and no role (the setup agent has one).
  const free = p.sessions.filter((s) => s.projectId === p.project.id && !s.taskId && !s.role);

  /** One line of the bottom block: a page of the project, with its state in a few words. */
  const navRow = (sel: Selection, title: string, meta: string, opts: { dot?: string; warn?: boolean; hint: string }) => (
    <li
      className={`session-item compact ${is(sel) ? 'selected' : ''}`}
      onClick={() => p.onSelect(sel)}
      title={opts.hint}
    >
      <span className={`status ${opts.dot ?? ''}`} />
      <span className="title">{title}</span>
      {opts.warn && <Badge className={WARN_BADGE}>!</Badge>}
      <span className="compact-meta">{meta}</span>
    </li>
  );

  const open = p.todos?.filter((t) => !t.done) ?? [];
  const services = p.project.runServices ?? [];
  const mine = p.runs.filter((r) => r.projectId === p.project.id && services.some((s) => s.id === r.serviceId));
  const up = mine.filter((r) => r.state === 'running' || r.state === 'starting');
  const runFailed = mine.some((r) => r.state === 'failed');
  // How Steffe's roles use the project's agents and skills (see SetupView).
  const setupS = setupSession(p.project.id, p.sessions);
  const analyzing = setupS && (setupS.status === 'starting' || setupS.status === 'running');
  const sbState = p.sandbox?.state;
  const sbUnchosen = p.project.isolagentFlavor === undefined;
  // Projects set up before sandboxes existed aren't nagged: they keep running on this machine.
  const sbWaiting = (sbUnchosen && !p.project.setup) || sbState === 'approval' || sbState === 'build' || sbState === 'error';
  const catalogCount = p.catalog ? p.catalog.agents.length + p.catalog.skills.length : null;

  return (
    <aside className="sidebar">
      {/* Not shown for a folder that is no git repo. */}
      {(!p.head || p.head.branch || p.head.detached) && <Badge
        variant="outline"
        className="max-w-full justify-start gap-1.5 px-2 py-1 font-mono text-xs text-foreground"
        title={`${p.head?.branch ?? p.head?.detached ?? ''}\nchecked out in the main checkout, ${p.project.path}`}
      >
        <GitBranch className="text-muted-foreground" />
        <span className="truncate">
          {p.head?.branch ?? (p.head?.detached ? `detached at ${p.head.detached}` : '…')}
        </span>
      </Badge>}
      <div className="column-head">
        <h1>Sessions <span className="muted">{tasks.length || ''}</span></h1>
        <Button variant="outline" size="xs" onClick={() => p.onSelect({ kind: 'new-task' })}><Plus /> New</Button>
      </div>
      <ul className="session-list sidebar-tasks">
        {tasks.length === 0 && <li className="muted pr-note">No sessions yet.</li>}
        {tasks.map((t) => {
          const st = taskStatus(t, p.sessions, p.permissions);
          const progress = t.plan?.items.length
            ? ` · ${t.plan.items.filter((i) => i.status === 'merged' || i.status === 'done').length}/${t.plan.items.length}`
            : '';
          return (
            <li
              key={t.id}
              className={`session-item ${is({ kind: 'task', id: t.id }) ? 'selected' : ''}`}
              onClick={() => p.onSelect({ kind: 'task', id: t.id })}
            >
              <div className="row">
                <span className={`status task-status-${st.status}`} />
                <span className="title" title={t.prompt}>{t.title}</span>
              </div>
              <div className="meta" title={`${STATUS_LABEL[st.status]}${st.detail ? `: ${st.detail}` : ''} (phase ${t.phase})`}>
                <span className={`status-label task-status-${st.status}`}>{STATUS_LABEL[st.status]}</span>
                <span className="status-detail">{st.detail}{progress}</span>
                <span>${t.totalCostUsd.toFixed(2)}</span>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="column-head sub">
        <h1 title="Plain Claude Code sessions in this project's folder, without an orchestrator">
          Free sessions <span className="muted">{free.length || ''}</span>
        </h1>
        <Button variant="ghost" size="icon-xs" title="New free session" onClick={() => p.onSelect({ kind: 'new-session' })}><Plus /></Button>
      </div>
      {free.length > 0 && (
        <ul className="session-list sidebar-free">
          {free.map((s) => {
            const asking = p.permissions.some((x) => x.sessionId === s.id);
            return (
              <li
                key={s.id}
                className={`session-item compact ${is({ kind: 'session', id: s.id }) ? 'selected' : ''}`}
                onClick={() => p.onSelect({ kind: 'session', id: s.id })}
                title={`${s.title}\n${asking ? 'needs permission' : s.status}${s.model ? ` · ${s.model}` : ''} · $${s.totalCostUsd.toFixed(2)}`}
              >
                <span className={`status ${asking ? 'task-status-waiting' : `status-${s.status}`}`} />
                <span className="title">{s.title}</span>
                {asking && <Badge className={WARN_BADGE}>!</Badge>}
                <span className="compact-meta">${s.totalCostUsd.toFixed(2)}</span>
              </li>
            );
          })}
        </ul>
      )}

      <ul className="session-list sidebar-nav">
        {navRow({ kind: 'todos' }, 'Todo', p.todos ? String(open.length || '') : '…', { hint: open[0]?.text ?? "This project's todo list" })}
        {navRow({ kind: 'run' }, 'Run', services.length ? `${up.length}/${services.length}` : '', {
          dot: runFailed ? 'status-error' : up.length ? 'status-idle' : '',
          hint: services.length
            ? `${up.length}/${services.length} servers running${runFailed ? ', one failed' : ''}`
            : "Run this project's servers and see their logs, containers and databases",
        })}
        {navRow({ kind: 'setup' }, 'Project setup', p.project.setupProposal ? 'proposal' : analyzing ? 'analyzing' : p.project.setup ? `${p.project.setup.roles.length} roles` : 'not set up', {
          dot: p.project.setupProposal ? 'task-status-handoff' : analyzing ? 'task-status-working' : '',
          warn: !!p.project.setupProposal,
          hint: "How Steffe's roles use this project's agents and skills",
        })}
        {navRow({ kind: 'sandbox' }, 'Sandbox', p.project.isolagentFlavor ? sbState ?? 'stopped' : sbUnchosen ? 'not chosen' : 'off', {
          dot: sbWaiting ? 'task-status-handoff' : sbState === 'running' || sbState === 'starting' ? 'task-status-working' : '',
          warn: sbWaiting,
          hint: p.project.isolagentFlavor ? `isolagent ${p.project.isolagentFlavor}` : "Run this project's sessions in an isolagent microVM",
        })}
      </ul>
      <Button variant="outline" size="sm" className="justify-start" onClick={p.onOpenCatalog} title="Claude Code subagents and skills of this project, and Steffe's roles and skills">
        <Blocks /> Agents &amp; skills
        {catalogCount !== null && <Badge variant="secondary" className="ml-auto">{catalogCount}</Badge>}
      </Button>
    </aside>
  );
}
