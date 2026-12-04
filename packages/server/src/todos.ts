import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Todo, UpdateTodoRequest } from '@steffe/shared';

import { DATA_DIR } from './dataDir.js';
import { writeFileAtomic } from './atomicWrite.js';

const FILE = join(DATA_DIR, 'todos.json');

/** Every project's todo list, in one file: ~/.steffe/todos.json. */
export class TodoStore {
  private todos: Todo[] = [];

  async load(): Promise<void> {
    try {
      this.todos = JSON.parse(await readFile(FILE, 'utf8')) as Todo[];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  private async save(): Promise<void> {
    await mkdir(DATA_DIR, { recursive: true });
    await writeFileAtomic(FILE, JSON.stringify(this.todos, null, 2));
  }

  /** A project's todos in the order they were added. */
  list(projectId: string): Todo[] {
    return this.todos.filter((t) => t.projectId === projectId);
  }

  async add(projectId: string, text: string): Promise<Todo> {
    const clean = text.trim();
    if (!clean) throw new Error('text is empty');
    const todo: Todo = { id: randomUUID(), projectId, text: clean, done: false, createdAt: new Date().toISOString() };
    this.todos.push(todo);
    await this.save();
    return todo;
  }

  async update(id: string, patch: UpdateTodoRequest): Promise<Todo | undefined> {
    const todo = this.todos.find((t) => t.id === id);
    if (!todo) return undefined;
    if (patch.text !== undefined) {
      const clean = patch.text.trim();
      if (!clean) throw new Error('text is empty');
      todo.text = clean;
    }
    if (patch.done !== undefined && patch.done !== todo.done) {
      todo.done = patch.done;
      if (patch.done) todo.doneAt = new Date().toISOString();
      else delete todo.doneAt;
    }
    await this.save();
    return todo;
  }

  async remove(id: string): Promise<boolean> {
    const before = this.todos.length;
    this.todos = this.todos.filter((t) => t.id !== id);
    if (this.todos.length === before) return false;
    await this.save();
    return true;
  }

  async removeProject(projectId: string): Promise<void> {
    if (!this.todos.some((t) => t.projectId === projectId)) return;
    this.todos = this.todos.filter((t) => t.projectId !== projectId);
    await this.save();
  }
}
