import { useCallback, useEffect, useRef, useState } from 'react';
import type { Attachment, PermissionRequest, SessionSummary, TranscriptEntry } from '@steffe/shared';
import { api } from '../lib/api';
import { useModels } from '../lib/useModels';
import { useProjectSkills } from '../lib/useSkills';
import { Transcript } from './Transcript';
import { Paperclip, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';

/** Badge colours of a session's status. */
const STATUS_BADGE: Record<string, string> = {
  running: 'text-[var(--accent)] border-[var(--accent)]',
  idle: 'text-[var(--ok)] border-[var(--ok)]',
  error: 'text-destructive border-destructive',
  starting: 'text-[var(--warn)] border-[var(--warn)]',
};
const PILL = 'font-mono text-[11px] font-normal text-muted-foreground';

interface Props {
  session: SessionSummary;
  transcript: TranscriptEntry[];
  permissions: PermissionRequest[];
  /** Embedded in a task view: smaller header. */
  compact?: boolean;
  /** Send somewhere else than the session itself (a task's orchestrator, which can be restarted). */
  onSend?: (text: string, attachments: Attachment[]) => Promise<unknown>;
  /** Overrides whether the composer is enabled (default: the session is idle or running). */
  canSend?: boolean;
  /** Where the composer's unsent text is kept (default: per session). */
  draftKey?: string;
}

export function SessionView({ session, transcript, permissions, compact, onSend, canSend, draftKey }: Props) {
  const sendable = canSend ?? (session.status === 'idle' || session.status === 'running');
  // Free sessions (no role) can switch model between turns; task agents run on their role's model.
  const free = !compact && !session.role;

  return (
    <div className={`session-view ${compact ? 'compact' : ''}`}>
      <header className="session-header">
        <div>
          {compact ? <strong>{session.role}</strong> : <h2>{session.title}</h2>}
          <div className="meta mono">
            {session.cwd}
            {session.claudeSessionId && <> · {session.claudeSessionId.slice(0, 8)}</>}
            {session.model && !free && <> · {session.model}</>}
            {' · '}{session.permissionMode}
          </div>
        </div>
        <div className="actions">
          {free && (
            <ModelSelect
              value={session.model}
              disabled={!sendable}
              onChange={(model) => api.setModel(session.id, model).catch((e) => alert(String(e)))}
            />
          )}
          <Badge variant="outline" className={cn(PILL, STATUS_BADGE[session.status])}>{session.status}</Badge>
          <Badge variant="outline" className={PILL}>${session.totalCostUsd.toFixed(3)} · {session.numTurns} turns</Badge>
          {session.status === 'running' && (
            <Button variant="outline" size="sm" onClick={() => api.interrupt(session.id)}>Interrupt</Button>
          )}
          {!compact && (session.status === 'idle' || session.status === 'running' || session.status === 'starting') && (
            <Button variant="outline" size="sm" className="text-destructive" onClick={() => api.close(session.id)}>Close</Button>
          )}
        </div>
      </header>
      {session.lastError && (
        <Alert variant="destructive" className="my-2 py-2">
          <AlertDescription className="font-mono text-xs whitespace-pre-wrap">{session.lastError}</AlertDescription>
        </Alert>
      )}
      <Transcript
        entries={transcript}
        resetKey={session.id}
        chatFooter={permissions.map((p) => (
          <div key={p.id} className="permission">
            <div>
              <strong>{p.toolName}</strong> wants to run:
              <pre>{JSON.stringify(p.input, null, 2)}</pre>
            </div>
            <div className="actions">
              <Button size="sm" onClick={() => api.resolvePermission(p.id, true)}>Allow</Button>
              <Button variant="outline" size="sm" className="text-destructive" onClick={() => api.resolvePermission(p.id, false)}>Deny</Button>
            </div>
          </div>
        ))}
      />
      <Composer
        onSend={onSend ?? ((text, attachments) => api.sendMessage(session.id, text, attachments))}
        disabledReason={sendable ? null : `Session is ${session.status}`}
        steffeSkills={session.taskId != null}
        draftKey={draftKey ?? `session:${session.id}`}
      />
    </div>
  );
}

/** The model of a free session. `value` may be a full model id (reported by Claude Code) outside the list. */
export function ModelSelect({ value, onChange, disabled, className }: {
  value: string | null;
  onChange: (model: string | null) => void;
  disabled?: boolean;
  /** Classes of the trigger, e.g. `w-full` in a form. */
  className?: string;
}) {
  const models = useModels();
  const extra = value && !models.includes(value) ? [value] : [];
  return (
    <Select
      value={value ?? DEFAULT_MODEL}
      disabled={disabled}
      onValueChange={(v) => onChange(v === DEFAULT_MODEL ? null : v)}
    >
      <SelectTrigger size="sm" title="Model" className={cn('font-mono text-xs', className)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={DEFAULT_MODEL} className="font-mono text-xs">default model</SelectItem>
        {[...extra, ...models].map((m) => <SelectItem key={m} value={m} className="font-mono text-xs">{m}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}
/** Radix Select items can't have an empty value: this stands for "no model chosen". */
const DEFAULT_MODEL = '__default__';

/** Larger images are scaled down before sending; Claude downsizes beyond this anyway. */
const MAX_EDGE = 2000;
/** Keep each image's base64 under the API's 5 MB limit. */
const MAX_BASE64 = 5 * 1024 * 1024;
const MAX_PDF_BASE64 = 20 * 1024 * 1024;
/** Text files this small are inlined into the message; they have to fit the context comfortably. */
const MAX_TEXT_BYTES = 700 * 1024;
/** Anything else is saved to disk by the server, for the session to open with its tools. */
const MAX_FILE_BYTES = 30 * 1024 * 1024;
const SENDABLE = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

function base64Of(dataUrl: string): string {
  return dataUrl.slice(dataUrl.indexOf(',') + 1);
}

function toAttachment(dataUrl: string, name: string): Attachment {
  const head = dataUrl.slice(0, dataUrl.indexOf(','));
  return { mediaType: head.slice(5, head.indexOf(';')) as Attachment['mediaType'], data: base64Of(dataUrl), name };
}

/** Read a dropped/pasted image in memory, scaling it down when it's too big to send as is. */
async function loadImage(file: File): Promise<Attachment> {
  const name = file.name || 'pasted image';
  const original = await readAsDataUrl(file);
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const fits = original.length - original.indexOf(',') - 1 <= MAX_BASE64;
  if (SENDABLE.includes(file.type) && scale === 1 && fits) {
    bitmap.close();
    return toAttachment(original, name);
  }
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  let url = canvas.toDataURL('image/png');
  if (url.length > MAX_BASE64) url = canvas.toDataURL('image/jpeg', 0.85);
  if (url.length > MAX_BASE64) throw new Error(`${name} is too large to send`);
  return toAttachment(url, name);
}

/**
 * An image, a PDF or a small text file (code, CSV, logs) goes into the message itself. Any other
 * file (Office documents, archives, large text or PDFs) is sent as a file the session opens itself.
 */
async function loadFile(file: File): Promise<Attachment> {
  if (file.type.startsWith('image/')) return loadImage(file);
  const name = file.name || 'pasted file';
  if (!file.size) throw new Error(`${name} is empty`);
  if (file.size > MAX_FILE_BYTES) throw new Error(`${name} is too large to send (max 30 MB)`);
  const data = base64Of(await readAsDataUrl(file));
  if (file.type === 'application/pdf') {
    return { mediaType: data.length <= MAX_PDF_BASE64 ? 'application/pdf' : 'application/octet-stream', data, name };
  }
  const inline = file.size <= MAX_TEXT_BYTES && !(await file.text()).includes('\0');
  return { mediaType: inline ? 'text/plain' : 'application/octet-stream', data, name };
}

function readDraft(key: string | undefined): string {
  if (!key) return '';
  try {
    return sessionStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function writeDraft(key: string | undefined, text: string): void {
  if (!key) return;
  try {
    if (text) sessionStorage.setItem(key, text);
    else sessionStorage.removeItem(key);
  } catch {
    // Storage unavailable: the draft just isn't kept.
  }
}

/** The composer's text, kept in sessionStorage under `draftKey` so leaving the view doesn't lose it. */
function useDraft(draftKey: string | undefined) {
  const key = draftKey && `steffe.draft.${draftKey}`;
  const [state, setState] = useState(() => ({ key, text: readDraft(key) }));
  const text = state.key === key ? state.text : readDraft(key);
  const set = useCallback((t: string) => {
    setState({ key, text: t });
    writeDraft(key, t);
  }, [key]);
  return [text, set] as const;
}

export function Composer({ onSend, disabledReason, autoFocus, steffeSkills, draftKey }: {
  onSend: (text: string, attachments: Attachment[]) => Promise<unknown>;
  disabledReason: string | null;
  autoFocus?: boolean;
  /** The session has Steffe's plugin skills (task agents): list them in the `/` menu too. */
  steffeSkills?: boolean;
  /** Where the unsent text is kept across view changes (sessionStorage); none = not kept. */
  draftKey?: string;
}) {
  const [draft, setDraft] = useDraft(draftKey);
  const input = useRef<HTMLTextAreaElement>(null);
  const menu = useSlashMenu(draft, !!steffeSkills);
  const pick = (command: string) => {
    setDraft(`/${command} `);
    input.current?.focus();
  };
  const [images, setImages] = useState<Attachment[]>([]);
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const enabled = !disabledReason && !sending;

  const attach = async (files: File[]) => {
    if (!files.length) return false;
    setError(null);
    for (const f of files) {
      try {
        const img = await loadFile(f);
        setImages((prev) => [...prev, img]);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
    return true;
  };

  const send = async () => {
    const text = draft.trim();
    if ((!text && !images.length) || !enabled) return;
    setError(null);
    setSending(true);
    // Clear the stored draft before sending: sending can remount this view (a restarted
    // orchestrator is a new session), and the new composer would read the old text back.
    const sent = draft;
    setDraft('');
    try {
      await onSend(text, images);
      setImages([]);
    } catch (e) {
      setDraft(sent);
      setError(String(e));
    } finally {
      setSending(false);
    }
  };

  const hasFiles = (e: React.DragEvent) => e.dataTransfer.types.includes('Files');

  return (
    <footer
      className={`composer ${dragging ? 'dragging' : ''}`}
      onDragOver={(e) => {
        if (!hasFiles(e) || disabledReason) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e) || disabledReason) return;
        e.preventDefault();
        setDragging(false);
        void attach([...e.dataTransfer.files]);
      }}
    >
      {error && (
        <Alert variant="destructive" className="py-2">
          <AlertDescription className="font-mono text-xs whitespace-pre-wrap">{error}</AlertDescription>
        </Alert>
      )}
      <div className="composer-input">
        {images.length > 0 && (
          <div className="composer-attachments">
            {images.map((img, i) => (
              <div key={i} className="composer-attachment" title={img.name}>
                {img.mediaType.startsWith('image/')
                  ? <img src={`data:${img.mediaType};base64,${img.data}`} alt={img.name} />
                  : <div className="composer-file">📎 {img.name}</div>}
                <Button
                  type="button"
                  variant="secondary"
                  size="icon-xs"
                  title="Remove"
                  aria-label="Remove"
                  className="absolute top-0.5 right-0.5 size-5 rounded-full p-0"
                  onClick={() => setImages((prev) => prev.filter((_, j) => j !== i))}
                >
                  <X />
                </Button>
              </div>
            ))}
          </div>
        )}
        {menu.open && (
          <ul className="slash-menu" role="listbox">
            {menu.options.map((o, i) => (
              <li
                key={`${o.source}:${o.command}`}
                role="option"
                aria-selected={i === menu.active}
                className={i === menu.active ? 'active' : ''}
                onMouseEnter={() => menu.setActive(i)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(o.command);
                }}
              >
                <span className="mono">/{o.command}</span>
                <span className="slash-desc">{o.description}</span>
                <Badge
                  variant="outline"
                  className={cn(
                    'flex-none font-mono text-[11px] font-normal text-muted-foreground',
                    o.source === 'steffe' && 'text-[var(--accent)] border-[var(--accent)]',
                    o.source === 'project' && 'text-[var(--ok)] border-[var(--ok)]',
                  )}
                >
                  {menu.label(o.source)}
                </Badge>
              </li>
            ))}
          </ul>
        )}
        <Textarea
          className="min-h-0 resize-y field-sizing-fixed"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onPaste={(e) => {
            const files = [...e.clipboardData.files];
            if (files.length) {
              e.preventDefault();
              void attach(files);
            }
          }}
          ref={input}
          onKeyDown={(e) => {
            if (menu.open && !e.nativeEvent.isComposing) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                menu.move(e.key === 'ArrowDown' ? 1 : -1);
                return;
              }
              // Enter on a fully typed command sends it, like Claude Code.
              const exact = draft === `/${menu.options[menu.active].command}`;
              if ((e.key === 'Enter' && !e.shiftKey && !exact) || e.key === 'Tab') {
                e.preventDefault();
                pick(menu.options[menu.active].command);
                return;
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                menu.dismiss();
                return;
              }
            }
            // Enter sends; Shift+Enter is a new line. Ignore Enter that confirms an IME composition.
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); }
          }}
          placeholder={disabledReason ?? 'Send a message… (Enter to send, Shift+Enter for a new line; drop or paste files)'}
          disabled={!!disabledReason}
          rows={3}
          autoFocus={autoFocus}
        />
      </div>
      <Input
        ref={picker}
        type="file"
        multiple
        hidden
        className="hidden"
        onChange={(e) => {
          void attach([...(e.target.files ?? [])]);
          e.target.value = '';
        }}
      />
      <Button
        type="button"
        variant="outline"
        size="icon-sm"
        title="Attach files"
        aria-label="Attach files"
        disabled={!!disabledReason}
        onClick={() => picker.current?.click()}
      >
        <Paperclip />
      </Button>
      <Button size="sm" onClick={send} disabled={!enabled || (!draft.trim() && !images.length)}>Send</Button>
    </footer>
  );
}

/** The `/` menu: open while the draft is a slash and a partial skill name, nothing else. */
function useSlashMenu(draft: string, withSteffe: boolean) {
  const { skills, projectName, reload } = useProjectSkills();
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const query = /^\/(\S*)$/.exec(draft)?.[1]?.toLowerCase() ?? null;
  const options =
    query == null
      ? []
      : skills
          .filter((s) => (withSteffe || s.source !== 'steffe') && s.command.toLowerCase().includes(query))
          .sort((a, b) => Number(!a.command.toLowerCase().startsWith(query)) - Number(!b.command.toLowerCase().startsWith(query)));
  const open = query != null && dismissed !== draft && options.length > 0;
  const opening = query != null;

  useEffect(() => {
    if (opening) reload();
  }, [opening, reload]);
  useEffect(() => setActive(0), [query]);

  return {
    open,
    options,
    active: Math.min(active, Math.max(options.length - 1, 0)),
    setActive,
    move: (d: number) => setActive((a) => (a + d + options.length) % options.length),
    dismiss: () => setDismissed(draft),
    label: (source: string) => (source === 'project' ? projectName || 'project' : source),
  };
}
