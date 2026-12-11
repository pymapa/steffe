import { useState } from 'react';
import type { Project, Task, Todo } from '@steffe/shared';
import { X } from 'lucide-react';
import { api } from '../lib/api';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';

/** Row actions show on hover (or keyboard focus) only. */
const ROW_ACTION = 'invisible shrink-0 group-hover:visible group-focus-within:visible';

interface Props {
  project: Project;
  todos: Todo[] | null;
  reload: () => Promise<void>;
  onTaskStarted: (t: Task) => void;
}

/** The project's todo list: add, tick off, edit, delete, or start a session from a line. */
export function TodoView({ project, todos, reload, onTaskStarted }: Props) {
  const [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (e) {
      alert(String(e));
    }
    await reload();
  };

  const add = () => {
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    void run(() => api.addTodo(project.id, text));
  };

  const saveEdit = () => {
    if (!editing) return;
    const { id, text } = editing;
    setEditing(null);
    if (text.trim() && text.trim() !== todos?.find((t) => t.id === id)?.text) void run(() => api.updateTodo(id, { text }));
  };

  const start = async (todo: Todo) => {
    try {
      onTaskStarted(await api.createTask({ projectId: project.id, prompt: todo.text }));
    } catch (e) {
      alert(String(e));
    }
  };

  const open = todos?.filter((t) => !t.done) ?? [];
  const done = todos?.filter((t) => t.done) ?? [];

  const row = (t: Todo) => (
    <li key={t.id} className="group flex items-center gap-2 rounded-md px-1.5 py-[5px] hover:bg-secondary">
      <Checkbox
        checked={t.done}
        aria-label={t.done ? 'Mark as not done' : 'Mark as done'}
        onCheckedChange={() => void run(() => api.updateTodo(t.id, { done: !t.done }))}
      />
      {editing?.id === t.id ? (
        <Input
          className="h-7 min-w-0 flex-1 px-2"
          autoFocus
          value={editing.text}
          onChange={(e) => setEditing({ id: t.id, text: e.target.value })}
          onBlur={saveEdit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') saveEdit();
            if (e.key === 'Escape') setEditing(null);
          }}
        />
      ) : (
        <span
          className={cn('min-w-0 flex-1 cursor-text break-words', t.done && 'text-muted-foreground line-through')}
          title="Double-click to edit"
          onDoubleClick={() => setEditing({ id: t.id, text: t.text })}
        >
          {t.text}
        </span>
      )}
      {!t.done && (
        <Button variant="outline" size="xs" className={ROW_ACTION}
          title="Start an orchestrator session with this as its request" onClick={() => void start(t)}>
          Start
        </Button>
      )}
      <Button variant="ghost" size="icon-xs" className={ROW_ACTION} title="Delete" aria-label="Delete"
        onClick={() => void run(() => api.removeTodo(t.id))}>
        <X />
      </Button>
    </li>
  );

  return (
    <div className="pad max-w-[760px]">
      <h2>Todo</h2>
      <div className="my-3 flex gap-2">
        <Input
          className="h-8 flex-1"
          autoFocus
          placeholder="Add a todo and press Enter"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add();
          }}
        />
        <Button size="sm" disabled={!draft.trim()} onClick={add}>Add</Button>
      </div>
      {!todos && <p className="muted">Loading…</p>}
      {todos && todos.length === 0 && <p className="muted">Nothing to do yet.</p>}
      <ul className="m-0 list-none p-0">{open.map(row)}</ul>
      {done.length > 0 && (
        <>
          <h3 className="muted mt-[18px] mb-1.5 text-xs">Done <span>{done.length}</span></h3>
          <ul className="m-0 list-none p-0">{done.map(row)}</ul>
        </>
      )}
    </div>
  );
}
