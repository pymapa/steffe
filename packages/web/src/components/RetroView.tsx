import { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import type { RetroRecord, Task } from '@steffe/shared';
import { api } from '../lib/api';
import { Markdown } from './Markdown';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { cn } from '@/lib/utils';

const OK = 'border-[var(--ok)] text-[var(--ok)]';
const WARN = 'border-[var(--warn)] text-[var(--warn)]';
const BAD = 'border-[var(--bad)] text-[var(--bad)]';
/** Badge colours of a retro's rating and of a finding's kind. */
const TONE: Record<string, string> = {
  smooth: OK,
  bumpy: WARN,
  rough: BAD,
  slow: WARN,
  rework: WARN,
  waste: WARN,
  friction: WARN,
  failure: BAD,
};
const PILL = 'font-mono text-[11px] font-normal text-muted-foreground';

const min = (ms: number) => `${Math.round(ms / 60_000)} min`;

/** The retro as markdown, for pasting into a Claude Code session that works on Steffe or the project. */
function retroMarkdown(r: RetroRecord): string {
  const m = r.metrics;
  const lines = [
    `# Steffe retro: ${r.taskTitle}`,
    `Project ${r.projectName} · round ${r.round} · ${new Date(r.createdAt).toLocaleString()} · rated **${r.analysis.rating}**`,
    '',
    r.analysis.summary,
    '',
    `## Findings (${r.analysis.findings.length})`,
  ];
  r.analysis.findings.forEach((f, i) => {
    const meta = [f.agent, f.itemId, f.minutes != null ? `~${f.minutes} min` : null].filter(Boolean).join(' · ');
    lines.push('', `### ${i + 1}. [${f.kind}] ${f.title}${meta ? ` (${meta})` : ''}`, '', f.detail);
    if (f.suggestion) lines.push('', `**Suggestion:** ${f.suggestion}`);
  });
  if (!r.analysis.findings.length) lines.push('', 'None.');
  if (r.analysis.wentWell.length) lines.push('', '## Went well', '', ...r.analysis.wentWell.map((w) => `- ${w}`));
  lines.push(
    '',
    '## Numbers',
    '',
    `${min(m.wallMs)} wall time · ${min(m.activeMs)} agent work · $${m.costUsd.toFixed(2)} · ${m.fixRounds} fix rounds · ${m.toolCalls} tool calls, ${m.toolErrors} errors`,
    '',
    '| Agent | Item | Active | Cost | Queued | Calls | Errors | Outcome |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...m.agents.map(
      (a) =>
        `| ${a.name} | ${a.itemId ?? ''} | ${min(a.activeMs)} | $${a.costUsd.toFixed(2)} | ${a.waitMs != null && a.waitMs > 60_000 ? min(a.waitMs) : ''} | ${a.toolCalls} | ${a.toolErrors || ''} | ${a.outcome ?? ''} |`,
    ),
  );
  if (m.slowest.length) {
    lines.push('', '## Slowest tool calls', '', ...m.slowest.map((s) => `- ${s.seconds}s ${s.agent} · ${s.tool}: \`${s.summary.replace(/`/g, "'")}\``));
  }
  return lines.join('\n') + '\n';
}

