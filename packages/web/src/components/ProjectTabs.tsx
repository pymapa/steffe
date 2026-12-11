import { useState } from 'react';
import { Plus, X } from 'lucide-react';
import type { PermissionRequest, Project, SessionSummary, Task } from '@steffe/shared';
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

interface Props {
  connected: boolean;
  projects: Project[];
  tasks: Task[];
  sessions: SessionSummary[];
  permissions: PermissionRequest[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onOpenProject: () => void;
  onRemoveProject: (id: string) => void;
}

/** Top bar: one tab per opened project. */
export function ProjectTabs(p: Props) {
  const [removing, setRemoving] = useState<Project | null>(null);
  const needsYou = (projectId: string) => {
    const sessionIds = new Set(p.sessions.filter((s) => s.projectId === projectId).map((s) => s.id));
    return (
      p.tasks.some((t) => t.projectId === projectId && t.question) ||
      p.permissions.some((x) => sessionIds.has(x.sessionId))
    );
  };
  const running = (projectId: string) =>
    p.tasks.some((t) => t.projectId === projectId && (t.phase === 'executing' || t.phase === 'finishing'));

  return (
    <header className="topbar">
      <div className="brand">
        <h1>Steffe</h1>
        <span className={`dot ${p.connected ? 'ok' : 'bad'}`} title={p.connected ? 'connected' : 'disconnected'} />
      </div>
      <nav className="project-tabs">
        {p.projects.map((project) => (
          <div
            key={project.id}
            className={`project-tab group ${project.id === p.activeId ? 'active' : ''}`}
            onClick={() => p.onSelect(project.id)}
            title={project.path}
          >
            {running(project.id) && <span className="status status-running" />}
            <span className="project-tab-name">{project.name}</span>
            {needsYou(project.id) && (
              <Badge className="rounded-full bg-[var(--warn)] px-1.5 py-0 text-[11px] font-bold text-black">?</Badge>
            )}
            <Button
              variant="ghost"
              size="icon-xs"
              className="size-5 text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-transparent hover:text-destructive focus-visible:opacity-100"
              title="Remove project from Steffe (does not delete files)"
              aria-label={`Remove ${project.name}`}
              onClick={(e) => {
                e.stopPropagation();
                setRemoving(project);
              }}
            ><X /></Button>
          </div>
        ))}
        <Button
          variant="outline"
          size="icon-xs"
          className="ml-1 self-center border-dashed bg-transparent text-muted-foreground hover:text-primary"
          onClick={p.onOpenProject}
          title="Open project"
          aria-label="Open project"
        ><Plus /></Button>
      </nav>
      <AlertDialog open={removing !== null} onOpenChange={(o) => { if (!o) setRemoving(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.name} from Steffe?</AlertDialogTitle>
            <AlertDialogDescription>
              The project's tab goes away. Its files stay where they are, at {removing?.path}.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => { if (removing) p.onRemoveProject(removing.id); }}
            >Remove</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </header>
  );
}
