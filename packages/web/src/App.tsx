import { useEffect, useState } from 'react';
import { useSteffe } from './lib/useSteffe';
import { usePullRequests } from './lib/usePullRequests';
import { useCatalog } from './lib/useCatalog';
import { useTodos } from './lib/useTodos';
import { useHead } from './lib/useHead';
import { SkillsContext, useSkills } from './lib/useSkills';
import { TodoView } from './components/TodoView';
import { CatalogModal, type CatalogSelection } from './components/CatalogModal';
import { api } from './lib/api';
import { Sidebar, type Selection } from './components/Sidebar';
import { ProjectTabs } from './components/ProjectTabs';
import { NewChat } from './components/NewChat';
import { NewSession } from './components/NewSession';
import { SessionView } from './components/SessionView';
import { TaskView } from './components/TaskView';
import { SetupView, setupSession } from './components/SetupView';
import { SandboxView } from './components/SandboxView';
import { RunView } from './components/RunView';
import { PullRequests } from './components/PullRequests';
import { PullRequestView } from './components/PullRequestView';
import { PrColumn } from './components/PrColumn';
import { DirectoryPicker } from './components/DirectoryPicker';
import { useResizable } from './lib/useResizable';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';

const ACTIVE_KEY = 'steffe.activeProject';

function readActive(): string | null {
  try {
    return localStorage.getItem(ACTIVE_KEY);
  } catch {
    return null;
  }
}

