import { useEffect, useRef } from 'react';
import { ArrowUpRight, Check, ChevronLeft, ChevronRight, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

interface Props {
  images: { src: string; name: string; caption?: string }[];
  index: number;
  onIndex: (index: number) => void;
  onClose: () => void;
  /** Names of the images the user has chosen; with onToggleChosen, shows a Choose toggle (Enter). */
  chosen?: string[];
  onToggleChosen?: (name: string) => void;
}

/** Full-size image viewer over the page. Esc closes, ←/→ page through, Enter chooses. */
export function ImageLightbox({ images, index, onIndex, onClose, chosen, onToggleChosen }: Props) {
  const count = images.length;
  const image = images[index];
  const isChosen = !!image && !!chosen?.includes(image.name);
  const contentRef = useRef<HTMLDivElement>(null);

  // Esc is the Dialog's; it closes only the lightbox when it sits over another dialog.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowLeft' && count > 1) onIndex((index - 1 + count) % count);
      else if (e.key === 'ArrowRight' && count > 1) onIndex((index + 1) % count);
      else if (e.key === 'Enter' && onToggleChosen && image) {
        e.preventDefault();
        onToggleChosen(image.name);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [index, count, onIndex, image, onToggleChosen]);

  if (!image) return null;
  const navClass =
    'absolute top-1/2 h-auto -translate-y-1/2 border-white/15 bg-black/40 px-2 py-2 text-[#eee] hover:bg-black/60 hover:text-white [&_svg]:size-7';
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent
        ref={contentRef}
        showCloseButton={false}
        onOpenAutoFocus={(e) => { e.preventDefault(); contentRef.current?.focus(); }}
        onClick={onClose}
        className="top-0 left-0 flex h-screen w-screen max-w-none translate-x-0 translate-y-0 cursor-zoom-out items-center justify-center rounded-none border-0 bg-black/70 px-16 pt-14 pb-6 shadow-none sm:max-w-none"
      >
        <DialogTitle className="sr-only">{image.caption || image.name}</DialogTitle>
        <DialogDescription className="sr-only">Full-size image. Left and right arrows page through, Esc closes.</DialogDescription>
        <div className="absolute inset-x-0 top-0 flex cursor-default items-center gap-3 px-4 py-2.5" onClick={(e) => e.stopPropagation()}>
          <span className="min-w-0 flex-1 truncate text-[#ddd]" title={image.name}>
            {image.caption ? <><strong>{image.caption}</strong> <span className="text-muted-foreground">{image.name}</span></> : image.name}
          </span>
          {count > 1 && <span className="text-muted-foreground">{index + 1} / {count}</span>}
          {onToggleChosen && (
            <Button size="sm" variant={isChosen ? 'default' : 'outline'} title="Choose this design (Enter)" onClick={() => onToggleChosen(image.name)}>
              {isChosen ? <><Check /> Chosen</> : 'Choose this'}
            </Button>
          )}
          <Button asChild variant="outline" size="icon-sm" className="border-[var(--ok)] text-[var(--ok)] no-underline">
            <a href={image.src} target="_blank" rel="noreferrer" title="Open in a new tab" aria-label="Open in a new tab"><ArrowUpRight /></a>
          </Button>
          <Button variant="outline" size="icon-sm" onClick={onClose} title="Close (Esc)" aria-label="Close"><X /></Button>
        </div>
        {count > 1 && (
          <Button variant="outline" className={cn(navClass, 'left-3')} title="Previous (←)" aria-label="Previous"
            onClick={(e) => { e.stopPropagation(); onIndex((index - 1 + count) % count); }}><ChevronLeft /></Button>
        )}
        <img src={image.src} alt={image.name}
          className={cn('max-h-full max-w-full cursor-default rounded-md bg-white object-contain shadow-[0_20px_60px_rgba(0,0,0,.5)]',
            isChosen && 'outline-3 outline-offset-2 outline-primary')}
          onClick={(e) => e.stopPropagation()} />
        {count > 1 && (
          <Button variant="outline" className={cn(navClass, 'right-3')} title="Next (→)" aria-label="Next"
            onClick={(e) => { e.stopPropagation(); onIndex((index + 1) % count); }}><ChevronRight /></Button>
        )}
      </DialogContent>
    </Dialog>
  );
}
