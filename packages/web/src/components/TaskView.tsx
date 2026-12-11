import { useEffect, useState } from 'react';
import { ChevronDown, ExternalLink } from 'lucide-react';
import type { Attachment, PermissionRequest, SessionSummary, Task, TaskAgent, TranscriptEntry, WorkItem } from '@steffe/shared';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Label } from '@/components/ui/label';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { api } from '../lib/api';
import { STATUS_LABEL, taskStatus, type TaskStatus } from '../lib/taskStatus';
import { DesignModal } from './DesignModal';
import { Markdown } from './Markdown';
import { RetroView } from './RetroView';
import { Composer, SessionView } from './SessionView';
import { Transcript } from './Transcript';
import { useResizable } from '../lib/useResizable';

interface Props {
  task: Task;
  sessions: SessionSummary[];
  transcripts: Record<string, TranscriptEntry[]>;
  permissions: PermissionRequest[];
  ensureTranscript: (sessionId: string) => void;
}

const COLUMNS: { title: string; statuses: WorkItem['status'][] }[] = [
  { title: 'To do', statuses: ['todo'] },
  { title: 'In progress', statuses: ['in_progress', 'needs_fix'] },
  { title: 'Validating', statuses: ['in_review', 'testing', 'awaiting_user'] },
  { title: 'Blocked', statuses: ['blocked'] },
  { title: 'Done', statuses: ['merged', 'done'] },
];

const VALIDATOR_ROLES = new Set(['reviewer', 'tester']);

/** A compact outlined pill (status, cost, validator...). */
const PILL = 'rounded-full border-border px-2 py-0 font-mono text-[11px] font-normal text-muted-foreground';
const ACCENT = 'text-primary border-primary';
const WARN = 'text-[var(--warn)] border-[var(--warn)]';
const BAD = 'text-destructive border-destructive';
const OK = 'text-[var(--ok)] border-[var(--ok)]';

const TASK_STATUS_PILL: Partial<Record<TaskStatus, string>> = {
  working: ACCENT,
  waiting: 'text-[#0b0e14] bg-[var(--warn)] border-[var(--warn)]',
  handoff: 'text-[#0b0e14] bg-[var(--ok)] border-[var(--ok)]',
  failed: BAD,
};

const ITEM_STATUS_PILL: Partial<Record<WorkItem['status'], string>> = {
  in_progress: ACCENT,
  in_review: ACCENT,
  testing: ACCENT,
  needs_fix: WARN,
  awaiting_user: WARN,
  blocked: BAD,
  merged: OK,
  done: OK,
};

function ItemStatusPill({ status, className }: { status: WorkItem['status']; className?: string }) {
  return (
    <Badge variant="outline" className={cn(PILL, ITEM_STATUS_PILL[status], className)}>
      {status.replace('_', ' ')}
    </Badge>
  );
}

/** Permission requests waiting for the user. */
function PermBadge() {
  return <Badge className="rounded-full bg-[var(--warn)] px-1.5 py-0 text-[11px] font-bold text-black">?</Badge>;
}

const AGENT_LINK = 'h-auto p-0 font-mono text-[11px] font-normal';
const TAB_LIST = 'h-auto w-full shrink-0 justify-start gap-0.5 overflow-x-auto rounded-none border-b bg-card px-2.5 py-1.5';
const TAB_TRIGGER = 'h-7 flex-none px-3 py-1 text-[13px] font-normal';