/** The task's latest retro: what the facilitator found, and the numbers Steffe measured. */
export function RetroView({ task, canRun }: { task: Task; canRun: boolean }) {
  const [record, setRecord] = useState<RetroRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const retro = task.retro;
  const [copied, setCopied] = useState(false);
  const copy = (r: RetroRecord) => {
    navigator.clipboard
      .writeText(retroMarkdown(r))
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      })
      .catch((e) => setError(`could not copy: ${String(e)}`));
  };

  useEffect(() => {
    setRecord(null);
    if (retro?.recordId) api.taskRetro(task.id).then(setRecord).catch((e) => setError(String(e)));
  }, [task.id, retro?.recordId]);

  const run = () => {
    setError(null);
    api.runRetro(task.id).catch((e) => setError(String(e)));
  };
  const runButton = canRun && retro?.state !== 'running' && (
    <Button variant="outline" size="xs" onClick={run} title="A facilitator agent reads the agents' transcripts and records what took long and what failed">
      {retro ? 'Run again' : 'Run retro'}
    </Button>
  );

  return (
    <div className="pad retro">
      {error && (
        <Alert variant="destructive" className="my-2">
          <AlertDescription className="font-mono text-xs whitespace-pre-wrap">{error}</AlertDescription>
        </Alert>
      )}
      {!retro && <p className="muted">No retro yet. One runs by itself after the orchestrator finishes a round. {runButton}</p>}
      {retro?.state === 'running' && <p className="muted">The facilitator is reading the agents' transcripts…</p>}
      {retro?.state === 'failed' && (
        <Alert variant="destructive" className="my-2">
          <AlertDescription className="font-mono text-xs whitespace-pre-wrap">
            <span>The retro failed: {retro.error} {runButton}</span>
          </AlertDescription>
        </Alert>
      )}
      {record && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className={cn(PILL, TONE[record.analysis.rating])}>{record.analysis.rating}</Badge>
            <span className="muted">
              round {record.round} · {new Date(record.createdAt).toLocaleString()} · retro cost ${record.facilitator.costUsd.toFixed(2)}
            </span>
            <Button variant="outline" size="xs" onClick={() => copy(record)} title="Copy the whole retro as markdown, to paste into a Claude session">
              {copied ? <Check /> : <Copy />}
              {copied ? 'Copied' : 'Copy'}
            </Button>
            {runButton}
          </div>
          <Markdown>{record.analysis.summary}</Markdown>

          <h3>Findings ({record.analysis.findings.length})</h3>
          {record.analysis.findings.length === 0 && <p className="muted">None.</p>}
          {record.analysis.findings.map((f, i) => (
            <Card key={i} className="mb-2 gap-0 rounded-lg px-2.5 py-2 shadow-none">
              <div className="flex flex-wrap items-baseline gap-2">
                <Badge variant="outline" className={cn(PILL, TONE[f.kind])}>{f.kind}</Badge>
                <strong>{f.title}</strong>
                <span className="muted">
                  {[f.agent, f.itemId, f.minutes != null ? `~${f.minutes} min` : null].filter(Boolean).join(' · ')}
                </span>
              </div>
              <Markdown>{f.detail}</Markdown>
              {f.suggestion && (
                <Markdown className="border-l-2 border-[var(--accent)] pl-2.5">{`**Suggestion:** ${f.suggestion}`}</Markdown>
              )}
            </Card>
          ))}

          {record.analysis.wentWell.length > 0 && (
            <>
              <h3>Went well</h3>
              <ul>{record.analysis.wentWell.map((w, i) => <li key={i}>{w}</li>)}</ul>
            </>
          )}

          <h3>Numbers</h3>
          <p className="muted">
            {min(record.metrics.wallMs)} wall time · {min(record.metrics.activeMs)} agent work · ${record.metrics.costUsd.toFixed(2)} ·{' '}
            {record.metrics.fixRounds} fix rounds · {record.metrics.toolCalls} tool calls, {record.metrics.toolErrors} errors
          </p>
          <Table className="w-auto text-xs [&_td]:py-1 [&_td]:pr-3 [&_td]:pl-0 [&_th]:h-auto [&_th]:py-1 [&_th]:pr-3 [&_th]:pl-0">
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                {['Agent', 'Item', 'Active', 'Cost', 'Queued', 'Calls', 'Errors', 'Outcome'].map((h) => (
                  <TableHead key={h} className="font-normal text-muted-foreground">{h}</TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {record.metrics.agents.map((a) => (
                <TableRow key={a.name}>
                  <TableCell>{a.name}</TableCell>
                  <TableCell>{a.itemId ?? ''}</TableCell>
                  <TableCell>{min(a.activeMs)}</TableCell>
                  <TableCell>${a.costUsd.toFixed(2)}</TableCell>
                  <TableCell>{a.waitMs != null && a.waitMs > 60_000 ? min(a.waitMs) : ''}</TableCell>
                  <TableCell>{a.toolCalls}</TableCell>
                  <TableCell>{a.toolErrors || ''}</TableCell>
                  <TableCell>{a.outcome ?? ''}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {record.metrics.slowest.length > 0 && (
            <>
              <h3>Slowest tool calls</h3>
              <ul className="pl-[18px] text-xs">
                {record.metrics.slowest.map((s, i) => (
                  <li key={i}><span className="mono">{s.seconds}s</span> {s.agent} · {s.tool}: <span className="mono muted">{s.summary}</span></li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </div>
  );
}
