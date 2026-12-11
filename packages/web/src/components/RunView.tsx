import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { ArrowDown, Pencil, Plus, RefreshCw, X } from 'lucide-react';
import type { DbConnection, Project, RunContainerListing, RunLine, RunOverview, RunScript, RunService, RunStatus } from '@steffe/shared';
import { api } from '../lib/api';
import { runLogKey } from '../lib/useSteffe';
import { useFollowTail } from '../lib/useFollowTail';
import { cn } from '@/lib/utils';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';

interface Props {
  project: Project;
  runs: RunStatus[];
  runLogs: Record<string, RunLine[]>;
  ensureRunLog: (projectId: string, serviceId: string, reload?: boolean) => void;
}

type LogSel = { kind: 'all' } | { kind: 'service'; id: string } | { kind: 'container'; id: string };

const CHECKOUT_KEY = 'steffe.runCheckout';
const live = (r: RunStatus | undefined) => !!r && (r.state === 'starting' || r.state === 'running' || r.state === 'stopping');

function readCheckout(projectId: string): string | null {
  try {
    return (JSON.parse(localStorage.getItem(CHECKOUT_KEY) ?? '{}') as Record<string, string>)[projectId] ?? null;
  } catch {
    return null;
  }
}

function writeCheckout(projectId: string, path: string) {
  try {
    const all = JSON.parse(localStorage.getItem(CHECKOUT_KEY) ?? '{}') as Record<string, string>;
    localStorage.setItem(CHECKOUT_KEY, JSON.stringify({ ...all, [projectId]: path }));
  } catch {
    // not remembered
  }
}

const TAB_ORDER_KEY = 'steffe.runTabOrder';

function readTabOrder(projectId: string): string[] {
  try {
    const all = JSON.parse(localStorage.getItem(TAB_ORDER_KEY) ?? '{}') as Record<string, string[]>;
    return Array.isArray(all[projectId]) ? all[projectId] : [];
  } catch {
    return [];
  }
}

function writeTabOrder(projectId: string, order: string[]) {
  try {
    const all = JSON.parse(localStorage.getItem(TAB_ORDER_KEY) ?? '{}') as Record<string, string[]>;
    // Container ids change when a container is recreated: keep the list from growing without end.
    localStorage.setItem(TAB_ORDER_KEY, JSON.stringify({ ...all, [projectId]: order.slice(0, 200) }));
  } catch {
    // not remembered
  }
}

/** A tab over the log, in the look of the app's other tab bars (a raised tab joined to the log below). */
const TAB_CLASS =
  'flex-none rounded-b-none border-b-0 px-3 py-1.5 text-[13px] font-normal text-muted-foreground data-[state=active]:border-border data-[state=active]:bg-background data-[state=active]:shadow-none dark:data-[state=active]:border-border dark:data-[state=active]:bg-background';

const STATE_CLASS: Record<RunStatus['state'], string> = {
  starting: 'status-starting',
  running: 'status-idle',
  stopping: 'status-starting',
  exited: '',
  failed: 'status-error',
};

/**
 * The project's Run page: its servers (started by Steffe, in the main checkout or a task's
 * worktree) with their output, its docker containers with their logs, and the databases its
 * .env files point at.
 */
