import type { ProjectHealth } from '../portfolio-types.ts';

export interface HealthSignals {
  /** Features of this project, when Yardmaster manages it, that wait for the owner or are stuck: the Features view's needs-you set. */
  featuresWaiting: number;
  /** The latest default-branch build failed. */
  buildFailing: boolean;
  /**
   * The latest production deployment failed. `environment` names it when the record came from GitHub, where a project
   * can have several production environments; null for Vercel, whose production is one.
   */
  productionFailed: { environment: string | null } | null;
  /**
   * The production deployment that decides is in a state Yardmaster does not recognize. Unknown is never healthy, so this
   * puts the project at risk. A deployment that never finished is not unknown here: it says nothing about the live site.
   */
  productionUnknown: { environment: string | null; providerState: string } | null;
  chatsNeedYou: number;
  /** The soonest renewal of this project due today or within the next 3 days. */
  renewalSoon: { name: string; days: number } | null;
  /** The longest overdue renewal of this project: its due date has passed and it was not rolled forward. */
  renewalOverdue: { name: string; daysAgo: number } | null;
  /** Longest wait, in whole days, of a pull request still waiting on a review. */
  longestReviewWaitDays: number | null;
  /** Which signals answered: GitHub, deployments (from Vercel or GitHub), chats matched to this project, and the project's own renewals. */
  connected: { github: boolean; deployments: boolean; chats: boolean; renewals: boolean };
  /** Plain sentences for signals that are linked but could not be checked. */
  problems: string[];
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many.replace('{n}', String(n)));

function renewsIn(days: number): string {
  return days <= 0 ? 'today' : days === 1 ? 'tomorrow' : `in ${days} days`;
}

/**
 * One label per project, decided by the first rule that applies:
 * Yardmaster's own work waiting for the owner, a failing build, a failed production deployment, a chat waiting for an
 * answer or an overdue renewal needs you; a production deployment in a state Yardmaster does not recognize, a renewal
 * within 3 days or a pull request waiting more than 3 days for review is at risk; anything connected with nothing wrong
 * is on track. A project whose only signal is its renewals, none due soon, says so and stays unknown, like a project with
 * nothing connected: nothing tells how the project itself is doing.
 */
export function projectHealth(s: HealthSignals): { health: ProjectHealth; why: string } {
  if (s.featuresWaiting > 0) {
    return { health: 'needs_you', why: plural(s.featuresWaiting, '1 feature is waiting for you.', '{n} features are waiting for you.') };
  }
  if (s.buildFailing) return { health: 'needs_you', why: 'The latest build on the main branch failed.' };
  if (s.productionFailed) {
    const env = s.productionFailed.environment;
    return { health: 'needs_you', why: env ? `The latest deployment to ${env} failed.` : 'The latest live deployment failed.' };
  }
  if (s.chatsNeedYou > 0) return { health: 'needs_you', why: plural(s.chatsNeedYou, 'A chat is waiting for your answer.', '{n} chats are waiting for your answer.') };
  if (s.renewalOverdue) {
    const ago = s.renewalOverdue.daysAgo;
    return { health: 'needs_you', why: `"${s.renewalOverdue.name}" was due ${ago <= 1 ? 'yesterday' : `${ago} days ago`}.` };
  }
  if (s.productionUnknown) {
    const { environment, providerState } = s.productionUnknown;
    return { health: 'at_risk', why: `Yardmaster does not recognize the state of the latest deployment${environment ? ` to ${environment}` : ''} (${providerState}).` };
  }
  if (s.renewalSoon && s.renewalSoon.days >= 0 && s.renewalSoon.days <= 3) {
    return { health: 'at_risk', why: `"${s.renewalSoon.name}" renews ${renewsIn(s.renewalSoon.days)}.` };
  }
  if (s.longestReviewWaitDays !== null && s.longestReviewWaitDays > 3) {
    return { health: 'at_risk', why: `A pull request has waited ${s.longestReviewWaitDays} days for a review.` };
  }
  if (s.connected.github || s.connected.deployments || s.connected.chats) {
    return { health: 'on_track', why: s.problems.length ? `Nothing needs you in what could be checked. ${s.problems.join(' ')}` : 'Nothing needs you right now.' };
  }
  if (s.connected.renewals) return { health: 'unknown', why: ['Nothing due soon.', ...(s.problems.length ? s.problems : ['Nothing else is connected.'])].join(' ') };
  return { health: 'unknown', why: s.problems.length ? s.problems.join(' ') : 'Nothing is connected for this project yet.' };
}
