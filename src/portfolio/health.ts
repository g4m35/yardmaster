import type { ProjectHealth } from '../portfolio-types.ts';

export interface HealthSignals {
  /** The latest default-branch build failed. */
  buildFailing: boolean;
  /** The latest production deployment failed. */
  productionFailed: boolean;
  chatsNeedYou: number;
  /** The soonest renewal of this project due today or within the next 3 days. */
  renewalSoon: { name: string; days: number } | null;
  /** Longest wait, in whole days, of a pull request still waiting on a review. */
  longestReviewWaitDays: number | null;
  /** Which signals answered: GitHub, Vercel, and chats matched to this project. */
  connected: { github: boolean; vercel: boolean; chats: boolean };
  /** Plain sentences for signals that are linked but could not be checked. */
  problems: string[];
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many.replace('{n}', String(n)));

function renewsIn(days: number): string {
  return days <= 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
}

/**
 * One label per project, decided by the first rule that applies:
 * a failing build, a failed live deployment or a chat waiting for an answer needs you; a renewal within 3 days or a
 * pull request waiting more than 3 days for review is at risk; anything connected with nothing wrong is on track;
 * with nothing connected the state is unknown.
 */
export function projectHealth(s: HealthSignals): { health: ProjectHealth; why: string } {
  if (s.buildFailing) return { health: 'needs_you', why: 'The latest build on the main branch failed.' };
  if (s.productionFailed) return { health: 'needs_you', why: 'The latest live deployment failed.' };
  if (s.chatsNeedYou > 0) return { health: 'needs_you', why: plural(s.chatsNeedYou, 'A chat is waiting for your answer.', '{n} chats are waiting for your answer.') };
  if (s.renewalSoon && s.renewalSoon.days >= 0 && s.renewalSoon.days <= 3) {
    return { health: 'at_risk', why: `"${s.renewalSoon.name}" renews ${renewsIn(s.renewalSoon.days)}.` };
  }
  if (s.longestReviewWaitDays !== null && s.longestReviewWaitDays > 3) {
    return { health: 'at_risk', why: `A pull request has waited ${s.longestReviewWaitDays} days for a review.` };
  }
  if (s.connected.github || s.connected.vercel || s.connected.chats) {
    return { health: 'on_track', why: s.problems.length ? `Nothing needs you in what could be checked. ${s.problems.join(' ')}` : 'Nothing needs you right now.' };
  }
  return { health: 'unknown', why: s.problems.length ? s.problems.join(' ') : 'Nothing is connected for this project yet.' };
}
