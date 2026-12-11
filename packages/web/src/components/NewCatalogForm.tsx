import { useState } from 'react';
import type { CatalogEntry, CatalogSource, Project } from '@steffe/shared';
import { api } from '../lib/api';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';

interface Props {
  project: Project;
  kind: CatalogEntry['kind'];
  onCreated: (e: CatalogEntry) => void;
}

export function NewCatalogForm({ project, kind, onCreated }: Props) {
  const [source, setSource] = useState<CatalogSource>('project');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const slug = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const where =
    source === 'steffe'
      ? kind === 'agent' ? `roles/${slug || '<name>'}.md (Steffe repo)` : `plugin/skills/${slug || '<name>'}/SKILL.md (Steffe repo)`
      : kind === 'agent' ? `${project.path}/.claude/agents/${slug || '<name>'}.md` : `${project.path}/.claude/skills/${slug || '<name>'}/SKILL.md`;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onCreated(await api.createCatalogEntry(project.id, { kind, source, name: slug, description }));
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="new-session" onSubmit={submit}>
      <h2>New {kind}</h2>
      <div role="radiogroup" aria-label="Where it lives" className="flex flex-col gap-2">
        <SourceChoice
          active={source === 'project'}
          onSelect={() => setSource('project')}
          title={`Project ${kind}`}
          text={kind === 'agent'
            ? `A Claude Code subagent for ${project.name}. Sessions and task agents in this project can use it.`
            : `A Claude Code skill for ${project.name}. Teaches agents project-specific things, like how to run or test the app.`}
        />
        <SourceChoice
          active={source === 'steffe'}
          onSelect={() => setSource('steffe')}
          title={`Steffe ${kind === 'agent' ? 'role' : 'skill'}`}
          text={kind === 'agent'
            ? 'A project-agnostic role the orchestrator can spawn in any task, such as a security reviewer.'
            : 'A project-agnostic skill loaded into every task agent in every project.'}
        />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="new-catalog-name" className="text-xs font-normal text-muted-foreground">Name</Label>
        <Input id="new-catalog-name" className="h-8" value={name} onChange={(e) => setName(e.target.value)} placeholder={kind === 'agent' ? 'e.g. security-reviewer' : 'e.g. run-e2e-tests'} autoFocus />
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="new-catalog-description" className="text-xs font-normal text-muted-foreground">Description</Label>
        <Input id="new-catalog-description" className="h-8" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="One line: what it does and when to use it" />
      </div>
      <div className="font-mono text-xs text-muted-foreground">Creates {where}</div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription className="font-mono text-xs whitespace-pre-wrap">{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex justify-end gap-2">
        <Button type="submit" size="sm" disabled={busy || !slug}>Create and edit</Button>
      </div>
    </form>
  );
}

/** One of the two places a new entry can live: a selectable card. */
function SourceChoice({ active, onSelect, title, text }: { active: boolean; onSelect: () => void; title: string; text: string }) {
  return (
    <Button
      type="button"
      variant="outline"
      role="radio"
      aria-checked={active}
      onClick={onSelect}
      className={cn(
        'h-auto items-start justify-start gap-2.5 px-3 py-2.5 text-left font-normal whitespace-normal',
        active && 'border-primary bg-card',
      )}
    >
      <span
        aria-hidden
        className={cn(
          'mt-0.5 grid size-4 shrink-0 place-items-center rounded-full border border-input',
          active && 'border-primary',
        )}
      >
        {active && <span className="size-2 rounded-full bg-primary" />}
      </span>
      <span className="flex flex-col gap-0.5">
        <strong>{title}</strong>
        <span className="text-muted-foreground">{text}</span>
      </span>
    </Button>
  );
}
