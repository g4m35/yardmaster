import { useCallback, useState } from 'react';

export type ActionState = { status: 'idle' | 'pending' | 'done' } | { status: 'error'; error: string };

/** One foreground action's state, so its own button shows pending and done and its error appears beside it. */
export function useAction(): [ActionState, (work: () => Promise<unknown>) => Promise<boolean>, () => void] {
  const [state, setState] = useState<ActionState>({ status: 'idle' });
  const run = useCallback(async (work: () => Promise<unknown>) => {
    setState({ status: 'pending' });
    try { await work(); setState({ status: 'done' }); return true; }
    catch (e) { setState({ status: 'error', error: (e as Error).message }); return false; }
  }, []);
  const reset = useCallback(() => setState({ status: 'idle' }), []);
  return [state, run, reset];
}