export function TaskView({ task, sessions, transcripts, permissions, ensureTranscript }: Props) {
  const leftW = useResizable({ key: 'taskLeft', initial: 45, min: 20, max: 80, unit: '%', dir: 1 });
  // The orchestrator is the user's only contact; every other agent runs autonomously.
  const defaultAgent = task.agents.some((a) => a.name === 'orchestrator') ? 'orchestrator' : (task.agents[0]?.name ?? 'orchestrator');
  const [agentName, setAgentName] = useState(defaultAgent);
  const [tab, setTab] = useState<'board' | 'report' | 'retro'>(task.report ? 'report' : 'board');
  const [answer, setAnswer] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteBranches, setDeleteBranches] = useState(false);
  const [designOpen, setDesignOpen] = useState(false);
  // What the confirm dialog asks; kept while it closes so its text doesn't change mid-animation.
  const [confirming, setConfirming] = useState<'cancel' | 'handoff'>('cancel');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const ask = (what: 'cancel' | 'handoff') => {
    setConfirming(what);
    setConfirmOpen(true);
  };
  const designPending = !!task.question?.images?.length;
  // Reviewers/testers started without an item check the whole task branch; no item card holds them.
  const branchValidators = task.agents.filter(
    (a) => !a.itemId && VALIDATOR_ROLES.has(a.role) && a.state !== 'closed' && a.busy,
  );

  useEffect(() => setAgentName(defaultAgent), [task.id, defaultAgent]);
  const sendAnswer = () =>
    act(async () => {
      await api.answerTask(task.id, answer);
      setAnswer('');
    });
  useEffect(() => {
    if (task.report) setTab('report');
  }, [task.report]);

  const agent = task.agents.find((a) => a.name === agentName) ?? task.agents[0];
  const session = agent ? sessions.find((s) => s.id === agent.sessionId) : undefined;
  useEffect(() => {
    if (session) ensureTranscript(session.id);
  }, [session?.id, ensureTranscript]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = () =>
    act(async () => {
      const { warnings } = await api.deleteTask(task.id, deleteBranches || task.phase === 'done');
      // The view unmounts once the task is gone, so report cleanup failures outside it.
      if (warnings.length) alert(`Task deleted, but some cleanup failed:\n\n${warnings.join('\n')}`);
    }).finally(() => setDeleting(false));

  const items = task.plan?.items ?? [];
  const itemBranches = items.map((i) => i.branch).filter((b): b is string => !!b);
  const live = ['triage', 'planning', 'executing', 'escalated', 'finishing'].includes(task.phase);
  // The orchestrator stays reachable after the task ends: messaging it resumes it.
  const orchSend = (text: string, attachments: Attachment[]) => api.messageTask(task.id, text, attachments);
  const orchDisabled = task.phase === 'paused' ? 'The task is paused: resume it to continue' : null;
  // A retro looks back at a round that has ended.
  const canRetro = ['review', 'done', 'cancelled', 'failed'].includes(task.phase) && task.agents.length > 1;
  // A task that took over a pull request (checkout_pr) has a branch but no worktree.
  const canHandoff = !live && task.phase !== 'paused' && (!!task.worktreePath || (task.adoptedPr != null && !task.handedOff));
  const confirmed = () => {
    setConfirmOpen(false);
    if (confirming === 'cancel') void act(() => api.cancelTask(task.id));
    if (confirming === 'handoff') void act(() => api.handoffTask(task.id));
  };
  const agentPerms = (a: TaskAgent) => permissions.filter((p) => p.sessionId === a.sessionId).length;

  const agentBadges = (a: TaskAgent) => (
    <>
      {agentPerms(a) > 0 && <PermBadge />}
      {a.pendingQuestion && (
        <Badge variant="outline" className={PILL} title={`Waiting for the orchestrator: ${a.pendingQuestion}`}>Q</Badge>
      )}
      {a.state === 'queued' && (
        <Badge variant="outline" className={PILL} title="Queued: starts when an agent slot frees up">…</Badge>
      )}
    </>
  );
  const agentTitle = (a: TaskAgent) =>
    `${a.role}${a.itemId ? ` · ${a.itemId}` : ''} · ${formatMinutes(a.activeMs)} active · $${a.costUsd.toFixed(2)} · ${a.cwd}`;

  return (
    <div className="task-view">
      <header className="session-header">
        <div>
          <h2>{task.title}</h2>
          <div className="meta mono task-path" title={task.worktreePath ?? undefined}>
            {task.handedOff
              ? `${task.handedOff} · checked out in your main checkout`
              : task.worktreePath || task.adoptedPr != null
                ? `${task.branch} ← ${task.baseBranch}`
                : `${task.baseBranch} · no worktree yet`}
          </div>
        </div>
        <div className="actions">
          {(() => {
            const st = taskStatus(task, sessions, permissions);
            return (
              <Badge variant="outline" className={cn(PILL, TASK_STATUS_PILL[st.status])} title={`phase: ${task.phase}`}>
                {STATUS_LABEL[st.status]}{st.detail ? ` · ${st.detail}` : ''}
              </Badge>
            );
          })()}
          <Badge variant="outline" className={PILL}>${task.totalCostUsd.toFixed(2)}</Badge>
          {task.design && (
            <Button size="sm" variant={designPending ? 'default' : 'outline'} onClick={() => setDesignOpen(true)}
              title={designPending ? 'The design is waiting for your review' : 'The latest design the designer mocked up'}>
              Design
            </Button>
          )}
          {task.prUrl && (
            <Badge variant="outline" asChild className={cn(PILL, ACCENT)}>
              <a href={task.prUrl} target="_blank" rel="noreferrer">PR <ExternalLink /></a>
            </Badge>
          )}
          {task.phase === 'planning' && (
            <Button size="sm" disabled={busy || !items.length} onClick={() => act(() => api.approveTask(task.id))}
              title={items.length ? 'Approve the plan (or just tell the orchestrator in the chat)' : 'The planner has not produced work items yet'}>
              Approve plan
            </Button>
          )}
          {live && <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => api.pauseTask(task.id))}>Pause</Button>}
          {task.phase === 'paused' && (
            <Button size="sm" disabled={busy} onClick={() => act(() => api.resumeTask(task.id))}>Resume</Button>
          )}
          {task.phase === 'review' && (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => act(() => api.completeTask(task.id))}
              title="Tested, merged or otherwise closed: mark the task done. You can still chat with the orchestrator.">
              Mark done
            </Button>
          )}
          {(live || task.phase === 'paused' || task.phase === 'review') && (
            <Button size="sm" variant="outline" className="text-destructive" disabled={busy} onClick={() => ask('cancel')}>
              Cancel
            </Button>
          )}
          {canHandoff && (
            <Button size="sm" disabled={busy} onClick={() => ask('handoff')}
              title="Remove the task worktree and check the branch out in your main checkout for local testing">
              Handoff
            </Button>
          )}
          {!live && (
            <Button size="sm" variant="outline" className="text-destructive" disabled={busy} onClick={() => setDeleting(true)}>
              Delete
            </Button>
          )}
        </div>
      </header>
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirming === 'handoff' ? `Hand off "${task.title}"?` : 'Cancel this task?'}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirming === 'handoff'
                ? `The task's worktrees are removed (agents' running apps are stopped) and ${task.branch} is checked out in your main checkout. Both must have no uncommitted changes.`
                : 'Agents are stopped; worktrees and branches stay.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel size="sm">{confirming === 'cancel' ? 'Keep it' : 'Cancel'}</AlertDialogCancel>
            <AlertDialogAction size="sm" variant={confirming === 'cancel' ? 'destructive' : 'default'} onClick={confirmed}>
              {confirming === 'handoff' ? 'Handoff' : 'Cancel task'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Dialog open={deleting} onOpenChange={(o) => !o && !busy && setDeleting(false)}>
        <DialogContent className="gap-3.5 sm:max-w-[460px]" showCloseButton={!busy}>
          <DialogHeader>
            <DialogTitle className="text-[17px]">Delete task?</DialogTitle>
            <DialogDescription>
              <strong className="font-semibold text-foreground">{task.title}</strong> and its agents, transcripts and worktrees will be removed.
            </DialogDescription>
          </DialogHeader>
          <Label
            htmlFor="delete-task-branches"
            className={cn(
              'cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-[13px] font-normal leading-normal hover:border-primary',
              (deleteBranches || task.phase === 'done') && 'border-destructive hover:border-destructive',
            )}
          >
            <Checkbox
              id="delete-task-branches"
              className="mt-0.5 data-[state=checked]:border-destructive data-[state=checked]:bg-destructive"
              checked={deleteBranches || task.phase === 'done'}
              disabled={busy || task.phase === 'done'}
              onCheckedChange={(v) => setDeleteBranches(v === true)}
            />
            <div>
              <div className="font-medium">Also delete branches{task.prUrl ? ' and close the PR' : ''}</div>
              <div className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {itemBranches.length ? `${itemBranches.length + 1} branches` : <span className="mono">{task.branch}</span>}, locally and on origin.
                Your main checkout goes back to <span className="mono">{task.baseBranch}</span>, updated from origin.
              </div>
            </div>
          </Label>
          <DialogFooter>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => setDeleting(false)}>Cancel</Button>
            <Button size="sm" variant="destructive" disabled={busy} onClick={remove}>
              {busy ? 'Deleting…' : 'Delete'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {error && (
        <Alert variant="destructive" className="mx-5 my-2 w-auto px-2.5 py-2">
          <AlertDescription className="font-mono text-xs whitespace-pre-wrap">{error}</AlertDescription>
        </Alert>
      )}
      {task.lastError && (
        <Alert variant="destructive" className="mx-5 my-2 w-auto px-2.5 py-2">
          <AlertDescription className="font-mono text-xs whitespace-pre-wrap">{task.lastError}</AlertDescription>
        </Alert>
      )}
      {task.question && designPending && (
        <div className="question design-ready">
          <div>
            <strong>A design is ready for your review</strong>
            <div className="muted">
              {task.question.images!.length} screenshot{task.question.images!.length === 1 ? '' : 's'}, with the orchestrator's questions next to them.
            </div>
          </div>
          <Button size="sm" onClick={() => setDesignOpen(true)}>Review design</Button>
        </div>
      )}
      {task.question && !designPending && (
        <div className="question">
          <div className="question-body">
            <strong>The orchestrator needs your input</strong>
            <Markdown>{task.question.text}</Markdown>
          </div>
          <div className="input-row">
            <Textarea value={answer} onChange={(e) => setAnswer(e.target.value)} rows={2}
              className="min-h-14 flex-1 resize-y md:text-[13px]"
              placeholder="Your answer…"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && answer.trim()) {
                  void sendAnswer();
                }
              }} />
            <Button size="sm" disabled={busy || !answer.trim()} onClick={() => void sendAnswer()}>Answer</Button>
          </div>
        </div>
      )}
      {task.design && (
        <DesignModal task={task} design={task.design} open={designOpen} onClose={() => setDesignOpen(false)} />
      )}
      <div className="task-body" style={{ '--task-left': leftW.css } as React.CSSProperties}>
        <div className="resize-handle at-task-left" {...leftW.handleProps} />
        <section className="task-left">
          <PlanSummary task={task} />
          <Tabs value={tab} onValueChange={(v) => setTab(v as typeof tab)} className="gap-0">
            <TabsList className={TAB_LIST}>
              <TabsTrigger value="board" className={TAB_TRIGGER}>Board ({items.length})</TabsTrigger>
              {task.report && <TabsTrigger value="report" className={TAB_TRIGGER}>Report</TabsTrigger>}
              {(task.retro || canRetro) && (
                <TabsTrigger value="retro" className={TAB_TRIGGER}>
                  Retro{task.retro?.state === 'running' ? ' …' : ''}
                </TabsTrigger>
              )}
            </TabsList>
          </Tabs>
          <div className="tab-body">
            {tab === 'board' && (
              items.length === 0 ? (
                <div className="muted pad">
                  {task.phase === 'triage'
                    ? 'No plan yet. The orchestrator on the right is sizing up the request: it plans the work and starts a developer (or a planner or designer, if you ask for one).'
                    : 'No plan yet. The planner is drafting it; the orchestrator on the right relays its questions to you, and the board fills in as the plan takes shape.'}
                </div>
              ) : (
                <div className="board">
                  {COLUMNS.map((col) => {
                    const colItems = items.filter((i) => col.statuses.includes(i.status));
                    if (col.title === 'Blocked' && colItems.length === 0) return null;
                    const branchCheck = col.title === 'Validating' && branchValidators.length > 0;
                    return (
                      <div key={col.title} className="board-col">
                        <div className="board-col-title">
                          {col.title} <span className="muted">{colItems.length + (branchCheck ? 1 : 0)}</span>
                        </div>
                        {branchCheck && <BranchCheckCard task={task} agents={branchValidators} onAgent={setAgentName} />}
                        {colItems.map((i) => <ItemCard key={i.id} item={i} task={task} onAgent={setAgentName} />)}
                      </div>
                    );
                  })}
                </div>
              )
            )}
            {tab === 'retro' && <RetroView task={task} canRun={canRetro} />}
            {tab === 'report' && task.report && (
              <div className="pad">
                {task.prUrl ? (
                  <p><a href={task.prUrl} target="_blank" rel="noreferrer">{task.prUrl}</a></p>
                ) : task.handedOff ? (
                  <p className="muted">No pull request (no remote). <span className="mono">{task.handedOff}</span> is checked out in your main checkout.</p>
                ) : (
                  <p className="muted">No pull request (no remote). Test locally in <span className="mono">{task.worktreePath}</span>, or hand it off to check it out in your main checkout.</p>
                )}
                <Markdown>{task.report}</Markdown>
              </div>
            )}
          </div>
        </section>
        <section className="task-right">
          <Tabs value={agent?.name ?? ''} onValueChange={setAgentName} className="gap-0">
            <TabsList className={TAB_LIST}>
              {agentGroups(task.agents).map(({ role, agents }) =>
                agents.length === 1 ? (
                  <TabsTrigger key={role} value={agents[0].name} className={TAB_TRIGGER} title={agentTitle(agents[0])}>
                    <span className={`status ${agentDot(agents[0], sessions)}`} />
                    {agents[0].name}
                    {agentBadges(agents[0])}
                  </TabsTrigger>
                ) : (
                  <AgentGroupMenu key={role} role={role} agents={agents} sessions={sessions} active={agent?.name}
                    onSelect={setAgentName} perms={agents.reduce((n, a) => n + agentPerms(a), 0)}
                    badges={agentBadges} title={agentTitle} />
                ),
              )}
            </TabsList>
          </Tabs>
          {agent && session ? (
            <SessionView
              key={session.id}
              session={session}
              transcript={transcripts[session.id] ?? []}
              permissions={permissions.filter((p) => p.sessionId === session.id)}
              compact
              {...(agent.role === 'orchestrator'
                ? { onSend: orchSend, canSend: !orchDisabled, draftKey: `task:${task.id}:orchestrator` }
                : {})}
            />
          ) : (
            agent ? (
              <StoredAgent task={task} agent={agent}
                composer={agent.role === 'orchestrator' && <Composer onSend={orchSend} disabledReason={orchDisabled} steffeSkills
                  draftKey={`task:${task.id}:orchestrator`} />} />
            ) : <div className="muted pad">No agents yet.</div>
          )}
        </section>
      </div>
    </div>
  );
}

