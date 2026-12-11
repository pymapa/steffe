import { ArrowUpRight, RefreshCw } from 'lucide-react';
import type { PullRequestListing } from '@steffe/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { CHECKS, stateBadge } from './prBadges';

/** Colours of a PR state, CI or review badge, by the class name `prBadges` gives it. */
const PR_TONE: Record<string, string> = {
  'pr-open': 'text-[var(--ok)] border-[var(--ok)]',
  'pr-draft': 'border-dashed text-muted-foreground',
  'pr-merged': 'text-[#bb9af7] border-[#bb9af7]',
  'pr-closed': 'text-destructive border-destructive',
  'ci-pass': 'text-[var(--ok)] border-[var(--ok)]',
  'ci-fail': 'text-destructive border-destructive',
  'ci-pending': 'text-[var(--warn)] border-[var(--warn)]',
};

/** A small outlined badge for a pull request's state, checks, review or label. */
export function PrBadge({ tone = '', className, children }: { tone?: string; className?: string; children: React.ReactNode }) {
  return (
    <Badge variant="outline" className={cn('font-mono text-[11px] text-muted-foreground', PR_TONE[tone], className)}>
      {children}
    </Badge>
  );
}

interface Props {
  listing: PullRequestListing | undefined;
  loading: boolean;
  onRefresh: () => void;
  selectedNumber: number | null;
  onOpenPr: (number: number) => void;
  onOpenTable: () => void;
}

/** Right column: pull requests of the active project, always visible. */
export function PrColumn({ listing, loading, onRefresh, selectedNumber, onOpenPr, onOpenTable }: Props) {
  const openCount = listing?.prs.filter((p) => p.state === 'OPEN').length ?? 0;
  const small = 'px-1.5 py-0 text-[10px]';

  return (
    <aside className="pr-column">
      <div className="column-head">
        <h1>
          <Button variant="link" className="h-auto p-0 [font:inherit] [letter-spacing:inherit] [text-transform:inherit] text-inherit hover:text-primary hover:no-underline" onClick={onOpenTable} title="Open the full table">Pull requests</Button>{' '}
          <span className="muted">{listing?.available ? openCount : ''}</span>
        </h1>
        <Button variant="ghost" size="icon-xs" onClick={onRefresh} disabled={loading} title="Refresh (auto every minute)" aria-label="Refresh">
          <RefreshCw className={cn(loading && 'animate-spin')} />
        </Button>
      </div>
      <div className="pr-column-list">
        {!listing && <div className="muted pr-note">Loading…</div>}
        {listing && !listing.available && <div className="muted pr-note-wrap">Unavailable: {listing.reason}</div>}
        {listing?.available && listing.prs.length === 0 && <div className="muted pr-note">No open PRs.</div>}
        {listing?.prs.map((pr) => {
          const st = stateBadge(pr);
          const ci = CHECKS[pr.checks];
          return (
            <div key={pr.number} className={`pr-card ${pr.number === selectedNumber ? 'selected' : ''}`} onClick={() => onOpenPr(pr.number)}
              title={`${pr.headRefName} → ${pr.baseRefName}`}>
              <div className="pr-card-title">
                <span className="mono muted">#{pr.number}</span> {pr.title}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <PrBadge tone={st.cls} className={small}>{st.label}</PrBadge>
                {pr.state === 'OPEN' && ci.short && <PrBadge tone={ci.cls} className={small}>{ci.short}</PrBadge>}
                {pr.state === 'OPEN' && pr.reviewDecision === 'APPROVED' && <PrBadge tone="ci-pass" className={small}>approved</PrBadge>}
                {pr.state === 'OPEN' && pr.reviewDecision === 'CHANGES_REQUESTED' && <PrBadge tone="ci-fail" className={small}>changes</PrBadge>}
                {pr.state === 'OPEN' && pr.mergeable === 'CONFLICTING' && <PrBadge tone="ci-fail" className={small}>conflicts</PrBadge>}
                {pr.taskId && <PrBadge className={small}>task</PrBadge>}
                <Button asChild variant="ghost" size="icon-xs" className="ml-auto size-5 no-underline">
                  <a href={pr.url} target="_blank" rel="noreferrer" title="Open on GitHub" aria-label="Open on GitHub" onClick={(e) => e.stopPropagation()}><ArrowUpRight /></a>
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </aside>
  );
}