export function RunView({ project, runs, runLogs, ensureRunLog }: Props) {
  const services = project.runServices ?? [];
  const [checkout, setCheckout] = useState(() => readCheckout(project.id) ?? project.path);
  const [overview, setOverview] = useState<RunOverview | null>(null);
  const [containers, setContainers] = useState<RunContainerListing | null>(null);
  const [dbs, setDbs] = useState<DbConnection[] | null>(null);
  const [sel, setSel] = useState<LogSel>({ kind: 'all' });
  /** Ended servers whose tab was closed: the start time of the run it showed (a new run reopens it). */
  const [closedRuns, setClosedRuns] = useState<Record<string, string>>({});
  const [containerTabs, setContainerTabs] = useState<string[]>([]);
  /** Tab keys (s:<service>, c:<container>) in the order the user dragged them into. */
  const [tabOrder, setTabOrder] = useState<string[]>(() => readTabOrder(project.id));
  const [drag, setDrag] = useState<{ key: string; over: string | null; side: 'before' | 'after' } | null>(null);
  const [editing, setEditing] = useState<RunService | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [allScripts, setAllScripts] = useState(false);
  const [podmanBusy, setPodmanBusy] = useState(false);
  const [containerLog, setContainerLog] = useState<string | null>(null);
  const fieldId = useId();

  const runOf = (id: string) => runs.find((r) => r.projectId === project.id && r.serviceId === id);
  const checkouts = overview?.checkouts ?? [{ path: project.path, label: 'Main checkout' }];
  const checkoutLabel = (path: string) => checkouts.find((c) => c.path === path)?.label ?? path;

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    }
  };

  useEffect(() => {
    api.runOverview(project.id, checkout).then((o) => {
      setOverview(o);
      // The remembered worktree's task is gone: back to the main checkout.
      if (!o.checkouts.some((c) => c.path === checkout)) setCheckout(project.path);
    }, (e) => setError(String(e)));
    writeCheckout(project.id, checkout);
  }, [project.id, project.path, checkout]);

  const loadContainers = useCallback(() => {
    api.listContainers(project.id).then(setContainers, (e) => setContainers({ available: false, engine: null, reason: String(e), containers: [], podmanStopped: false }));
  }, [project.id]);
  const loadDbs = useCallback(() => {
    api.listDatabases(project.id, checkout).then(setDbs, (e) => setError(String(e)));
  }, [project.id, checkout]);

  useEffect(() => {
    loadContainers();
    const t = setInterval(loadContainers, 5000);
    return () => clearInterval(t);
  }, [loadContainers]);

  useEffect(() => {
    setDbs(null);
    loadDbs();
    const t = setInterval(loadDbs, 15000);
    return () => clearInterval(t);
  }, [loadDbs]);

  // Every service's output is loaded: the "All servers" log interleaves them.
  useEffect(() => {
    for (const s of services) ensureRunLog(project.id, s.id);
  }, [project.id, services, ensureRunLog]);

  // A container's log is fetched again every couple of seconds while it is shown.
  useEffect(() => {
    if (sel.kind !== 'container') return;
    setContainerLog(null);
    let stop = false;
    const load = () =>
      api.containerLogs(project.id, sel.id).then(
        (r) => !stop && setContainerLog(r.text),
        (e) => !stop && setContainerLog(`Could not read the logs: ${String(e)}`),
      );
    void load();
    const t = setInterval(load, 2000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [project.id, sel]);

  const save = (next: RunService[]) => act(() => api.setRunServices(project.id, next));
  const saveEdit = async () => {
    if (!editing) return;
    const exists = services.some((s) => s.id === editing.id);
    await save(exists ? services.map((s) => (s.id === editing.id ? editing : s)) : [...services, editing]);
    setEditing(null);
  };
  const newService = (): RunService => ({ id: crypto.randomUUID(), name: '', command: '' });

  const start = (s: RunService) =>
    act(async () => {
      await api.startService(project.id, s.id, checkout);
      setSel({ kind: 'service', id: s.id });
    });
  const stop = (s: RunService) => act(() => api.stopService(project.id, s.id));
  const startAll = () => act(async () => {
    for (const s of services) if (!live(runOf(s.id))) await api.startService(project.id, s.id, checkout);
  });
  const stopAll = () => act(async () => {
    for (const s of services) if (live(runOf(s.id))) await api.stopService(project.id, s.id);
  });

  const anyLive = services.some((s) => live(runOf(s.id)));
  const allLive = services.length > 0 && services.every((s) => live(runOf(s.id)));
  const startPodman = async () => {
    setPodmanBusy(true);
    await act(() => api.startPodman(project.id));
    setPodmanBusy(false);
    loadContainers();
  };
  const usesPodman = [...services.map((s) => s.command), ...(overview?.scripts ?? []).map((g) => g.command)].some((c) => /(^|[\s;&|(])podman/i.test(c));
  const scripts = overview?.scripts ?? [];
  const shownScripts = allScripts ? scripts : scripts.filter((g) => g.server);
  const scriptGroups = useMemo(() => {
    const groups = new Map<string, RunScript[]>();
    for (const g of shownScripts) groups.set(g.group, [...(groups.get(g.group) ?? []), g]);
    return [...groups];
  }, [shownScripts]);
  const serviceOf = (g: RunScript) => services.find((s) => s.command === g.command && (s.cwd ?? '') === (g.cwd ?? ''));
  const startScript = (g: RunScript) =>
    act(async () => {
      const { service } = await api.startScript(project.id, g, checkout);
      setSel({ kind: 'service', id: service.id });
    });

  // --- the log on the right ---
  const lines = useMemo(() => {
    const name = (id: string) => services.find((s) => s.id === id)?.name ?? '?';
    if (sel.kind === 'service') {
      return (runLogs[runLogKey(project.id, sel.id)] ?? []).map((l) => ({ ...l, source: null as string | null }));
    }
    if (sel.kind === 'all') {
      const all = services.flatMap((s) => (runLogs[runLogKey(project.id, s.id)] ?? []).map((l) => ({ ...l, source: name(s.id) as string | null })));
      return all.sort((a, b) => a.at.localeCompare(b.at)).slice(-5000);
    }
    return [];
  }, [sel, runLogs, services, project.id]);

  const needle = filter.trim().toLowerCase();
  const shown = needle ? lines.filter((l) => l.text.toLowerCase().includes(needle) || l.source?.toLowerCase().includes(needle)) : lines;
  const containerLines = useMemo(() => {
    const all = (containerLog ?? '').split('\n');
    return needle ? all.filter((l) => l.toLowerCase().includes(needle)) : all;
  }, [containerLog, needle]);
  const tail = useFollowTail<HTMLDivElement>(JSON.stringify(sel));

  const selService = sel.kind === 'service' ? services.find((s) => s.id === sel.id) : undefined;
  const selContainer = sel.kind === 'container' ? containers?.containers.find((c) => c.id === sel.id) : undefined;

  // Tabs over the log: All servers, each started server (a running one always; an ended one until
  // its tab is closed, so why it ended stays readable), and the containers opened from the list.
  const serviceTabs = services.filter((s) => {
    const r = runOf(s.id);
    if (sel.kind === 'service' && sel.id === s.id) return true;
    return !!r && (live(r) || closedRuns[s.id] !== r.startedAt);
  });
  const containerTabList = containerTabs
    .map((id) => containers?.containers.find((c) => c.id === id) ?? { id, name: id.slice(0, 12), state: 'gone', composeService: null })
    .filter((c) => c.state !== 'gone' || (sel.kind === 'container' && sel.id === c.id));
  // Server and container tabs in the order the user dragged them into (new ones at the end).
  const tabs = [
    ...serviceTabs.map((s) => {
      const r = runOf(s.id);
      return {
        key: `s:${s.id}`,
        tab: { kind: 'service', id: s.id } as LogSel,
        label: s.name,
        title: s.command,
        dot: r ? STATE_CLASS[r.state] : '',
        closable: !live(r),
      };
    }),
    ...containerTabList.map((c) => ({
      key: `c:${c.id}`,
      tab: { kind: 'container', id: c.id } as LogSel,
      label: c.composeService ?? c.name,
      title: `container ${c.name}`,
      dot: c.state === 'running' ? 'status-idle' : '',
      closable: true,
    })),
  ];
  const rank = (key: string) => {
    const i = tabOrder.indexOf(key);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const orderedTabs = tabs
    .map((t, i) => ({ t, i }))
    .sort((a, b) => rank(a.t.key) - rank(b.t.key) || a.i - b.i)
    .map(({ t }) => t);
  const moveTab = (from: string, to: string, side: 'before' | 'after') => {
    if (from === to) return;
    const keys = orderedTabs.map((t) => t.key).filter((k) => k !== from);
    const at = keys.indexOf(to);
    if (at === -1) return;
    keys.splice(side === 'before' ? at : at + 1, 0, from);
    // Tabs not shown now stay remembered, after the shown ones (a closed server comes back after them).
    const next = [...keys, ...tabOrder.filter((k) => !keys.includes(k))];
    setTabOrder(next);
    writeTabOrder(project.id, next);
  };

  const openContainer = (id: string) => {
    setContainerTabs((t) => (t.includes(id) ? t : [...t, id]));
    setSel({ kind: 'container', id });
  };
  const closeTab = (tab: LogSel) => {
    if (tab.kind === 'service') {
      const r = runOf(tab.id);
      if (r) setClosedRuns((c) => ({ ...c, [tab.id]: r.startedAt }));
    }
    if (tab.kind === 'container') setContainerTabs((t) => t.filter((id) => id !== tab.id));
    if (sel.kind === tab.kind && 'id' in sel && 'id' in tab && sel.id === tab.id) setSel({ kind: 'all' });
  };
  const selKey = sel.kind === 'all' ? 'all' : `${sel.kind === 'service' ? 's' : 'c'}:${sel.id}`;

  const serviceRow = (s: RunService) => {
    const r = runOf(s.id);
    const elsewhere = r && live(r) && r.checkout !== checkout;
    return (
      <li key={s.id} className={`session-item run-item ${sel.kind === 'service' && sel.id === s.id ? 'selected' : ''}`}
        onClick={() => setSel({ kind: 'service', id: s.id })}>
        <div className="row">
          <span className={`status ${r ? STATE_CLASS[r.state] : ''}`} title={r?.state ?? 'not started'} />
          <span className="title">{s.name}</span>
          <span className="run-actions" onClick={(e) => e.stopPropagation()}>
            {live(r)
              ? <Button variant="outline" size="xs" disabled={r!.state === 'stopping'} onClick={() => void stop(s)}>Stop</Button>
              : <Button variant="outline" size="xs" onClick={() => void start(s)}>Start</Button>}
            {live(r) && (
              <Button variant="outline" size="icon-xs" title="Restart" aria-label="Restart" onClick={() => void act(async () => {
                await api.stopService(project.id, s.id);
              }).then(() => waitAndStart(s))}><RefreshCw /></Button>
            )}
            <Button variant="outline" size="icon-xs" title="Edit" aria-label="Edit" onClick={() => setEditing({ ...s })}><Pencil /></Button>
          </span>
        </div>
        <div className="meta">
          <span className="mono status-detail" title={s.command}>{s.cwd ? `${s.cwd}: ` : ''}{s.command}</span>
          <span>
            {r?.state === 'failed' ? `failed (${r.exitCode ?? '?'})` : r?.state === 'exited' ? `exited (${r.exitCode ?? '?'})` : r?.state ?? ''}
          </span>
        </div>
        {(s.ports?.length || elsewhere || r?.sandboxed) ? (
          <div className="meta">
            <span className="run-ports" onClick={(e) => e.stopPropagation()}>
              {s.ports?.map((p) => <a key={p} href={`http://localhost:${p}`} target="_blank" rel="noreferrer">:{p}</a>)}
            </span>
            <span>{elsewhere ? `in ${checkoutLabel(r!.checkout)}` : ''}{r?.sandboxed && live(r) ? ' · sandbox' : ''}</span>
          </div>
        ) : null}
      </li>
    );
  };

  // A restart starts again once the old process has gone.
  const waitAndStart = (s: RunService) => {
    let tries = 0;
    const tick = () => {
      api.startService(project.id, s.id, checkout).catch((e: unknown) => {
        if (++tries < 40 && String(e).includes('already running')) setTimeout(tick, 250);
        else setError(String(e));
      });
    };
    setTimeout(tick, 250);
  };

  const editor = editing && (
    <div className="run-editor" onKeyDown={(e) => e.key === 'Escape' && setEditing(null)}>
      <div className="grid gap-1.5">
        <Label htmlFor={`${fieldId}-name`} className="text-xs font-normal text-muted-foreground">Name</Label>
        <Input id={`${fieldId}-name`} className="h-8" autoFocus value={editing.name} placeholder="Frontend"
          onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${fieldId}-command`} className="text-xs font-normal text-muted-foreground">Command</Label>
        <Input id={`${fieldId}-command`} className="h-8 font-mono" value={editing.command} placeholder="npm run dev"
          onChange={(e) => setEditing({ ...editing, command: e.target.value })}
          onKeyDown={(e) => e.key === 'Enter' && void saveEdit()} />
      </div>
      <div className="flex items-end gap-2">
        <div className="grid flex-1 gap-1.5">
          <Label htmlFor={`${fieldId}-cwd`} className="text-xs font-normal text-muted-foreground">Folder</Label>
          <Input id={`${fieldId}-cwd`} className="h-8 font-mono" value={editing.cwd ?? ''} placeholder="checkout root"
            onChange={(e) => setEditing({ ...editing, cwd: e.target.value })} />
        </div>
        <div className="grid flex-1 gap-1.5">
          <Label htmlFor={`${fieldId}-ports`} className="text-xs font-normal text-muted-foreground">Ports</Label>
          <Input id={`${fieldId}-ports`} className="h-8 font-mono" value={(editing.ports ?? []).join(', ')} placeholder="3000, 4000"
            onChange={(e) => setEditing({ ...editing, ports: e.target.value.split(/[\s,]+/).filter(Boolean).map(Number).filter((n) => n > 0) })} />
        </div>
      </div>
      <div className="flex items-center gap-2">
        {services.some((s) => s.id === editing.id) && (
          <Button variant="outline" size="sm" className="text-destructive" onClick={() => void save(services.filter((s) => s.id !== editing.id)).then(() => {
            setEditing(null);
            if (sel.kind === 'service' && sel.id === editing.id) setSel({ kind: 'all' });
          })}>Remove</Button>
        )}
        <span className="flex-1" />
        <Button variant="outline" size="sm" onClick={() => setEditing(null)}>Cancel</Button>
        <Button size="sm" disabled={!editing.name.trim() || !editing.command.trim()} onClick={() => void saveEdit()}>Save</Button>
      </div>
    </div>
  );

  return (
    <div className="task-view run-view">
      <header className="session-header">
        <div>
          <h2>Run</h2>
          <div className="meta">{project.name}’s servers, containers and databases.</div>
        </div>
        <div className="actions">
          <Select value={checkout} onValueChange={setCheckout}>
            <SelectTrigger size="sm" className="min-w-[180px] max-w-[280px]" title="Where Start runs the servers">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {checkouts.map((c) => <SelectItem key={c.path} value={c.path}>{c.label}</SelectItem>)}
            </SelectContent>
          </Select>
          {services.length > 0 && !allLive && <Button size="sm" onClick={() => void startAll()}>Start all</Button>}
          {anyLive && <Button variant="outline" size="sm" onClick={() => void stopAll()}>Stop all</Button>}
        </div>
      </header>
      {error && (
        <Alert variant="destructive" className="mx-5 my-2 w-auto cursor-pointer px-2.5 py-2" onClick={() => setError(null)}>
          <AlertDescription className="font-mono text-xs whitespace-pre-wrap">{error}</AlertDescription>
        </Alert>
      )}
      <div className="task-body run-body">
        <section className="task-left run-left">
          <div className="column-head">
            <h1>Servers <span className="muted">{services.length || ''}</span></h1>
            <Button variant="outline" size="xs" onClick={() => setEditing(newService())}><Plus />Add</Button>
          </div>
          {editing && !services.some((s) => s.id === editing.id) && editor}
          <ul className="session-list">
            {services.map((s) => (editing?.id === s.id ? <li key={s.id}>{editor}</li> : serviceRow(s)))}
            {services.length === 0 && !editing && (
              <li className="muted pr-note">No servers yet. Start a script below, or add a command.</li>
            )}
          </ul>

          <div className="column-head">
            <h1 title={`package.json scripts of ${checkoutLabel(checkout)} and its packages`}>
              Scripts <span className="muted">{shownScripts.length || ''}</span>
            </h1>
            {scripts.some((g) => !g.server) && (
              <Button variant="outline" size="xs" onClick={() => setAllScripts(!allScripts)}>
                {allScripts ? 'Servers only' : `All ${scripts.length}`}
              </Button>
            )}
          </div>
          <ul className="session-list run-scripts">
            {!overview && <li className="muted pr-note">Loading…</li>}
            {overview && shownScripts.length === 0 && <li className="muted pr-note">No scripts in this checkout.</li>}
            {scriptGroups.map(([group, list]) => (
              <li key={group} className="run-script-group">
                {scriptGroups.length > 1 && <div className="run-script-group-name mono">{group}</div>}
                {list.map((g) => {
                  const svc = serviceOf(g);
                  const r = svc && runOf(svc.id);
                  return (
                    <div key={`${g.cwd ?? ''}:${g.command}`}>
                    <div className="run-script" title={`${g.command}\n${g.detail}`}
                      onClick={() => svc && setSel({ kind: 'service', id: svc.id })}>
                      <span className={`status ${r ? STATE_CLASS[r.state] : ''}`} />
                      <span className="run-script-name mono">{g.name}</span>
                      <span className="run-script-detail mono muted">{g.detail}</span>
                      {live(r)
                        ? <Button variant="outline" size="xs" disabled={r!.state === 'stopping'} onClick={(e) => { e.stopPropagation(); void stop(svc!); }}>Stop</Button>
                        : <Button variant="outline" size="xs" onClick={(e) => { e.stopPropagation(); void startScript(g); }}>Start</Button>}
                    </div>
                    </div>
                  );
                })}
              </li>
            ))}
          </ul>

          <div className="column-head">
            <h1>Containers <span className="muted">{containers?.containers.length || ''}{containers?.engine ? ` · ${containers.engine}` : ''}</span></h1>
            <Button variant="outline" size="icon-xs" onClick={loadContainers} title="Refresh" aria-label="Refresh"><RefreshCw /></Button>
          </div>
          <ul className="session-list">
            {!containers && <li className="muted pr-note">Loading…</li>}
            {containers && !containers.available && (
              <li className="muted pr-note">
                {containers.reason}
                {containers.podmanStopped && (
                  <div className="run-podman">
                    <Button variant="outline" size="xs" disabled={podmanBusy} onClick={() => void startPodman()}>
                      {podmanBusy ? 'Starting Podman…' : 'Start Podman'}
                    </Button>
                  </div>
                )}
              </li>
            )}
            {containers?.available && containers.containers.length === 0 && (
              <li className="muted pr-note">No containers of this project (compose projects in its checkouts).</li>
            )}
            {containers?.containers.map((c) => {
              const up = c.state === 'running';
              return (
                <li key={c.id} className={`session-item run-item ${sel.kind === 'container' && sel.id === c.id ? 'selected' : ''}`}
                  onClick={() => openContainer(c.id)}>
                  <div className="row">
                    <span className={`status ${up ? 'status-idle' : c.state === 'restarting' ? 'status-starting' : c.state === 'dead' ? 'status-error' : ''}`} title={c.state} />
                    <span className="title" title={c.name}>{c.composeService ?? c.name}</span>
                    <span className="run-actions" onClick={(e) => e.stopPropagation()}>
                      {up
                        ? <Button variant="outline" size="xs" onClick={() => void act(() => api.containerAction(project.id, c.id, 'stop')).then(loadContainers)}>Stop</Button>
                        : <Button variant="outline" size="xs" onClick={() => void act(() => api.containerAction(project.id, c.id, 'start')).then(loadContainers)}>Start</Button>}
                      {up && (
                        <Button variant="outline" size="icon-xs" title="Restart" aria-label="Restart"
                          onClick={() => void act(() => api.containerAction(project.id, c.id, 'restart')).then(loadContainers)}><RefreshCw /></Button>
                      )}
                    </span>
                  </div>
                  <div className="meta"><span className="mono status-detail" title={c.image}>{c.image}</span><span>{c.status}</span></div>
                  {c.ports && <div className="meta"><span className="mono status-detail" title={c.ports}>{c.ports}</span></div>}
                </li>
              );
            })}
          </ul>

          <div className="column-head">
            <h1 title="Databases the checkout's .env files point at, checked by opening a connection from this machine">
              Databases <span className="muted">{dbs?.length || ''}</span>
            </h1>
            <Button variant="outline" size="icon-xs" onClick={loadDbs} title="Check again" aria-label="Check again"><RefreshCw /></Button>
          </div>
          {(containers?.engine === 'podman' || containers?.podmanStopped || project.runStartPodman || usesPodman) && (
            <div className="flex items-center gap-1.5 px-1 pt-0.5 pb-1.5" title="Before starting a server whose command runs podman, start podman's VM if it is down">
              <Checkbox id={`${fieldId}-podman`} checked={!!project.runStartPodman}
                onCheckedChange={(v) => void act(() => api.setRunStartPodman(project.id, v === true))} />
              <Label htmlFor={`${fieldId}-podman`} className="cursor-pointer text-xs font-normal text-muted-foreground">
                Start Podman when a server needs it
              </Label>
            </div>
          )}

          <ul className="session-list">
            {!dbs && <li className="muted pr-note">Checking…</li>}
            {dbs?.length === 0 && <li className="muted pr-note">No database connections in the checkout's .env files.</li>}
            {dbs?.map((d) => (
              <li key={`${d.file}:${d.source}:${d.host}:${d.port}`} className="session-item run-item static" title={`${d.file}: ${d.source}`}>
                <div className="row">
                  <span className={`status ${d.reachable ? 'status-idle' : 'status-error'}`} />
                  <span className="title">{d.kind}</span>
                  <span className="muted">{d.reachable ? `${d.latencyMs} ms` : d.error}</span>
                </div>
                <div className="meta"><span className="mono status-detail" title={d.display}>{d.display}</span></div>
                <div className="meta"><span className="status-detail">{d.file} · {d.source}</span></div>
              </li>
            ))}
          </ul>
        </section>

        <section className="task-right run-right">
          <Tabs value={selKey} onValueChange={(v) => setSel(v === 'all' ? { kind: 'all' } : orderedTabs.find((t) => t.key === v)?.tab ?? { kind: 'all' })}
            className="shrink-0 gap-0 overflow-x-auto border-b border-border bg-card px-2.5 pt-1.5">
            <TabsList className="h-auto gap-0.5 rounded-none bg-transparent p-0">
              <TabsTrigger value="all" className={TAB_CLASS}>All servers</TabsTrigger>
              {orderedTabs.map((t) => (
                <TabsTrigger
                  key={t.key}
                  value={t.key}
                  draggable
                  className={cn(
                    TAB_CLASS,
                    'cursor-grab',
                    drag?.key === t.key && 'opacity-45',
                    drag?.over === t.key && (drag.side === 'before' ? 'shadow-[inset_2px_0_0_var(--accent)]' : 'shadow-[inset_-2px_0_0_var(--accent)]'),
                  )}
                  title={t.title}
                  onDragStart={(e) => {
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', t.key);
                    setDrag({ key: t.key, over: null, side: 'before' });
                  }}
                  onDragOver={(e) => {
                    if (!drag || drag.key === t.key) return;
                    e.preventDefault();
                    const box = e.currentTarget.getBoundingClientRect();
                    const side = e.clientX < box.left + box.width / 2 ? 'before' : 'after';
                    if (drag.over !== t.key || drag.side !== side) setDrag({ ...drag, over: t.key, side });
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (drag) moveTab(drag.key, t.key, drag.side);
                    setDrag(null);
                  }}
                  onDragEnd={() => setDrag(null)}
                >
                  <span className={`status size-[7px] ${t.dot}`} />
                  {t.label}
                  {t.closable && (
                    <span role="button" aria-label="Close" title="Close"
                      className="ml-0.5 rounded-sm p-0.5 text-muted-foreground hover:bg-secondary hover:text-foreground"
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => { e.stopPropagation(); closeTab(t.tab); }}>
                      <X className="size-3" />
                    </span>
                  )}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
          <div className="run-log-head">
            {sel.kind === 'all' && (
              <span className="muted">
                {services.filter((s) => live(runOf(s.id))).length} of {services.length} running, output interleaved
              </span>
            )}
            {selService && !runOf(selService.id) && <span className="muted">Not started</span>}
            {selService && runOf(selService.id) && (
              <span className="muted">
                {runOf(selService.id)!.state} · {checkoutLabel(runOf(selService.id)!.checkout)}
                {runOf(selService.id)!.pid ? ` · pid ${runOf(selService.id)!.pid}` : ''}
              </span>
            )}
            {selContainer && <span className="muted">{selContainer.status} · last 1000 lines</span>}
            <span style={{ flex: 1 }} />
            <Input className="h-7 w-[180px] text-xs" placeholder="Filter" value={filter} onChange={(e) => setFilter(e.target.value)} />
            {selService && (
              <Button variant="outline" size="xs" onClick={() => void act(async () => {
                await api.clearServiceLog(project.id, selService.id);
                ensureRunLog(project.id, selService.id, true);
              })}>Clear</Button>
            )}
          </div>
          <div className="run-log mono" ref={tail.ref}>
            {sel.kind === 'container' ? (
              containerLog === null ? <div className="muted">Loading…</div> : containerLines.map((l, i) => <div key={i} className="run-line">{l}</div>)
            ) : shown.length === 0 ? (
              <div className="muted">{services.length ? 'No output yet. Start a server.' : 'Add a server on the left.'}</div>
            ) : (
              shown.map((l, i) => (
                <div key={i} className={`run-line ${l.stream}`}>
                  <span className="run-time">{l.at.slice(11, 19)}</span>
                  {l.source && <span className="run-source">{l.source}</span>}
                  <span>{l.text}</span>
                </div>
              ))
            )}
          </div>
          {!tail.following && (
            <Button variant="outline" size="xs" className="absolute right-5 bottom-4" onClick={tail.jump}><ArrowDown />Latest</Button>
          )}
        </section>
      </div>
    </div>
  );
}
