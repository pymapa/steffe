import { useEffect, useState } from 'react';
import type { FlavorListing, Project, SandboxStatus } from '@steffe/shared';
import { api } from '../lib/api';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';

interface Props {
  project: Project;
  sandbox: SandboxStatus | null;
  /** The user made the project's first choice (a flavor or none): its setup agent starts now. */
  onFirstChoice: () => void;
}

const WORKING = 'border-[var(--accent)] text-[var(--accent)]';
const HANDOFF = 'border-[var(--ok)] bg-[var(--ok)] text-[#0b0e14]';
const STATE_CLASS: Partial<Record<SandboxStatus['state'], string>> = {
  running: WORKING,
  starting: WORKING,
  approval: HANDOFF,
  build: HANDOFF,
};

/** Radix Select items can't have an empty value: this one stands for "none". */
const NONE = '__none__';

const FIELD = 'mb-3 flex items-center gap-2.5';
const FIELD_LABEL = 'min-w-[120px] font-normal';
const CONTROL = 'h-8 w-auto min-w-[280px]';

function memGbOf(project: Project): string {
  return project.sandboxMemMb ? String(project.sandboxMemMb / 1024) : '';
}

/** Which isolagent flavor (microVM image) the project's sessions run in, and that sandbox's state. */
export function SandboxView({ project, sandbox, onFirstChoice }: Props) {
  const [listing, setListing] = useState<FlavorListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [accounts, setAccounts] = useState<string[]>([]);
  const [email, setEmail] = useState(project.gitEmail ?? '');
  const [cpus, setCpus] = useState(String(project.sandboxCpus ?? ''));
  const [memGb, setMemGb] = useState(memGbOf(project));
  const githubUser = project.githubUser ?? '';
  const flavor = project.isolagentFlavor ?? '';
  const unchosen = project.isolagentFlavor === undefined;
  const choose = async (value: string | null) => {
    await api.setFlavor(project.id, value);
    if (unchosen) onFirstChoice();
  };

  useEffect(() => {
    api.listFlavors(project.id).then(setListing, (e) => setError(String(e)));
  }, [project.id]);

  useEffect(() => {
    api.listGithubAccounts().then((r) => setAccounts(r.accounts), () => setAccounts([]));
  }, []);

  useEffect(() => setEmail(project.gitEmail ?? ''), [project.id, project.gitEmail]);

  useEffect(() => {
    setCpus(String(project.sandboxCpus ?? ''));
    setMemGb(memGbOf(project));
  }, [project.id, project.sandboxCpus, project.sandboxMemMb]);

  /** Save the CPU and memory fields if they differ from the project's; an invalid one is put back. */
  const saveResources = () => {
    const c = cpus.trim() ? Number(cpus) : null;
    const m = memGb.trim() ? Math.round(Number(memGb) * 1024) : null;
    const bad = (v: number | null) => v !== null && !(Number.isInteger(v) && v > 0);
    if (bad(c) || bad(m)) {
      setCpus(String(project.sandboxCpus ?? ''));
      setMemGb(memGbOf(project));
      setError('CPUs must be a positive whole number and memory a positive number of GB.');
      return;
    }
    if (c === (project.sandboxCpus ?? null) && m === (project.sandboxMemMb ?? null)) return;
    void act(() => api.setSandboxResources(project.id, c, m));
  };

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

  const known = listing?.flavors.some((f) => f.name === flavor);

  return (
    <div className="task-view">
      <header className="session-header">
        <div>
          <h2>Sandbox</h2>
          <div className="meta">Run {project.name}’s sessions in an isolagent microVM instead of on this machine.</div>
        </div>
        <div className="actions">
          {sandbox && (
            <Badge
              variant="outline"
              className={cn('font-mono text-[11px] font-normal text-muted-foreground', STATE_CLASS[sandbox.state])}
            >
              {sandbox.state}
            </Badge>
          )}
          {sandbox && sandbox.state !== 'running' && sandbox.state !== 'starting' && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => act(() => api.startSandbox(project.id))}>
              Start
            </Button>
          )}
          {sandbox && (sandbox.state === 'running' || sandbox.state === 'starting') && (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => act(() => api.stopSandbox(project.id))}>
              Stop
            </Button>
          )}
        </div>
      </header>
      {error && (
        <Alert variant="destructive" className="mx-5 my-2 w-auto">
          <AlertDescription className="font-mono text-xs whitespace-pre-wrap">{error}</AlertDescription>
        </Alert>
      )}
      <div className="task-body single">
        <section className="task-left">
          <div className="pad sandbox-view">
            <div className={FIELD}>
              <Label htmlFor="sandbox-flavor" className={FIELD_LABEL}>Flavor</Label>
              <Select value={unchosen ? '' : flavor || NONE} disabled={busy || !listing}
                onValueChange={(v) => act(() => choose(v === NONE ? null : v))}>
                <SelectTrigger id="sandbox-flavor" size="sm" className={CONTROL}>
                  <SelectValue placeholder="Choose…" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>None: run on this machine</SelectItem>
                  {flavor && !known && <SelectItem value={flavor}>{flavor}</SelectItem>}
                  {listing?.flavors.map((f) => (
                    <SelectItem key={f.name} value={f.name} disabled={f.agent !== 'claude'}>
                      {f.name}
                      {f.agent !== 'claude' ? ` (${f.agent}: not supported)` : !f.imageBuilt ? ' (image not built)' : f.imageStale ? ' (image out of date)' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {unchosen && <p>Choose where this project's sessions run. The project setup starts after that.</p>}
            {listing && !listing.available && (
              <Alert variant="destructive" className="my-2">
                <AlertDescription className="font-mono text-xs whitespace-pre-wrap">isolagent: {listing.reason}</AlertDescription>
              </Alert>
            )}
            <p className="muted">
              Applies to sessions started from now on. A sandbox keeps its own session history and Claude login: log in
              once with <code>isolagent run --flavor {flavor || '<flavor>'}</code> in a terminal. Tasks started before the
              project had a sandbox can't continue in it. While you have stopped the sandbox, sessions run on this
              machine instead, until you start it again; a resumed session continues where it left off, on either side.
            </p>
            <div className={FIELD}>
              <Label htmlFor="sandbox-account" className={FIELD_LABEL}>GitHub account</Label>
              <Select value={githubUser || NONE} disabled={busy}
                onValueChange={(v) => act(() => api.setAccount(project.id, v === NONE ? null : v, project.gitEmail ?? null))}>
                <SelectTrigger id="sandbox-account" size="sm" className={CONTROL}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={NONE}>gh's active account</SelectItem>
                  {githubUser && !accounts.includes(githubUser) && (
                    <SelectItem value={githubUser}>{githubUser} (not logged in)</SelectItem>
                  )}
                  {accounts.map((a) => <SelectItem key={a} value={a}>{a}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className={FIELD}>
              <Label htmlFor="sandbox-email" className={FIELD_LABEL}>Git author email</Label>
              <Input id="sandbox-email" className={CONTROL} type="email" value={email} placeholder="from the global git config" disabled={busy}
                onChange={(e) => setEmail(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                onBlur={() => email.trim() !== (project.gitEmail ?? '') && act(() => api.setAccount(project.id, project.githubUser ?? null, email.trim() || null))} />
            </div>
            <p className="muted">
              The account that <code>gh</code> and <code>git push</code> use in the sandbox, and that Steffe lists and
              opens pull requests with. The email is the sandbox's commit author. A sandbox takes both when it starts:
              restart one that has sessions running. Sessions on this machine keep your own gh and git setup.
            </p>
            <div className={FIELD}>
              <Label htmlFor="sandbox-cpus" className={FIELD_LABEL}>CPUs</Label>
              <Input id="sandbox-cpus" className={CONTROL} type="number" min={1} step={1} value={cpus} placeholder="isolagent's default (4)" disabled={busy}
                onChange={(e) => setCpus(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                onBlur={saveResources} />
            </div>
            <div className={FIELD}>
              <Label htmlFor="sandbox-mem" className={FIELD_LABEL}>Memory (GB)</Label>
              <Input id="sandbox-mem" className={CONTROL} type="number" min={0.5} step={0.5} value={memGb} placeholder="isolagent's default (4)" disabled={busy}
                onChange={(e) => setMemGb(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
                onBlur={saveResources} />
            </div>
            <p className="muted">
              The most vCPUs and memory the sandbox may use. Like the account, a sandbox takes them when it starts:
              restart one that has sessions running.
            </p>
            {sandbox?.message &&
              (sandbox.state === 'error' ? (
                <Alert variant="destructive" className="my-2">
                  <AlertDescription className="font-mono text-xs whitespace-pre-wrap">{sandbox.message}</AlertDescription>
                </Alert>
              ) : (
                <p>{sandbox.message}</p>
              ))}
            {sandbox?.warning && <p className="muted">{sandbox.warning}</p>}
            {sandbox?.approval && (
              <div>
                <h3>Approve {sandbox.approval.file}</h3>
                <p className="muted">
                  It changed since you last approved it. It can let the sandbox reach more hosts and ports, share
                  folders, run setup commands and pick the flavor, and agents can edit it.
                </p>
                <pre className="mono mb-2 max-h-[360px] overflow-auto rounded-md border border-border p-2.5 whitespace-pre-wrap">
                  {sandbox.approval.diff}
                </pre>
                <Button size="sm" disabled={busy}
                  onClick={() => act(() => api.approveSandbox(project.id, sandbox.approval!.hash))}>
                  Approve and start
                </Button>
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
