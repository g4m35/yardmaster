import { setTimeout as delay } from 'node:timers/promises';
import type { Client } from './api.ts';
import { HubUnreachable } from './machine-channel.ts';

/**
 * A joined computer's connection drops now and then: a relay update, a restarted hub, another Wi-Fi. The claim on a task
 * outlives that, so its calls wait for the connection to return instead of stopping an agent that is fine.
 */

/**
 * Calls that may be made twice when only the answer was lost. They read, or they say how things are now under the
 * claim's fence, so the second one changes nothing. The others (log lines, events) are not repeated once sent.
 */
const REPEATABLE: ReadonlySet<string> = new Set<keyof Client>(['worker.project', 'project.resolve', 'task.peek', 'task.get', 'task.context', 'task.update', 'task.touched', 'task.completeReport',
  'run.update', 'run.usage', 'run.utility', 'run.exit']);
const TRY_EVERY_MS = 500;

type Start = Parameters<Client['run.start']>[0];

/** Whether the hub may have acted on a call that failed this way. Null when the connection was not the problem. */
function lostCall(err: unknown): 'sent' | 'unsent' | null {
  if (err instanceof HubUnreachable) return err.sent ? 'sent' : 'unsent';
  return err instanceof DOMException && err.name === 'TimeoutError' ? 'sent' : null;
}

/** `waitUntil` is when the claim ends if the hub hears nothing: after that, another computer may have the task. */
export function patientClient(client: Client, waitUntil: () => number): Client {
  const call = async (name: keyof Client, params: unknown): Promise<unknown> => {
    let maybeDone = false;
    for (;;) {
      try { return await (client[name] as (p: unknown) => Promise<unknown>)(params); }
      catch (err) {
        const lost = lostCall(err);
        if (err instanceof HubUnreachable && err.away) throw err;
        if (!lost) {
          const applied = maybeDone && name === 'task.update' ? await appliedUpdate(client, params) : null;
          if (applied) return applied;
          throw err;
        }
        if (lost === 'sent' && name !== 'run.start' && !REPEATABLE.has(name)) throw err;
        maybeDone ||= lost === 'sent';
        if (Date.now() + TRY_EVERY_MS >= waitUntil()) throw err;
        await delay(TRY_EVERY_MS);
        if (!maybeDone || name !== 'run.start') continue;
        const started = await startedRun(client, params as Start).catch(() => null);
        if (started) return started;
      }
    }
  };
  return new Proxy(client, { get: (target, name: string) => (name === 'then' ? undefined : (params: unknown) => call(name as keyof typeof target, params)) });
}

/** A handover that arrived ends the claim, so repeating it is refused. The task then already says what was asked. */
async function appliedUpdate(client: Client, params: unknown) {
  const { id, patch, owner } = params as Parameters<Client['task.update']>[0];
  if (!patch.status) return null;
  const { task } = await client['task.get']({ id });
  return task.generation === owner?.generation && task.status === patch.status ? task : null;
}

/** The run that a lost answer named. Only this computer starts runs under its claim, and this one never launched anything. */
async function startedRun(client: Client, { taskId, machineId, owner, role = 'implement' }: Start): Promise<string | null> {
  const { runs } = await client['task.get']({ id: taskId });
  return runs.filter((run) => run.generation === owner?.generation && run.machine_id === machineId && run.role === role
    && run.status === 'running' && run.pid === null && run.phase === (role === 'review' ? 'review_wait' : 'prepare')).at(-1)?.id ?? null;
}
