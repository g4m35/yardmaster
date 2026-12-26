import { MAX_PLAIN, type SecureLink } from './noise.ts';

/**
 * Many requests over one sealed connection. A message holds one or more frames: a type (1 byte), a stream number (4),
 * a length (2) and the content. Whoever receives a body says how much it has used, so at most WINDOW bytes of one body
 * are ever on the way or waiting, however slow the reader is.
 */
export const WINDOW = 1024 * 1024;
/** More open requests than this from one machine is a mistake or an attack. */
export const MAX_STREAMS = 16;
const HEADER = 7;
const MAX_FRAME = MAX_PLAIN - HEADER;
const CREDIT_STEP = WINDOW / 4;
/** Body parts shorter than this are copied together. A longer one keeps at most twice its size in memory. */
const BLOCK = 32 * 1024;
/** What may still arrive for a request that ended here first, counting every frame as at least this many bytes. */
const LATE_ALLOWED = 2 * WINDOW;
const LATE_FRAME = 256;
/** Small frames wait this long for company: one message wakes a sleeping relay, and so do ten. */
const GATHER_MS = 3;
/** Answers to requests that came together are ready within this long of each other. */
const GATHER_ANSWERS_MS = 25;

const OPEN = 1, HEAD = 2, DATA = 3, END = 4, CREDIT = 5, RESET = 6, NUDGE = 7;

export interface MuxDeps {
  link: SecureLink;
  send: (sealed: Buffer<ArrayBuffer>) => void;
  /** The connection broke a rule and must be closed. */
  fail: (reason: string) => void;
  /** Set on the hub only: a machine never answers requests. */
  onRequest?: (stream: MuxStream, head: unknown) => void;
  /** Set on the machine only. */
  onNudge?: (nudge: unknown) => void;
}

/**
 * Body parts waiting for their reader. The window counts bytes, so small parts are copied together: kept as they came,
 * one byte would hold on to the whole message it arrived in, and a million of them would be a very long list.
 */
class Parts {
  private readonly blocks: { bytes: Buffer; used: number }[] = [];

  get empty(): boolean { return !this.blocks.length; }

  push(part: Buffer): void {
    if (part.length >= BLOCK) { this.blocks.push({ bytes: part, used: part.length }); return; }
    let last = this.blocks.at(-1);
    if (!last || last.bytes.length - last.used < part.length) {
      last = { bytes: Buffer.allocUnsafeSlow(Math.min(BLOCK, Math.max(1024, part.length, (last?.bytes.length ?? 0) * 2))), used: 0 };
      this.blocks.push(last);
    }
    last.bytes.set(part, last.used);
    last.used += part.length;
  }

  take(): Buffer { const { bytes, used } = this.blocks.shift()!; return bytes.subarray(0, used); }
  clear(): void { this.blocks.length = 0; }
}

/** One request and its answer, seen from either side. */
export class MuxStream {
  readonly id: number;
  /** What the other side said before the body: the answer's status and headers. */
  readonly head: Promise<unknown>;
  private readonly mux: Mux;
  private giveHead!: (head: unknown) => void;
  private refuseHead!: (err: Error) => void;
  private sendable = WINDOW;
  private expected = WINDOW;
  private used = 0;
  private readonly arrived = new Parts();
  private wakeReader: (() => void) | null = null;
  private wakeWriter: (() => void) | null = null;
  private failure: Error | null = null;
  private sentEnd = false;
  private gotEnd = false;
  /** The other side has all it wants and answered; what is still to send no longer matters. */
  private unwanted = false;
  onReset: ((reason: string) => void) | null = null;
  /** Nothing more will be sent or received on it, whether or not its body was read. */
  onOver: (() => void) | null = null;

  constructor(mux: Mux, id: number) {
    this.mux = mux;
    this.id = id;
    this.head = new Promise((resolve, reject) => { this.giveHead = resolve; this.refuseHead = reject; });
    // Whoever asked may have given up already.
    this.head.catch(() => undefined);
  }

  answer(head: object): void { if (!this.failure) this.mux.queue(HEAD, this.id, Buffer.from(JSON.stringify(head))); }

