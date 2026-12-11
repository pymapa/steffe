import { useEffect, useState } from 'react';
import type { CheckoutHead } from '@steffe/shared';
import { api } from './api';

const POLL_MS = 4000;

/** The branch checked out in the project's main checkout, kept current while the window is in use. */
export function useHead(projectId: string | null): CheckoutHead | null {
  const [head, setHead] = useState<CheckoutHead | null>(null);

  useEffect(() => {
    setHead(null);
    if (!projectId) return;
    let live = true;
    const load = () => {
      if (document.hidden) return;
      api.getHead(projectId).then((h) => live && setHead(h)).catch(() => {});
    };
    load();
    const timer = setInterval(load, POLL_MS);
    window.addEventListener('focus', load);
    document.addEventListener('visibilitychange', load);
    return () => {
      live = false;
      clearInterval(timer);
      window.removeEventListener('focus', load);
      document.removeEventListener('visibilitychange', load);
    };
  }, [projectId]);

  return head;
}
