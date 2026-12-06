import type { ReactNode } from 'react';
import { Accordion } from '@/components/arc/accordion/accordion';

/**
 * Technical words (an error code, a setting's name) folded away under "Details", so the plain sentence above stays the
 * thing the owner reads first and the exact text is one press away for anyone who needs it.
 */
export function Details({ children }: { children: ReactNode }) {
  return <Accordion defaultOpen={-1} items={[{ title: 'Details', content: children }]} />;
}
