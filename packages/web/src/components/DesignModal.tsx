import { useEffect, useMemo, useState } from 'react';
import type { Task, TaskQuestion } from '@steffe/shared';
import { ArrowUpRight, X } from 'lucide-react';
import { api } from '../lib/api';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { cn } from '@/lib/utils';
import { ImageLightbox } from './ImageLightbox';
import { Markdown } from './Markdown';

interface Props {
  task: Task;
  /** The design to show: the question it came with, pending or already answered. */
  design: TaskQuestion;
  open: boolean;
  onClose: () => void;
}

/**
 * A design in a window of its own: the orchestrator's summary, then each question with its own
 * screenshots. While the design is the task's pending question, the user answers it here
 * (approve, or tweaks, with the alternative picked in each either-or section); afterwards it is read only.
 * Stays mounted while closed, so a half-written answer and the choices survive closing it.
 */
export function DesignModal({ task, design, open, onClose }: Props) {
  const pending = task.question?.id === design.id;
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<number | null>(null);
  // The alternative picked in each either-or section (by section index); named in the answer.
  const [picks, setPicks] = useState<Record<number, string>>({});
  const images = useMemo(
    () =>
      (design.images ?? []).map((name) => ({
        name,
        src: `/api/tasks/${task.id}/artifacts/${encodeURIComponent(name)}`,
        caption: design.sections?.flatMap((sec) => sec.images).find((i) => i.name === name)?.caption,
      })),
    [task.id, design],
  );
  // Screenshots that are in no section (e.g. a design from before sections) follow at the end.
  const inSections = new Set(design.sections?.flatMap((sec) => sec.images.map((i) => i.name)));
  const looseImages = images.filter((img) => !inSections.has(img.name));

  useEffect(() => {
    setPicks({});
    setAnswer('');
    setError(null);
  }, [design.id]);
  useEffect(() => {
    if (!open) setLightbox(null);
  }, [open]);

  if (!open) return null;

  const pickSections = (design.sections ?? []).map((sec, n) => ({ sec, n })).filter(({ sec }) => sec.pick);
  const picked = pickSections.filter(({ n }) => picks[n]);
  // "1. Where do filters go?" from a section's markdown, to name it in the answer.
  const title = (text: string) => (text.split('\n').find((l) => l.trim()) ?? '').replace(/[*_#`]/g, '').trim().slice(0, 100);
  const choices = picked.length
    ? `My choices:\n${picked
        .map(({ sec, n }) => {
          const caption = sec.images.find((i) => i.name === picks[n])?.caption;
          return `- ${title(sec.text)} → ${caption ? `${caption} ` : ''}(\`${picks[n]}\`)`;
        })
        .join('\n')}${picked.length < pickSections.length ? '\nWhere I picked nothing, go with your recommendation.' : ''}`
    : '';
  const send = async (text: string) => {
    setBusy(true);
    setError(null);
    try {
      await api.answerTask(task.id, text);
      setAnswer('');
      onClose();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  const sendTweaks = () => send(choices ? `${choices}\n\n${answer}` : answer);

  // Esc and a click outside close it; while the lightbox is up, they close the lightbox only.
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent
        showCloseButton={false}
        className="top-[3vh] flex h-[94vh] w-[min(1700px,96vw)] max-w-none translate-y-0 flex-col gap-0 overflow-hidden bg-card p-0 sm:max-w-none"
      >
        <header className="flex items-center gap-3 border-b px-[18px] py-3">
          <DialogTitle className="text-base">{pending ? 'Design to review' : 'Design'}</DialogTitle>
          <DialogDescription className="min-w-0 flex-1 truncate">
            {task.title} · {pending ? 'waiting for your answer' : `shown ${new Date(design.askedAt).toLocaleString()}`}
          </DialogDescription>
          {design.links?.map((l) => (
            <Button key={l.url} asChild variant="outline" size="sm" className="border-[var(--ok)] font-semibold text-[var(--ok)] no-underline hover:text-[var(--ok)]">
              <a href={l.url} target="_blank" rel="noreferrer" title={l.url}>
                {l.label} <ArrowUpRight />
              </a>
            </Button>
          ))}
          <Button variant="outline" size="icon-sm" onClick={onClose} title="Close (Esc)" aria-label="Close"><X /></Button>
        </header>
        <div className="design-body">
          <Markdown>{design.text}</Markdown>
          {design.sections?.map((sec, n) => (
            <section key={n} className="design-section">
              <Markdown>{sec.text}</Markdown>
              <div className="design-images">
                {sec.images.map((i) => {
                  const idx = images.findIndex((img) => img.name === i.name);
                  return (
                    <DesignImage key={i.name} image={{ ...images[idx], caption: i.caption }} onOpen={() => setLightbox(idx)}
                      picked={picks[n] === i.name}
                      onPick={pending && sec.pick ? () => setPicks((p) => {
                        const { [n]: was, ...rest } = p;
                        return was === i.name ? rest : { ...rest, [n]: i.name };
                      }) : undefined} />
                  );
                })}
              </div>
            </section>
          ))}
          {looseImages.length > 0 && (
            <section className="design-section">
              {!!design.sections?.length && <h3>Other screenshots</h3>}
              <div className="design-images">
                {looseImages.map((img) => (
                  <DesignImage key={img.name} image={img} onOpen={() => setLightbox(images.indexOf(img))} />
                ))}
              </div>
            </section>
          )}
        </div>
        {error && (
          <Alert variant="destructive" className="mx-[18px] mb-2 w-auto">
            <AlertDescription className="font-mono text-xs whitespace-pre-wrap">{error}</AlertDescription>
          </Alert>
        )}
        {pending && (
          <div className="flex items-end gap-2 border-t px-[18px] py-3">
            <Textarea value={answer} onChange={(e) => setAnswer(e.target.value)} rows={2}
              className="min-h-0 flex-1"
              placeholder="Tweaks you want, or approve as is…"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && answer.trim()) void sendTweaks();
              }} />
            <Button size="sm" disabled={busy || !answer.trim()} onClick={() => void sendTweaks()}>Request tweaks</Button>
            <Button size="sm" disabled={busy || !!answer.trim()}
              title={picked.length < pickSections.length ? 'Approve; where you picked nothing, the recommendation is used' : 'Approve the design'}
              onClick={() => void send(choices ? `I approve the design.\n\n${choices}` : 'I approve this design as shown.')}>
              {pickSections.length ? `Approve (${picked.length}/${pickSections.length} picked)` : 'Approve design'}
            </Button>
          </div>
        )}
        {lightbox !== null && (
          <ImageLightbox images={images} index={lightbox} onIndex={setLightbox} onClose={() => setLightbox(null)} />
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * A screenshot of a design: a thumbnail that opens the lightbox and its caption. With onPick it
 * is one of a section's alternatives, and the caption is a radio button.
 */
function DesignImage({ image, picked, onOpen, onPick }: {
  image: { name: string; src: string; caption?: string };
  picked?: boolean;
  onOpen: () => void;
  onPick?: () => void;
}) {
  const caption = <span className={image.caption ? undefined : 'muted'} title={image.name}>{image.caption || image.name}</span>;
  return (
    <span className={cn('design-image', picked && 'chosen')}>
      <Button variant="ghost" className="h-auto cursor-zoom-in p-0 hover:bg-transparent [&:hover_img]:border-primary" title={`${image.name} (click to enlarge)`} onClick={onOpen}>
        <img src={image.src} alt={image.caption || image.name} />
      </Button>
      {onPick ? (
        <Label className="design-image-caption cursor-pointer py-1 text-sm font-normal">
          {/* Clicking the picked one again clears it. */}
          <Checkbox className="rounded-full" checked={!!picked} onCheckedChange={() => onPick()} />
          {caption}
        </Label>
      ) : (
        <span className="design-image-caption">{caption}</span>
      )}
    </span>
  );
}
