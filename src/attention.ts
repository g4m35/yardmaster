import type { Task } from './types.ts';

/**
 * Why a task waits on the owner. Shared by the board (src/api.ts) and the Features view (src/features.ts), so the two
 * can never disagree about what is waiting and why.
 */

/** What the owner is being asked to do: 'place' is whether a task from a joined computer may run on another one. Clients choose the main action from this instead of parsing the sentence. */
export type AttentionKind = 'approval' | 'question' | 'stuck' | 'scope' | 'failure' | 'other' | 'place';

export const ASKED = /^The (?:coding )?agent stopped to ask a question: "([\s\S]*)"\.(?: Answer it by adding details| Reply below to continue\.)/;
const STUCK = /^(?:The (?:coding )?agent ran longer than the|The (?:coding )?agent reached the \d+-minute time limit|The (?:coding )?agent has been silent for|The (?:coding )?agent stopped responding for)/;
export const SCOPE_OUTSIDE = /Changed files outside its (?:declared scope|allowed list)/;

type AttentionFacts = Pick<Task, 'status' | 'attention' | 'last_error' | 'error_fp'> & { place_pending?: boolean | number };

export function attentionKind(t: AttentionFacts): AttentionKind {
  if (t.place_pending) return 'place';
  if (t.status === 'ready') return 'approval';
  const why = t.attention ?? t.last_error ?? '';
  if (ASKED.test(why)) return 'question';
  if (t.error_fp?.startsWith('stuck:') || STUCK.test(why)) return 'stuck';
  if (SCOPE_OUTSIDE.test(t.last_error ?? '') || SCOPE_OUTSIDE.test(why)) return 'scope';
  if (t.status === 'failed' || t.error_fp || t.last_error) return 'failure';
  return 'other';
}

/** A finished attempt waits for the owner's OK before it is added to the project. */
export function needsApproval(t: Pick<Task, 'status' | 'attention'>): boolean {
  return t.status === 'ready' && !!t.attention;
}

/** True while the task waits on the owner: approval, or a stop only the owner can resolve. */
export function waitsOnOwner(t: Pick<Task, 'status' | 'attention'>): boolean {
  return t.status === 'needs_human' || t.status === 'failed' || needsApproval(t);
}

/** The same rule as waitsOnOwner, for SQL over the tasks table. */
export const WAITS_ON_OWNER_SQL = "(status IN ('needs_human', 'failed') OR (status = 'ready' AND attention IS NOT NULL))";

/** The reason in the task's own words, and the agent's question when it stopped to ask one. */
export function attentionReason(t: AttentionFacts): { why: string; question: string | null } {
  const why = t.attention ?? t.last_error ?? 'Needs a decision';
  return { why, question: ASKED.exec(why)?.[1] ?? null };
}
