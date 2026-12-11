import type { Project, PullRequestListing } from '@steffe/shared';
import { ArrowUpRight, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableRow } from '@/components/ui/table';
import { PrBadge } from './PrColumn';
import { CHECKS, REVIEW, stateBadge } from './prBadges';

interface Props {
  project: Project;
  listing: PullRequestListing | undefined;
  loading: boolean;
  onRefresh: () => void;
  onOpenPr: (number: number) => void;
}

export function PullRequests({ project, listing: data, loading, onRefresh, onOpenPr }: Props) {
  return (
    <div className="prs-view">
      <header className="session-header">
        <div>
          <h2>Pull requests · {project.name}</h2>
          <div className="meta">Open PRs, plus recent ones from Steffe tasks. Refreshes every minute.</div>
        </div>
        <div className="actions">
          <Button variant="outline" size="sm" onClick={onRefresh} disabled={loading}>
            <RefreshCw className={loading ? 'animate-spin' : undefined} /> {loading ? 'Loading…' : 'Refresh'}
          </Button>
        </div>
      </header>
      <div className="transcript-scroll">
        {!data && <div className="muted">Loading…</div>}
        {data && !data.available && <div className="muted">Pull requests unavailable: {data.reason}</div>}
        {data?.available && data.prs.length === 0 && <div className="muted">No open pull requests.</div>}
        {data?.available && data.prs.length > 0 && (
          <Table>
            <TableBody>
              {data.prs.map((pr) => {
                const st = stateBadge(pr);
                const ci = CHECKS[pr.checks];
                return (
                  <TableRow key={pr.number} className="cursor-pointer" onClick={() => onOpenPr(pr.number)}>
                    <TableCell className="px-2 py-2.5 align-top font-mono text-muted-foreground">#{pr.number}</TableCell>
                    <TableCell className="px-2 py-2.5 align-top whitespace-normal">
                      <span className="font-semibold">{pr.title}</span>
                      <div className="font-mono text-xs text-muted-foreground">{pr.headRefName} → {pr.baseRefName} · {pr.author} · {new Date(pr.updatedAt).toLocaleString()}</div>
                    </TableCell>
                    <TableCell className="px-2 py-2.5 align-top"><PrBadge tone={st.cls}>{st.label}</PrBadge></TableCell>
                    <TableCell className="px-2 py-2.5 align-top">{pr.state === 'OPEN' && <PrBadge tone={ci.cls}>{ci.label}</PrBadge>}</TableCell>
                    <TableCell className="px-2 py-2.5 align-top">
                      <div className="flex flex-wrap gap-1">
                        {pr.state === 'OPEN' && pr.reviewDecision && <PrBadge>{REVIEW[pr.reviewDecision] ?? pr.reviewDecision.toLowerCase()}</PrBadge>}
                        {pr.state === 'OPEN' && pr.mergeable === 'CONFLICTING' && <PrBadge tone="ci-fail">conflicts</PrBadge>}
                      </div>
                    </TableCell>
                    <TableCell className="px-2 py-2.5 align-top">
                      <Button asChild variant="ghost" size="icon-xs" className="no-underline">
                        <a href={pr.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title="Open on GitHub" aria-label="Open on GitHub"><ArrowUpRight /></a>
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </div>
    </div>
  );
}
