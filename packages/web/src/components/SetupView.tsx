import { useEffect, useState } from 'react';
import type {
  Attachment,
  CatalogEntry,
  PermissionRequest,
  Project,
  ProjectCatalog,
  ProjectSetup,
  RoleWiring,
  SessionSummary,
  TranscriptEntry,
} from '@steffe/shared';
import { api } from '../lib/api';
import { Markdown } from './Markdown';
import { Composer, SessionView } from './SessionView';
import { useResizable } from '../lib/useResizable';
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
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';

interface Props {
  project: Project;
  catalog: ProjectCatalog | null;
  /** The project's live setup agent, if one is running. */
  session: SessionSummary | null;
  transcripts: Record<string, TranscriptEntry[]>;
  permissions: PermissionRequest[];
  ensureTranscript: (sessionId: string) => void;
  onOpenEntry: (kind: CatalogEntry['kind'], name: string) => void;
}

/** The project's live setup agent (a task-less session in the setup role). */
export function setupSession(projectId: string, sessions: SessionSummary[]): SessionSummary | null {
  return sessions.find((s) => s.projectId === projectId && s.role === 'setup' && !s.taskId) ?? null;
}

/**
 * How Steffe's roles use the project's own agents and skills: the setup
 * agent's proposal (accept or discuss it in the chat) and the accepted setup.
 */
