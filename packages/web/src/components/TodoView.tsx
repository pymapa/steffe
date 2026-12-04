import { useState } from 'react';
import type { Project, Task, Todo } from '@steffe/shared';
import { api } from '../lib/api';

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
    <li key={t.id} className={`todo-item ${t.done ? 'done' : ''}`}>
      <input type="checkbox" checked={t.done} onChange={() => void run(() => api.updateTodo(t.id, { done: !t.done }))} />
      {editing?.id === t.id ? (
        <input
          className="todo-edit"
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
        <span className="todo-text" title="Double-click to edit" onDoubleClick={() => setEditing({ id: t.id, text: t.text })}>
          {t.text}
        </span>
      )}
      {!t.done && (
        <button className="small" title="Start an orchestrator session with this as its request" onClick={() => void start(t)}>
          Start
        </button>
      )}
      <button className="small" title="Delete" onClick={() => void run(() => api.removeTodo(t.id))}>×</button>
    </li>
  );

  return (
    <div className="pad todo-view">
      <h2>Todo</h2>
      <div className="todo-add">
        <input
          autoFocus
          placeholder="Add a todo and press Enter"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') add();
          }}
        />
        <button className="primary" disabled={!draft.trim()} onClick={add}>Add</button>
      </div>
      {!todos && <p className="muted">Loading…</p>}
      {todos && todos.length === 0 && <p className="muted">Nothing to do yet.</p>}
      <ul className="todo-list">{open.map(row)}</ul>
      {done.length > 0 && (
        <>
          <h3 className="muted">Done <span>{done.length}</span></h3>
          <ul className="todo-list">{done.map(row)}</ul>
        </>
      )}
    </div>
  );
}
