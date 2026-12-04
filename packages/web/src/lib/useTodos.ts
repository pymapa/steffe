import { useCallback, useEffect, useState } from 'react';
import type { Todo } from '@steffe/shared';
import { api } from './api';

/** The active project's todo list. */
export function useTodos(projectId: string | null) {
  const [todos, setTodos] = useState<Todo[] | null>(null);

  const reload = useCallback(async () => {
    if (!projectId) return;
    try {
      setTodos(await api.listTodos(projectId));
    } catch {
      setTodos([]);
    }
  }, [projectId]);

  useEffect(() => {
    setTodos(null);
    void reload();
  }, [reload]);

  return { todos, reload };
}