  /** Resolves once all of it is on its way, which waits for the other side to use what it already has. */
  async write(chunk: Uint8Array): Promise<void> {
    let rest = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    while (rest.length && !this.unwanted) {
      if (this.failure) throw this.failure;
      if (this.sentEnd) throw new Error('This request already ended.');
      if (!this.sendable) { await new Promise<void>((resolve) => { this.wakeWriter = resolve; }); continue; }
      const part = rest.subarray(0, Math.min(this.sendable, MAX_FRAME));
      this.sendable -= part.length;
      rest = rest.subarray(part.length);
      this.mux.queue(DATA, this.id, part);
    }
  }

  end(): void {
    if (this.sentEnd || this.failure || this.unwanted) return;
    this.sentEnd = true;
    this.mux.queue(END, this.id);
    this.finish();
  }

  /** The next part of the body, or null at its proper end. A connection that closes early is an error, never an end. */
  async read(): Promise<Buffer | null> {
    while (this.arrived.empty) {
      if (this.failure) throw this.failure;
      if (this.gotEnd) return null;
      await new Promise<void>((resolve) => { this.wakeReader = resolve; });
    }
    const part = this.arrived.take();
    this.used += part.length;
    if (this.used >= CREDIT_STEP && !this.gotEnd && !this.failure) {
      const amount = Buffer.alloc(4);
      amount.writeUInt32BE(this.used);
      this.expected += this.used;
      this.used = 0;
      this.mux.queue(CREDIT, this.id, amount);
    }
    return part;
  }

  /** Gives up on both directions and tells the other side. */
  reset(reason: string): void {
    if (this.failure || (this.sentEnd && this.gotEnd)) return;
    this.mux.queue(RESET, this.id, Buffer.from(reason.slice(0, 300)));
    this.fail(new Error(reason));
  }

  /** The other side's view, called by the mux. */
  receive(type: number, content: Buffer): void {
    if (this.failure) return;
    switch (type) {
      case HEAD: return this.giveHead(JSON.parse(content.toString('utf8')));
      case DATA:
        // An empty part costs no credit, so it could be repeated without end.
        if (!content.length) throw new Error('An empty body part.');
        if (this.gotEnd || content.length > this.expected) throw new Error('More data than allowed.');
        this.expected -= content.length;
        this.arrived.push(content);
        return this.wake('reader');
      case END:
        this.gotEnd = true;
        this.wake('reader');
        return this.finish();
      case CREDIT:
        this.sendable += content.readUInt32BE();
        if (this.sendable > WINDOW) throw new Error('More credit than data.');
        return this.wake('writer');
      case RESET:
        // The hub answered before it had the whole request. A machine that resets has given up, however much it sent.
        if (this.gotEnd && !this.mux.serves) {
          this.unwanted = true;
          this.wake('writer');
          return this.over(LATE_FRAME);
        }
        return this.fail(new Error(content.toString('utf8') || 'The other side gave up on this request.'), true);
      default: throw new Error('Unknown frame.');
    }
  }

  fail(err: Error, told = false): void {
    if (this.failure || (this.sentEnd && this.gotEnd)) return;
    this.failure = err;
    this.arrived.clear();
    this.refuseHead(err);
    this.wake('reader');
    this.wake('writer');
    this.over(LATE_ALLOWED);
    if (told) this.onReset?.(err.message);
  }

  private finish(): void {
    if (!this.sentEnd || !this.gotEnd) return;
    this.refuseHead(new Error('The hub ended the request without an answer.'));
    this.over(LATE_FRAME);
  }

  private over(late: number): void {
    this.mux.forget(this.id, late);
    this.onOver?.();
    this.onOver = null;
  }

  private wake(who: 'reader' | 'writer'): void {
    const waiting = who === 'reader' ? this.wakeReader : this.wakeWriter;
    if (who === 'reader') this.wakeReader = null; else this.wakeWriter = null;
    waiting?.();
  }
}

export class Mux {
  private readonly deps: MuxDeps;
  private readonly streams = new Map<number, MuxStream>();
  private lastId = 0;
  private outbox: Buffer[] = [];
  private outboxBytes = 0;
  private timer: NodeJS.Timeout | null = null;
  private closed: Error | null = null;
  /** Bytes that may still arrive for requests that are over. */
  private late = LATE_ALLOWED;

