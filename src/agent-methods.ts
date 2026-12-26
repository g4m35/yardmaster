import { boardText, type HubHooks, type Methods } from './api.ts';
import type { Coordinator } from './coordinator.ts';
import { addLesson } from './lessons.ts';
import type { WorkerIdentity } from './pairing.ts';
import { needsNoOwner } from './placement.ts';
import type { Task } from './types.ts';

export interface UploadedHandoff { sessionId: string; taskId: string; generation?: number; branch: string; head?: string; summary: string; outcome: 'done' | 'failed' }

/**
 * The method table for one request of an agent on a joined computer, after src/agent-access.ts allowed it. What it adds
 * is marked with its computer here, from its credential and never from the request, because that decides where the words
 * may be carried out.
 */
export function agentMethods(base: Methods, coord: Coordinator, who: WorkerIdentity, hooks: Pick<HubHooks, 'supervisor'> & { submitUploaded: (p: UploadedHandoff) => Promise<Task> }): Methods {
  const with_ = <K extends keyof Methods>(name: K, fn: Methods[K]['fn']): Pick<Methods, K> => ({ [name]: { schema: base[name].schema, fn } }) as unknown as Pick<Methods, K>;
  return {
    ...base,
    ...with_('session.register', (p) => {
      coord.touchMachine(who.machineId);
      return base['session.register'].fn(p) as string;
    }),
    ...with_('project.resolve', async (p) => ({ ...await base['project.resolve'].fn(p), root: '' })),
    ...with_('board.text', () => boardText(coord, who.projectId, hooks.supervisor, { forMachine: who.machineId })),
    ...with_('task.add', (p) => coord.addTasks(who.projectId, p.tasks, p.createdBy, { origin: who.machineId })),
    ...with_('session.claim', (p) => coord.claimForSession(p.sessionId, who.projectId, p.taskId, { forMachine: who.machineId })),
    // Notes reach the task they are for, and are not kept as the owner's own advice for every later task. A retry on
    // another computer asks the owner again, who may have stopped the task there.
    ...with_('task.control', (p) => coord.control(p.id, p.action, p.by, p.note, { learn: false, askPlace: !needsNoOwner(coord, coord.getTask(p.id)!, who.machineId) })),
    ...with_('msg.send', (p) => coord.sendMessage(who.projectId, p.from, p.to, p.body, p.taskId, who.machineId)),
    ...with_('lesson.add', (p) => addLesson(coord, who.projectId, p.text, 'agent', p.files, p.taskId ?? null, who.machineId)),
    ...with_('session.finish', (p) => (p.branch ? hooks.submitUploaded({ ...p, branch: p.branch }) : base['session.finish'].fn(p) as Task)),
  };
}
