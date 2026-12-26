import type { ServerResponse } from 'node:http';
import type { YardEvent } from './types.ts';
import type { StatementSync } from 'node:sqlite';
import type { Db } from './db.ts';

interface Client {
  res: ServerResponse;
  last: number;
  blocked: boolean;
  refreshedAt: number;
  active?: () => boolean;
  close(): void;
}

type EventRow = Omit<YardEvent, 'data'> & { data: string | null };

/** What a page behind the relay is sent: enough to update the feed and the running tasks without another request. */
export interface RelayBatch {
  events: Omit<YardEvent, 'data'>[];
  activity: { id: string; text: string }[];
  refresh: boolean;
}

const REFRESH_EVERY_MS = 30_000;
const RELAY_EVENTS = 100;

/**
 * The hub's changes since the last batch, for pages behind the relay. An agent's latest activity is not an event, so it
 * is compared with what was sent before; machine and session records change without either, so a refresh is due every
 * 30 seconds, as on the hub's own stream.
 */
export class RelayFeed {
  private last = 0;
  private refreshedAt = 0;
  private sent = new Map<string, string>();
  private readonly events: StatementSync;
  private readonly latest: StatementSync;
  private readonly working: StatementSync;

  constructor(db: Db) {
    this.events = db.prepare(`SELECT id, project_id, task_id, level, kind, message, ts FROM events WHERE id > ? ORDER BY id ASC LIMIT ${RELAY_EVENTS}`);
    this.latest = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events');
    // The same run the board shows: a task's latest one that writes code.
    this.working = db.prepare(`SELECT t.id AS id, (SELECT r.last_activity FROM runs r WHERE r.task_id = t.id AND r.role = 'implement'
      ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1) AS text FROM tasks t WHERE t.status = 'running'`);
  }

  /** Starts at the present: a page reads its own history when it opens. */
  start(): void {
    this.last = Number(this.latest.get()!.id);
    this.sent.clear();
    this.refreshedAt = Date.now();
  }

  next(): RelayBatch | null {
    const events = this.events.all(this.last) as unknown as RelayBatch['events'];
    if (events.length) this.last = events[events.length - 1]!.id;
    const working = new Map((this.working.all() as { id: string; text: string | null }[]).flatMap(({ id, text }) => text ? [[id, text] as const] : []));
    const activity = [...working].filter(([id, text]) => this.sent.get(id) !== text).map(([id, text]) => ({ id, text }));
    this.sent = working;
    const refresh = Date.now() - this.refreshedAt >= REFRESH_EVERY_MS;
    if (refresh) this.refreshedAt = Date.now();
    return events.length || activity.length || refresh ? { events, activity, refresh } : null;
  }
}

export class EventStream {
  private readonly clients = new Set<Client>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  private readonly events: StatementSync;
  private readonly latest: StatementSync;

  constructor(db: Db) {
    // eventsSince returns the newest page for the feed; stream replay needs the oldest unread page.
    this.events = db.prepare('SELECT * FROM events WHERE id > ? ORDER BY id ASC LIMIT 200');
    this.latest = db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM events');
  }

  connect(res: ServerResponse, after: number, active?: () => boolean): void {
    if (this.stopped) { res.writeHead(503); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    const drain = () => { client.blocked = false; };
    const client: Client = { res, last: after || Number(this.latest.get()!.id), blocked: false, refreshedAt: Date.now(), active, close: () => {
      this.clients.delete(client);
      res.off('drain', drain);
      res.off('close', client.close);
      if (!this.clients.size && this.timer) { clearInterval(this.timer); this.timer = null; }
    } };
    this.clients.add(client);
    res.on('close', client.close);
    res.on('drain', drain);
    client.blocked = !res.write(`event: hello\ndata: ${JSON.stringify({ last: client.last })}\n\n`);
    this.timer ??= setInterval(() => this.poll(), 700);
  }

  private poll(): void {
    for (const client of this.clients) {
      if (!client.active || client.active()) continue;
      client.close();
      if (client.blocked) client.res.destroy();
      else client.res.end('event: session-ended\ndata: {}\n\n');
    }
    const ready = [...this.clients].filter(client => !client.blocked && !client.res.destroyed);
    if (!ready.length) return;
    // Live clients share a frontier; each older cursor gets a bounded catch-up read without holding it up.
    const groups = new Map<number, Client[]>();
    for (const client of ready) {
      const group = groups.get(client.last) ?? [];
      group.push(client); groups.set(client.last, group);
    }
    for (const [after, clients] of [...groups].sort(([a], [b]) => b - a)) {
      const rows = this.events.all(after) as unknown as EventRow[];
      const events = rows.map(row => ({ ...row, data: row.data ? JSON.parse(row.data) : null }));
      const batch = events.length ? `data: ${JSON.stringify(events)}\n\n` : ': keepalive\n\n';
      for (const client of clients) {
        if (events.length) client.last = events[events.length - 1]!.id;
        let frame = batch;
        // Machine/session records and time-based freshness can change without durable events.
        if (Date.now() - client.refreshedAt >= REFRESH_EVERY_MS) {
          frame += 'event: refresh\ndata: {}\n\n';
          client.refreshedAt = Date.now();
        }
        client.blocked = !client.res.write(frame);
      }
    }
  }

  close(): void {
    this.stopped = true;
    for (const client of this.clients) { client.close(); client.res.end(); }
  }
}
