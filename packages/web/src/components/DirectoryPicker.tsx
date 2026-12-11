import { useEffect, useId, useState } from 'react';
import type { DirectoryListing } from '@steffe/shared';
import { api } from '../lib/api';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

interface Props {
  initialPath: string;
  /** Recently used project folders to offer as shortcuts. */
  recent: string[];
  onSelect: (path: string) => void;
  onCancel: () => void;
}

export function DirectoryPicker({ initialPath, recent, onSelect, onCancel }: Props) {
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [path, setPath] = useState(initialPath);
  const [hidden, setHidden] = useState(false);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState<string | null>(null);
  const hiddenId = useId();

  useEffect(() => {
    let cancelled = false;
    setError(null);
    api
      .listDirs(path, hidden)
      .then((l) => { if (!cancelled) { setListing(l); setFilter(''); } })
      .catch((e) => { if (!cancelled) setError(String(e)); });
    return () => { cancelled = true; };
  }, [path, hidden]);

  const crumbs = listing ? breadcrumbs(listing.path) : [];
  const dirs = listing?.dirs.filter((d) => d.name.toLowerCase().includes(filter.toLowerCase())) ?? [];

  return (
    <div className="flex flex-col gap-2.5 rounded-lg border bg-card p-3">
      <div className="flex flex-wrap gap-1 font-mono text-xs">
        {crumbs.map((c, i) => (
          <span key={c.path} className="flex items-center gap-1">
            {i > 0 && <span className="text-muted-foreground">/</span>}
            <Button type="button" variant="link" className="h-auto p-0 font-mono text-xs" onClick={() => setPath(c.path)}>{c.name}</Button>
          </span>
        ))}
      </div>
      <div className="flex items-center gap-2.5">
        <Input
          autoFocus
          className="h-8 flex-1"
          placeholder="Filter folders…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && dirs.length === 1) { e.preventDefault(); setPath(dirs[0].path); }
            if (e.key === 'Escape') onCancel();
          }}
        />
        <div className="flex items-center gap-1.5">
          <Checkbox id={hiddenId} checked={hidden} onCheckedChange={(v) => setHidden(v === true)} />
          <Label htmlFor={hiddenId} className="text-xs font-normal">hidden</Label>
        </div>
      </div>
      {error && (
        <Alert variant="destructive">
          <AlertDescription className="font-mono text-xs whitespace-pre-wrap">{error}</AlertDescription>
        </Alert>
      )}
      <ul className="m-0 flex max-h-[260px] list-none flex-col overflow-y-auto p-0">
        {listing?.parent && (
          <li className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-accent">
            <Button type="button" variant="link" className="h-auto flex-1 justify-start p-0 font-mono text-[13px] font-normal text-foreground hover:text-primary hover:no-underline" onClick={() => setPath(listing.parent!)}>..</Button>
          </li>
        )}
        {dirs.map((d) => (
          <li key={d.path} className="flex items-center gap-2 rounded px-1.5 py-1 hover:bg-accent">
            <Button type="button" variant="link" className="h-auto flex-1 justify-start p-0 font-mono text-[13px] font-normal text-foreground hover:text-primary hover:no-underline" onClick={() => setPath(d.path)}>
              {d.name}
              {d.isGitRepo && (
                <Badge variant="outline" className="ml-1 px-1.5 py-0 text-[10px] text-[var(--ok)] border-[var(--ok)]/40">git</Badge>
              )}
            </Button>
            {d.isGitRepo && (
              <Button type="button" variant="outline" size="xs" onClick={() => onSelect(d.path)}>use</Button>
            )}
          </li>
        ))}
        {listing && dirs.length === 0 && <li className="px-1.5 py-1 text-muted-foreground">No subfolders</li>}
      </ul>
      {recent.length > 0 && (
        <div className="flex flex-col items-start gap-0.5 border-t pt-2 text-xs">
          <div className="text-muted-foreground">Recent</div>
          {recent.map((r) => (
            <Button key={r} type="button" variant="link" className="h-auto p-0 font-mono text-xs font-normal text-foreground hover:text-primary hover:no-underline" onClick={() => onSelect(r)}>{r}</Button>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="min-w-0 flex-1 overflow-hidden font-mono text-xs text-ellipsis whitespace-nowrap text-muted-foreground [direction:rtl] text-left">{listing?.path ?? path}</span>
        <Button type="button" variant="outline" size="sm" onClick={onCancel}>Cancel</Button>
        <Button type="button" size="sm" disabled={!listing} onClick={() => listing && onSelect(listing.path)}>
          Use this folder
        </Button>
      </div>
    </div>
  );
}

function breadcrumbs(p: string): { name: string; path: string }[] {
  const parts = p.split('/').filter(Boolean);
  const out = [{ name: '/', path: '/' }];
  let acc = '';
  for (const part of parts) {
    acc += '/' + part;
    out.push({ name: part, path: acc });
  }
  return out;
}
