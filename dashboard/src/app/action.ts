import { useCallback, useRef, useState } from 'react';

export type ActionState = { status: 'idle' | 'pending' | 'done' } | { status: 'error'; error: string };

/**
 * One foreground action's state, so its own button shows pending and done and its error appears beside it. When the
 * action is started again before the first one finished (two buttons can share it), only the latest start reports.
 */
export function useAction(): [ActionState, (work: () => Promise<unknown>) => Promise<boolean>, () => void] {
  const [state, setState] = useState<ActionState>({ status: 'idle' });
  const latest = useRef(0);
  const run = useCallback(async (work: () => Promise<unknown>) => {
    const started = ++latest.current;
    setState({ status: 'pending' });
    try {
      await work();
      if (started === latest.current) setState({ status: 'done' });
      return true;
    } catch (e) {
      if (started === latest.current) setState({ status: 'error', error: (e as Error).message });
      return false;
    }
  }, []);
  const reset = useCallback(() => { ++latest.current; setState({ status: 'idle' }); }, []);
  return [state, run, reset];
}