export function SetupView({ project, catalog, session, transcripts, permissions, ensureTranscript, onOpenEntry }: Props) {
  const leftW = useResizable({ key: 'setupLeft', initial: 55, min: 25, max: 80, unit: '%', dir: 1 });
  const proposal = project.setupProposal ?? null;
  const accepted = project.setup ?? null;
  const [showing, setShowing] = useState<'proposal' | 'accepted'>(proposal ? 'proposal' : 'accepted');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => setShowing(proposal ? 'proposal' : 'accepted'), [proposal?.updatedAt]);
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

  const send = (text: string, attachments: Attachment[]) => api.messageSetup(project.id, text, attachments);

  const running = session && (session.status === 'starting' || session.status === 'running');
  const shown = showing === 'proposal' ? proposal : accepted;
  const projectAgents = catalog?.agents.filter((e) => e.source === 'project').length ?? 0;
  const projectSkills = catalog?.skills.filter((e) => e.source === 'project').length ?? 0;

  let status: string;
  if (proposal) status = 'proposal ready';
  else if (running) status = 'analyzing…';
  else if (accepted) status = `in use · ${accepted.roles.length} roles`;
  else status = 'not set up';

  const left = (
    <section className="task-left">
      {proposal && accepted && (
        <div className="shrink-0 border-b border-border bg-card px-2.5 py-1.5">
          <Tabs value={showing} onValueChange={(v) => setShowing(v as 'proposal' | 'accepted')}>
            <TabsList className="h-8">
              <TabsTrigger value="proposal" className="text-xs">Proposal</TabsTrigger>
              <TabsTrigger value="accepted" className="text-xs">In use</TabsTrigger>
            </TabsList>
          </Tabs>
        </div>
      )}
      <div className="tab-body">
        {shown ? (
          <SetupDetail
            setup={shown}
            compareTo={showing === 'proposal' ? accepted : null}
            catalog={catalog}
            onOpenEntry={onOpenEntry}
          />
        ) : (
          <div className="muted pad">
            {running
              ? 'The setup agent is reading the project’s agents, skills and tooling. Its proposal shows up here; you can follow along and steer it in the chat.'
              : `No setup yet. The project has ${projectAgents} subagent${projectAgents === 1 ? '' : 's'} and ${projectSkills} skill${projectSkills === 1 ? '' : 's'}. Task agents already load them all, but no role is told which ones matter for its job. Analyze the project to get a proposal.`}
          </div>
        )}
      </div>
    </section>
  );

  return (
    <div className="task-view">
      <header className="session-header">
        <div>
          <h2>Project setup</h2>
          <div className="meta">How Steffe’s roles use {project.name}’s own agents and skills in tasks.</div>
        </div>
        <div className="actions">
          <Badge
            variant="outline"
            className={cn(
              'font-mono text-[11px] font-normal text-muted-foreground',
              proposal
                ? 'border-[var(--ok)] bg-[var(--ok)] text-[#0b0e14]'
                : running && 'border-[var(--accent)] text-[var(--accent)]',
            )}
          >
            {status}
          </Badge>
          {session && (
            <Badge variant="outline" className="font-mono text-[11px] font-normal text-muted-foreground">
              ${session.totalCostUsd.toFixed(2)}
            </Badge>
          )}
          {proposal && (
            <>
              <Button size="sm" disabled={busy} onClick={() => act(() => api.acceptSetup(project.id))}
                title="Use this setup for agents started from now on">
                Accept
              </Button>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => act(() => api.dismissSetup(project.id))}>
                Dismiss
              </Button>
            </>
          )}
          {!proposal && (
            <Button variant={accepted ? 'outline' : 'default'} size="sm" disabled={busy || !!running}
              onClick={() => act(() => api.analyzeSetup(project.id))}>
              {accepted || session ? 'Re-analyze' : 'Analyze project'}
            </Button>
          )}
          {accepted && !proposal && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="outline" size="sm" className="text-destructive" disabled={busy}>
                  Remove
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Remove the setup?</AlertDialogTitle>
                  <AlertDialogDescription>Stop applying this setup to new task agents?</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
                  <AlertDialogAction variant="destructive" size="sm" onClick={() => act(() => api.clearSetup(project.id))}>
                    Remove
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </div>
      </header>
      {error && (
        <Alert variant="destructive" className="mx-5 my-2 w-auto">
          <AlertDescription className="font-mono text-xs whitespace-pre-wrap">{error}</AlertDescription>
        </Alert>
      )}
      {session ? (
        <div className="task-body" style={{ '--task-left': leftW.css } as React.CSSProperties}>
          <div className="resize-handle at-task-left" {...leftW.handleProps} />
          {left}
          <section className="task-right">
            <SessionView
              key={session.id}
              session={session}
              transcript={transcripts[session.id] ?? []}
              permissions={permissions.filter((p) => p.sessionId === session.id)}
              compact
              // An agent that has stopped is brought back by the message.
              onSend={send}
              canSend
            />
          </section>
        </div>
      ) : (
        <div className="task-body" style={{ '--task-left': leftW.css } as React.CSSProperties}>
          <div className="resize-handle at-task-left" {...leftW.handleProps} />
          {left}
          <section className="task-right">
            <div className="session-view compact">
              <div className="muted pad setup-idle">
                {accepted || proposal
                  ? 'The setup agent is not running. Write to it to change the setup, ask about it, or have it write a skill, an agent or a CLAUDE.md note it suggested: it picks up where you left off.'
                  : 'Write to the setup agent to tell it what you want from the setup, or use Analyze project for a full proposal.'}
              </div>
              <Composer onSend={send} disabledReason={null} draftKey={`setup:${project.id}`} />
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

function SetupDetail({
  setup,
  compareTo,
  catalog,
  onOpenEntry,
}: {
  setup: ProjectSetup;
  compareTo: ProjectSetup | null;
  catalog: ProjectCatalog | null;
  onOpenEntry: Props['onOpenEntry'];
}) {
  const change = (w: RoleWiring): string | null => {
    if (!compareTo) return null;
    const old = compareTo.roles.find((r) => r.role === w.role);
    if (!old) return 'new';
    return JSON.stringify(old) === JSON.stringify(w) ? null : 'changed';
  };
  const dropped = compareTo?.roles.filter((r) => !setup.roles.some((w) => w.role === r.role)) ?? [];
  const exists = (kind: CatalogEntry['kind'], name: string) =>
    !catalog || (kind === 'agent' ? catalog.agents : catalog.skills).some((e) => e.source === 'project' && e.name === name);
  const chip = (kind: CatalogEntry['kind'], name: string) => (
    <Button
      key={`${kind}:${name}`}
      variant="outline"
      size="xs"
      className={cn(
        'h-5 rounded-full px-2 font-mono text-[11px] font-normal',
        kind === 'skill' ? 'border-[var(--ok)]' : 'border-[var(--accent)]',
      )}
      disabled={!exists(kind, name)}
      title={exists(kind, name) ? `Open the ${kind}` : `No project ${kind} named ${name} any more`}
      onClick={() => onOpenEntry(kind, name)}>
      <span className="text-muted-foreground">{kind}</span> {name}
    </Button>
  );

  return (
    <div className="pad setup-detail">
      <Markdown>{setup.summary}</Markdown>
      <h3>Roles</h3>
      {setup.roles.length === 0 && <p className="muted">No role needs anything beyond CLAUDE.md.</p>}
      {setup.roles.map((w) => (
        <Card key={w.role} className="my-2 gap-0 rounded-lg px-3 py-2 shadow-none">
          <div className="flex flex-wrap items-center gap-2">
            <strong>{w.role}</strong>
            {change(w) && (
              <Badge
                variant="outline"
                className={cn(
                  'font-mono text-[11px] font-normal',
                  change(w) === 'new' ? 'border-[var(--ok)] text-[var(--ok)]' : 'border-[var(--warn)] text-[var(--warn)]',
                )}
              >
                {change(w)}
              </Badge>
            )}
            <span className="ml-auto flex flex-wrap gap-1">
              {w.skills.map((s) => chip('skill', s))}
              {w.agents.map((a) => chip('agent', a))}
            </span>
          </div>
          <Markdown>{w.guidance}</Markdown>
        </Card>
      ))}
      {dropped.length > 0 && (
        <p className="muted">No longer wired: {dropped.map((r) => r.role).join(', ')}.</p>
      )}
      {setup.suggestions.length > 0 && (
        <>
          <h3>Suggestions</h3>
          <ul className="pl-5">
            {setup.suggestions.map((s, i) => (
              <li key={i}><Markdown>{s}</Markdown></li>
            ))}
          </ul>
        </>
      )}
      <p className="muted small-text">Updated {new Date(setup.updatedAt).toLocaleString()}</p>
    </div>
  );
}