/** Always-visible summary of the plan: progress, the original request and the spec. */
function PlanSummary({ task }: { task: Task }) {
  const items = task.plan?.items ?? [];
  const done = items.filter((i) => i.status === 'merged' || i.status === 'done').length;
  const active = items.filter((i) => ['in_progress', 'in_review', 'testing', 'needs_fix', 'awaiting_user'].includes(i.status)).length;
  const blocked = items.filter((i) => i.status === 'blocked').length;
  const pct = items.length ? Math.round((done / items.length) * 100) : 0;
  return (
    <div className="plan-summary">
      <div className="plan-summary-head">
        <strong>Plan</strong>
        {items.length > 0 ? (
          <span className="muted">
            {done}/{items.length} done{active ? ` · ${active} active` : ''}{blocked ? ` · ${blocked} blocked` : ''}
            {task.phase === 'planning' && ' · awaiting approval'}
          </span>
        ) : (
          <span className="muted">{task.phase === 'triage' ? 'the orchestrator is triaging…' : task.phase === 'planning' ? 'the planner is drafting…' : 'no plan'}</span>
        )}
      </div>
      {items.length > 0 && (
        <div className="progress"><div style={{ width: `${pct}%` }} className={blocked ? 'blocked' : ''} /></div>
      )}
      <div className="plan-summary-body">
        <div className="plan-request"><span className="muted">Request: </span>{task.prompt}</div>
        {task.plan?.spec && <Markdown className="plan-spec">{task.plan.spec}</Markdown>}
        {items.length > 0 && (
          <ol className="plan-items">
            {items.map((i) => (
              <li key={i.id}>
                <ItemStatusPill status={i.status} className="px-1.5 text-[10px]" /> {i.title}
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}

/** Read-only transcript of an agent that is not running (closed, or the server restarted). */
function StoredAgent({ task, agent, composer }: { task: Task; agent: TaskAgent; composer?: React.ReactNode }) {
  const [entries, setEntries] = useState<TranscriptEntry[] | null>(null);
  useEffect(() => {
    setEntries(null);
    api.agentHistory(task.id, agent.name).then(setEntries).catch(() => setEntries([]));
  }, [task.id, agent.name, agent.claudeSessionId]);
  return (
    <div className="session-view compact">
      <header className="session-header">
        <div className="muted">
          <strong>{agent.name}</strong> is not running ({agent.state})
          {agent.state === 'queued'
            ? ': it starts by itself when an agent slot frees up.'
            : task.phase === 'paused'
            ? '. Resume the task to bring it back.'
            : composer
              ? '. Send a message to bring it back.'
              : ''}
        </div>
      </header>
      {entries === null ? (
        <div className="muted pad">Loading…</div>
      ) : (
        <Transcript
          entries={entries}
          resetKey={`${task.id}:${agent.name}`}
          chatFooter={agent.lastReport && <pre className="report-pre">{agent.lastReport}</pre>}
        />
      )}
      {composer}
    </div>
  );
}

/** A role with several agents: one tab that opens a dropdown listing them. */
function AgentGroupMenu({ role, agents, sessions, active, onSelect, perms, badges, title }: {
  role: string;
  agents: TaskAgent[];
  sessions: SessionSummary[];
  active?: string;
  onSelect: (name: string) => void;
  perms: number;
  badges: (a: TaskAgent) => React.ReactNode;
  title: (a: TaskAgent) => string;
}) {
  const current = agents.find((a) => a.name === active);
  const questions = agents.filter((a) => a.pendingQuestion).length;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="sm" title={agents.map((a) => a.name).join(', ')}
          className={cn(
            'h-7 gap-1.5 border border-transparent px-3 py-1 text-[13px] font-normal text-foreground/60 hover:text-foreground',
            current && 'border-input bg-input/30 text-foreground',
          )}>
          <span className={`status ${current ? agentDot(current, sessions) : groupDot(agents, sessions)}`} />
          {current ? current.name : `${roleLabel(role)} (${agents.length})`}
          {perms > 0 && <PermBadge />}
          {questions > 0 && <Badge variant="outline" className={PILL} title={`${questions} waiting for the orchestrator`}>Q</Badge>}
          <ChevronDown className="size-3 opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[60vh] min-w-[200px] max-w-[320px]">
        <DropdownMenuLabel className="px-2 pt-1 pb-0.5 text-[11px] font-normal tracking-wide text-muted-foreground uppercase">
          {roleLabel(role)} ({agents.length})
        </DropdownMenuLabel>
        {agents.map((a) => (
          <DropdownMenuItem key={a.name} title={title(a)} onSelect={() => onSelect(a.name)}
            className={cn('gap-1.5 text-[13px] whitespace-nowrap', a.name === active && 'bg-accent font-semibold')}>
            <span className={`status ${agentDot(a, sessions)}`} />
            <span className="flex-1 truncate">{a.name}</span>
            {a.itemId && <span className="font-mono text-[11px] text-muted-foreground">{a.itemId}</span>}
            {badges(a)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Agents grouped by role, groups in order of first appearance. */
function agentGroups(agents: TaskAgent[]): { role: string; agents: TaskAgent[] }[] {
  const groups = new Map<string, TaskAgent[]>();
  for (const a of agents) groups.set(a.role, [...(groups.get(a.role) ?? []), a]);
  return [...groups].map(([role, agents]) => ({ role, agents }));
}

function roleLabel(role: string): string {
  return `${role.charAt(0).toUpperCase()}${role.slice(1)}s`;
}

const DOT_PRIORITY = ['status-error', 'status-running', 'status-starting', 'status-idle', 'status-ended'];

/** The most noteworthy state among a group's agents. */
function groupDot(agents: TaskAgent[], sessions: SessionSummary[]): string {
  const dots = agents.map((a) => agentDot(a, sessions));
  return DOT_PRIORITY.find((d) => dots.includes(d)) ?? 'status-ended';
}

function agentDot(a: TaskAgent, sessions: SessionSummary[]): string {
  const s = sessions.find((x) => x.id === a.sessionId);
  if (!s || a.state === 'closed') return 'status-ended';
  return `status-${s.status}`;
}

function ItemCard({ item, task, onAgent }: { item: WorkItem; task: Task; onAgent: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const agents = task.agents.filter((a) => a.itemId === item.id);
  return (
    <div className={`item-card item-${item.status}`} onClick={() => setOpen(!open)}>
      <div className="item-head">
        <span className="mono muted">{item.id}</span>
        <ItemStatusPill status={item.status} />
      </div>
      <div className="item-title">{item.title}</div>
      <div className="item-meta">
        {item.kind === 'design' && <Badge variant="outline" className={PILL}>design</Badge>}
        {item.mode === 'shared' && <Badge variant="outline" className={PILL}>shared</Badge>}
        {item.validators.map((v) => <Badge key={v} variant="outline" className={PILL}>{v}</Badge>)}
        {item.attempts > 0 && <Badge variant="outline" className={cn(PILL, WARN)}>fix {item.attempts}</Badge>}
        {item.dependsOn.length > 0 && <span className="muted">after {item.dependsOn.join(', ')}</span>}
      </div>
      {agents.length > 0 && (
        <div className="item-agents">
          {agents.map((a) => (
            <Button key={a.name} variant="link" className={AGENT_LINK} onClick={(e) => { e.stopPropagation(); onAgent(a.name); }}>
              {a.name}{a.pendingQuestion ? ' (asking)' : a.busy ? ' …' : ''}
            </Button>
          ))}
        </div>
      )}
      {open && (
        <div className="item-detail" onClick={(e) => e.stopPropagation()}>
          <Markdown>{item.description}</Markdown>
          <strong>Acceptance criteria</strong>
          <ul>{item.acceptanceCriteria.map((c, i) => <li key={i}>{c}</li>)}</ul>
          {item.branch && <div className="mono muted">{item.branch}</div>}
          {item.notes.length > 0 && (
            <>
              <strong>Notes</strong>
              <ul className="notes">
                {item.notes.map((n, i) => (
                  <li key={i}><span className="mono muted">{n.by}</span> {n.text}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Validation of the whole task branch (a final review or test), shown while it runs. */
function BranchCheckCard({ task, agents, onAgent }: { task: Task; agents: TaskAgent[]; onAgent: (name: string) => void }) {
  return (
    <div className="item-card item-in_review">
      <div className="item-head">
        <span className="mono muted">{task.branch ?? 'task branch'}</span>
        <ItemStatusPill status="in_review" />
      </div>
      <div className="item-title">Whole task branch</div>
      <div className="item-meta">
        {[...new Set(agents.map((a) => a.role))].map((r) => <Badge key={r} variant="outline" className={PILL}>{r}</Badge>)}
      </div>
      <div className="item-agents">
        {agents.map((a) => (
          <Button key={a.name} variant="link" className={AGENT_LINK} onClick={() => onAgent(a.name)}>
            {a.name}{a.pendingQuestion ? ' (asking)' : ' …'}
          </Button>
        ))}
      </div>
    </div>
  );
}

/** Agent working time, e.g. "12 min" or "1 h 05 min". */
function formatMinutes(ms: number): string {
  const min = Math.round((ms ?? 0) / 60_000);
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
}