  constructor(deps: MuxDeps) { this.deps = deps; }

  get open(): number { return this.streams.size; }
  /** Whether this is the side that answers. */
  get serves(): boolean { return this.deps.onRequest !== undefined; }

  /** Starts a request. Only the machine does this. */
  request(head: object): MuxStream {
    if (this.closed) throw this.closed;
    const stream = new MuxStream(this, ++this.lastId);
    this.streams.set(stream.id, stream);
    this.queue(OPEN, stream.id, Buffer.from(JSON.stringify(head)));
    return stream;
  }

  nudge(nudge: object): void { this.queue(NUDGE, 0, Buffer.from(JSON.stringify(nudge))); }

  forget(id: number, late: number): void { if (this.streams.delete(id)) this.late += late; }

  queue(type: number, stream: number, content: Uint8Array = Buffer.alloc(0)): void {
    if (this.closed) return;
    if (content.length > MAX_FRAME) throw new Error('A frame is too long.');
    const frame = Buffer.allocUnsafe(HEADER + content.length);
    frame.writeUInt8(type, 0);
    frame.writeUInt32BE(stream, 1);
    frame.writeUInt16BE(content.length, 5);
    frame.set(content, HEADER);
    if (this.outboxBytes + frame.length > MAX_PLAIN) this.flush();
    this.outbox.push(frame);
    this.outboxBytes += frame.length;
    this.timer ??= setTimeout(() => this.flush(), this.serves && this.streams.size > 1 ? GATHER_ANSWERS_MS : GATHER_MS);
  }

  /** Sends what is waiting for company now. */
  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.outbox.length || this.closed) return;
    const message = Buffer.concat(this.outbox);
    this.outbox = [];
    this.outboxBytes = 0;
    this.deps.send(this.deps.link.seal(message));
  }

  /** Any message that does not open, or does not make sense, ends the whole connection. */
  receive(sealed: Uint8Array): void {
    if (this.closed) return;
    try {
      const message = this.deps.link.open(sealed);
      if (!message.length) throw new Error('An empty message.');
      for (let at = 0; at < message.length;) {
        if (message.length - at < HEADER) throw new Error('A frame is cut short.');
        const end = at + HEADER + message.readUInt16BE(at + 5);
        if (end > message.length) throw new Error('A frame is cut short.');
        this.handle(message.readUInt8(at), message.readUInt32BE(at + 1), message.subarray(at + HEADER, end));
        at = end;
      }
    } catch (err) {
      this.deps.fail((err as Error).message);
    }
  }

  private handle(type: number, id: number, content: Buffer): void {
    if (type === NUDGE) {
      if (!this.deps.onNudge) throw new Error('Only the hub nudges.');
      return this.deps.onNudge(JSON.parse(content.toString('utf8')));
    }
    if (type === OPEN) return this.accept(id, content);
    const stream = this.streams.get(id);
    if (stream) return stream.receive(type, content);
    // Both sides can end a request at the same moment, so late frames for an old one are normal.
    if (id > this.lastId || id === 0) throw new Error('A frame for a request that never started.');
    this.late -= Math.max(LATE_FRAME, content.length);
    if (this.late < 0) throw new Error('Too much for requests that are over.');
  }

  private accept(id: number, content: Buffer): void {
    if (!this.deps.onRequest) throw new Error('Only a machine asks.');
    if (id !== this.lastId + 1) throw new Error('Request numbers must count up.');
    this.lastId = id;
    const head = JSON.parse(content.toString('utf8')) as unknown;
    const stream = new MuxStream(this, id);
    if (this.streams.size >= MAX_STREAMS) return stream.reset('Too many requests at once.');
    this.streams.set(id, stream);
    this.deps.onRequest(stream, head);
  }

  /** Ends every open request with this error. */
  close(err: Error): void {
    if (this.closed) return;
    this.closed = err;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.outbox = [];
    for (const stream of [...this.streams.values()]) stream.fail(err, true);
    this.streams.clear();
  }
}