export function App() {
  const { state, ensureTranscript, ensureRunLog } = useSteffe();
  const [projectId, setProjectId] = useState<string | null>(readActive);
  /** What's open in the middle column, remembered per project tab. */
  const [selections, setSelections] = useState<Record<string, Selection>>({});
  const [opening, setOpening] = useState(false);
  /** The agents & skills window: open or not, and what it shows, per project. */
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogSels, setCatalogSels] = useState<Record<string, CatalogSelection>>({});
  const [browseRoot, setBrowseRoot] = useState('');
  const sidebarW = useResizable({ key: 'sidebar', initial: 260, min: 180, max: 520, unit: 'px', dir: 1 });
  const prColW = useResizable({ key: 'prColumn', initial: 300, min: 200, max: 600, unit: 'px', dir: -1 });

  const project = state.projects.find((p) => p.id === projectId) ?? null;
  const prs = usePullRequests(project?.id ?? null);
  const { catalog, reload: reloadCatalog } = useCatalog(project?.id ?? null);
  const { todos, reload: reloadTodos } = useTodos(project?.id ?? null);
  const skills = useSkills(project);
  const head = useHead(project?.id ?? null);
  const selection: Selection = (project && selections[project.id]) || { kind: 'new-task' };
  const session = selection.kind === 'session' ? state.sessions.find((s) => s.id === selection.id) ?? null : null;
  const task = selection.kind === 'task' ? state.tasks.find((t) => t.id === selection.id) ?? null : null;
  const listing = project ? prs.listings[project.id] : undefined;
  const sandbox = (project?.isolagentFlavor && state.sandboxes.find((s) => s.projectId === project.id)) || null;

  useEffect(() => {
    api.defaults().then((d) => setBrowseRoot(d.browseRoot)).catch(() => {});
  }, []);

  useEffect(() => {
    try {
      if (projectId) localStorage.setItem(ACTIVE_KEY, projectId);
    } catch {
      // storage unavailable; the active tab just isn't remembered
    }
  }, [projectId]);

  useEffect(() => {
    if (session) void ensureTranscript(session.id);
  }, [session?.id, ensureTranscript]);

  // Keep a valid tab selected, and fall back when the open session/task disappears.
  useEffect(() => {
    if (!state.projects.length) return;
    if (!projectId || !state.projects.some((p) => p.id === projectId)) setProjectId(state.projects[0].id);
  }, [state.projects, projectId]);
  useEffect(() => {
    if (!project) return;
    if (selection.kind === 'session' && !state.sessions.some((s) => s.id === selection.id)) select({ kind: 'new-session' });
    if (selection.kind === 'task' && !state.tasks.some((t) => t.id === selection.id)) select({ kind: 'new-task' });
  }, [state.sessions, state.tasks, selection, project]);

  function select(sel: Selection, pid = projectId) {
    if (!pid) return;
    setProjectId(pid);
    setSelections((s) => ({ ...s, [pid]: sel }));
  }

  function openCatalog(sel?: CatalogSelection) {
    if (!projectId) return;
    if (sel) setCatalogSels((s) => ({ ...s, [projectId]: sel }));
    setCatalogOpen(true);
  }

  const openProject = async (path: string) => {
    const { project: p, created } = await api.openProject({ path });
    setOpening(false);
    // A new project starts with where its sessions run; the setup agent's proposal follows.
    select(created ? { kind: 'sandbox' } : { kind: 'new-task' }, p.id);
  };

  const recentPaths = [...new Set(state.projects.map((p) => p.path))];

  let main: React.ReactNode = null;
  if (!project) {
    main = (
      <div className="empty">
        <p>Open a project to get started.</p>
        <Button size="sm" onClick={() => setOpening(true)}>Open project…</Button>
      </div>
    );
  } else if (task) {
    main = (
      <TaskView
        key={task.id}
        task={task}
        sessions={state.sessions}
        transcripts={state.transcripts}
        permissions={state.permissions}
        ensureTranscript={(id) => void ensureTranscript(id)}
      />
    );
  } else if (session) {
    main = (
      <SessionView
        session={session}
        transcript={state.transcripts[session.id] ?? []}
        permissions={state.permissions.filter((p) => p.sessionId === session.id)}
      />
    );
  } else if (selection.kind === 'new-session') {
    main = <NewSession key={project.id} project={project} onCreated={(s) => select({ kind: 'session', id: s.id })} />;
  } else if (selection.kind === 'setup') {
    main = (
      <SetupView
        key={project.id}
        project={project}
        catalog={catalog}
        session={setupSession(project.id, state.sessions)}
        transcripts={state.transcripts}
        permissions={state.permissions}
        ensureTranscript={(id) => void ensureTranscript(id)}
        onOpenEntry={(entryKind, name) => openCatalog({ kind: 'entry', entryKind, source: 'project', name })}
      />
    );
  } else if (selection.kind === 'sandbox') {
    main = <SandboxView key={project.id} project={project} sandbox={sandbox} onFirstChoice={() => select({ kind: 'setup' })} />;
  } else if (selection.kind === 'run') {
    main = <RunView key={project.id} project={project} runs={state.runs} runLogs={state.runLogs} ensureRunLog={ensureRunLog} />;
  } else if (selection.kind === 'todos') {
    main = (
      <TodoView key={project.id} project={project} todos={todos} reload={reloadTodos} onTaskStarted={(t) => select({ kind: 'task', id: t.id })} />
    );
  } else if (selection.kind === 'pr') {
    main = (
      <PullRequestView
        key={selection.number}
        project={project}
        number={selection.number}
        summary={listing?.prs.find((p) => p.number === selection.number)}
        onOpenTask={(id) => select({ kind: 'task', id })}
      />
    );
  } else if (selection.kind === 'prs') {
    main = (
      <PullRequests
        project={project}
        listing={listing}
        loading={prs.loading}
        onRefresh={() => void prs.refresh()}
        onOpenPr={(number) => select({ kind: 'pr', number })}
      />
    );
  } else {
    // A session is one task: an orchestrator chat whose first message is the request.
    main = <NewChat key={project.id} project={project} onCreated={(t) => select({ kind: 'task', id: t.id })} />;
  }

  return (
    <div className="app">
      <ProjectTabs
        connected={state.connected}
        projects={state.projects}
        tasks={state.tasks}
        sessions={state.sessions}
        permissions={state.permissions}
        activeId={project?.id ?? null}
        onSelect={(id) => setProjectId(id)}
        onOpenProject={() => setOpening(true)}
        onRemoveProject={(id) => {
          api.removeProject(id).catch((e) => alert(String(e)));
        }}
      />
      <div
        className={`workspace ${project ? '' : 'no-project'}`}
        style={{ '--sidebar-w': sidebarW.css, '--prcol-w': prColW.css } as React.CSSProperties}
      >
        {project && (
          <Sidebar
            project={project}
            sessions={state.sessions}
            tasks={state.tasks}
            permissions={state.permissions}
            catalog={catalog}
            todos={todos}
            sandbox={sandbox}
            runs={state.runs}
            head={head}
            selection={selection}
            onSelect={(sel) => select(sel)}
            onOpenCatalog={() => openCatalog()}
          />
        )}
        <main className="main"><SkillsContext.Provider value={skills}>{main}</SkillsContext.Provider></main>
        {project && (
          <PrColumn
            listing={listing}
            loading={prs.loading}
            onRefresh={() => void prs.refresh()}
            selectedNumber={selection.kind === 'pr' ? selection.number : null}
            onOpenPr={(number) => select({ kind: 'pr', number })}
            onOpenTable={() => select({ kind: 'prs' })}
          />
        )}
        {project && <div className="resize-handle at-sidebar" {...sidebarW.handleProps} />}
        {project && <div className="resize-handle at-prcol" {...prColW.handleProps} />}
      </div>
      {project && (
        <CatalogModal
          key={project.id}
          project={project}
          catalog={catalog}
          open={catalogOpen}
          onOpenChange={setCatalogOpen}
          selection={catalogSels[project.id] ?? { kind: 'none' }}
          onSelect={(sel) => setCatalogSels((s) => ({ ...s, [project.id]: sel }))}
          reload={reloadCatalog}
        />
      )}
      <Dialog open={opening} onOpenChange={setOpening}>
        <DialogContent className="top-[10vh] w-[min(640px,92vw)] max-w-none translate-y-0 gap-2.5 bg-card p-[18px] sm:max-w-none">
          <DialogHeader>
            <DialogTitle>Open project</DialogTitle>
            <DialogDescription>Pick a repository or folder. Tasks and sessions run in it.</DialogDescription>
          </DialogHeader>
          {opening && (
            <DirectoryPicker
              initialPath={project?.path ?? browseRoot}
              recent={recentPaths}
              onSelect={(p) => { void openProject(p); }}
              onCancel={() => setOpening(false)}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
