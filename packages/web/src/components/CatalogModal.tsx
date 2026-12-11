import { useEffect, useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import type { CatalogEntry, Project, ProjectCatalog } from '@steffe/shared';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { CatalogView } from './CatalogView';
import { NewCatalogForm } from './NewCatalogForm';

/** What the agents & skills window shows on its right. */
export type CatalogSelection =
  | { kind: 'none' }
  | { kind: 'entry'; entryKind: CatalogEntry['kind']; source: CatalogEntry['source']; name: string; edit?: boolean }
  | { kind: 'new'; entryKind: CatalogEntry['kind'] };

interface Props {
  project: Project;
  catalog: ProjectCatalog | null;
  open: boolean;
  selection: CatalogSelection;
  onSelect: (sel: CatalogSelection) => void;
  onOpenChange: (open: boolean) => void;
  reload: () => Promise<unknown>;
}

const SOURCE_PATH: Record<CatalogEntry['kind'], Record<CatalogEntry['source'], string>> = {
  agent: { project: '.claude/agents', steffe: 'roles/' },
  skill: { project: '.claude/skills', steffe: 'plugin/skills' },
};

const SOURCE_HINT: Record<CatalogEntry['kind'], Record<CatalogEntry['source'], string>> = {
  agent: { project: 'Subagents defined in this project', steffe: 'Steffe task roles, shared by every project' },
  skill: { project: 'Skills defined in this project', steffe: 'Steffe skills, loaded into every task agent' },
};

type Kind = CatalogEntry['kind'];

/**
 * The project's and Steffe's agents and skills, a tab each: the tab's list on the left, the open
 * entry or the new-entry form on the right. Each tab comes back to what it had open.
 */
export function CatalogModal({ project, catalog, open, selection, onSelect, onOpenChange, reload }: Props) {
  const [tab, setTab] = useState<Kind>(selection.kind === 'none' ? 'agent' : selection.entryKind);
  const lastByTab = useRef<Partial<Record<Kind, CatalogSelection>>>({});
  // Follow a selection made from outside (e.g. a skill opened from the setup page).
  useEffect(() => {
    if (selection.kind === 'none') return;
    lastByTab.current[selection.entryKind] = selection;
    setTab(selection.entryKind);
  }, [selection]);
  const switchTab = (next: Kind) => {
    setTab(next);
    onSelect(lastByTab.current[next] ?? { kind: 'none' });
  };
  const isEntry = (e: CatalogEntry) =>
    selection.kind === 'entry' && selection.entryKind === e.kind && selection.source === e.source && selection.name === e.name;

  const section = (kind: CatalogEntry['kind'], entries: CatalogEntry[] | undefined) => (
    <section className="flex flex-col gap-1">
      {!entries && <p className="px-1 text-xs text-muted-foreground">Loading…</p>}
      {entries &&
        (['project', 'steffe'] as const).map((source) => {
          const list = entries.filter((e) => e.source === source);
          return (
            <div key={source} className={`catalog-group source-${source}`}>
              <div className="catalog-group-head" title={SOURCE_HINT[kind][source]}>
                <span className="catalog-group-name">{source === 'project' ? project.name : 'Steffe'}</span>
                <span className="catalog-group-path mono">{SOURCE_PATH[kind][source]}</span>
                <span className="catalog-group-count">{list.length}</span>
              </div>
              {list.length === 0 && <div className="muted catalog-empty">none</div>}
              {list.map((e) => (
                <Button
                  key={e.path}
                  variant="ghost"
                  title={e.description}
                  onClick={() => onSelect({ kind: 'entry', entryKind: e.kind, source: e.source, name: e.name })}
                  className={cn(
                    'mx-1 h-auto flex-col items-start gap-0 px-2.5 py-1.5 text-left font-normal',
                    isEntry(e) && 'bg-accent ring-1 ring-[var(--src)]',
                  )}
                >
                  <span className="w-full truncate">{e.name}</span>
                  {e.description && <span className="w-full truncate text-xs text-muted-foreground">{e.description}</span>}
                </Button>
              ))}
            </div>
          );
        })}
    </section>
  );

  let body: React.ReactNode;
  if (selection.kind === 'entry') {
    const list = selection.entryKind === 'agent' ? catalog?.agents : catalog?.skills;
    const entry = list?.find((e) => e.source === selection.source && e.name === selection.name);
    body = entry ? (
      <CatalogView key={entry.path} project={project} entry={entry} startEditing={selection.edit} onSaved={() => void reload()} />
    ) : (
      <p className="p-4 text-muted-foreground">{catalog ? 'Not found.' : 'Loading…'}</p>
    );
  } else if (selection.kind === 'new') {
    body = (
      <NewCatalogForm
        key={`${project.id}:${selection.entryKind}`}
        project={project}
        kind={selection.entryKind}
        onCreated={async (e) => {
          await reload();
          onSelect({ kind: 'entry', entryKind: e.kind, source: e.source, name: e.name, edit: true });
        }}
      />
    );
  } else {
    body = (
      <div className="flex h-full items-center justify-center text-muted-foreground">{tab === 'agent' ? 'Pick an agent to read or edit it.' : 'Pick a skill to read or edit it.'}</div>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[92vh] w-[96vw] max-w-[1600px] flex-col gap-0 overflow-hidden p-0 sm:max-w-[1600px]">
        <DialogHeader className="border-b px-5 py-3">
          <DialogTitle className="text-base">Agents &amp; skills</DialogTitle>
          <DialogDescription>
            Claude Code subagents and skills of {project.name}, and Steffe's own roles and skills.
          </DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 flex-1 grid-cols-[300px_minmax(0,1fr)]">
          <div className="flex min-h-0 flex-col border-r bg-card">
            <div className="flex items-center gap-2 border-b px-3 py-2">
              <Tabs value={tab} onValueChange={(v) => switchTab(v as Kind)} className="flex-1">
                <TabsList className="w-full">
                  <TabsTrigger value="agent">Agents <span className="text-muted-foreground">{catalog?.agents.length ?? ''}</span></TabsTrigger>
                  <TabsTrigger value="skill">Skills <span className="text-muted-foreground">{catalog?.skills.length ?? ''}</span></TabsTrigger>
                </TabsList>
              </Tabs>
              <Button variant="outline" size="sm" title={`New ${tab}`} onClick={() => onSelect({ kind: 'new', entryKind: tab })}>
                <Plus /> New
              </Button>
            </div>
          <ScrollArea className="min-h-0 flex-1 [&_[data-slot=scroll-area-viewport]>div]:!block">
            <div className="flex flex-col gap-3 p-3">
              {section(tab, tab === 'agent' ? catalog?.agents : catalog?.skills)}
            </div>
          </ScrollArea>
          </div>
          <div className="flex min-h-0 flex-col overflow-y-auto">{body}</div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
