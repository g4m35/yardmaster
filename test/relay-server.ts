import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { Duplex } from 'node:stream';
import { startRelay, type FakeSocket, type Relay } from './relay-harness.ts';

/** The in-memory relay behind a real port, so separate `ym` processes reach it with Node's own WebSocket. */
export async function serveRelay(): Promise<{ relay: Relay; url: string; close: () => Promise<void> }> {
  const relay = await startRelay();
  const toRequest = (req: { url?: string; method?: string; headers: NodeJS.Dict<string | string[]> }) => new Request(new URL(req.url ?? '/', url), {
    method: req.method, headers: Object.entries(req.headers).flatMap(([k, v]): [string, string][] => (typeof v === 'string' && !['connection'].includes(k) ? [[k, v]] : [])),
  });
  const server = createServer((req, res) => void relay.handle(toRequest(req)).then(async (answer) => {
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    res.end(Buffer.from(await answer.arrayBuffer()));
  }));
  const sockets = new Set<Duplex>();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    void relay.handle(toRequest(req)).then((answer) => {
      if (!answer.webSocket) { socket.end(`HTTP/1.1 ${answer.status} Refused\r\nConnection: close\r\n\r\n`); return; }
      const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      bridge(socket, answer.webSocket);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { relay, url, close: async () => { for (const s of sockets) s.destroy(); server.closeAllConnections(); await new Promise((r) => server.close(r)); } };
}

const TEXT = 1, BINARY = 2, CLOSE = 8, PING = 9, PONG = 10;

function frame(op: number, data: Buffer): Buffer {
  const head = data.length < 126 ? Buffer.from([0x80 | op, data.length]) : data.length < 65_536 ? Buffer.alloc(4) : Buffer.alloc(10);
  if (data.length >= 126) {
    head[0] = 0x80 | op;
    head[1] = data.length < 65_536 ? 126 : 127;
    if (data.length < 65_536) head.writeUInt16BE(data.length, 2); else head.writeBigUInt64BE(BigInt(data.length), 2);
  }
  return Buffer.concat([head, data]);
}

function bridge(socket: Duplex, end: FakeSocket): void {
  end.listen((data) => socket.write(typeof data === 'string' ? frame(TEXT, Buffer.from(data)) : frame(BINARY, Buffer.from(data))), (code, reason = '') => {
    const body = Buffer.alloc(2 + Buffer.byteLength(reason));
    body.writeUInt16BE(code === 1005 ? 1000 : code);
    body.write(reason, 2);
    socket.end(frame(CLOSE, body));
  });
  let buffer = Buffer.alloc(0), whole: Buffer[] = [], kind = 0;
  socket.on('close', () => end.close(1006));
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (buffer.length < 2) return;
      const short = buffer[1]! & 0x7f;
      const at = short === 126 ? 4 : short === 127 ? 10 : 2;
      if (buffer.length < at + 4) return;
      const length = short === 126 ? buffer.readUInt16BE(2) : short === 127 ? Number(buffer.readBigUInt64BE(2)) : short;
      if (buffer.length < at + 4 + length) return;
      const mask = buffer.subarray(at, at + 4), data = Buffer.from(buffer.subarray(at + 4, at + 4 + length));
      for (let i = 0; i < data.length; i++) data[i]! ^= mask[i & 3]!;
      const last = (buffer[0]! & 0x80) !== 0, op = buffer[0]! & 0x0f;
      buffer = buffer.subarray(at + 4 + length);
      if (op === CLOSE) { end.close(data.length >= 2 ? data.readUInt16BE(0) : 1005); socket.end(frame(CLOSE, data.subarray(0, 2))); return; }
      if (op === PING) { socket.write(frame(PONG, data)); continue; }
      if (op === PONG) continue;
      if (op) kind = op;
      whole.push(data);
      if (!last) continue;
      const message = Buffer.concat(whole);
      whole = [];
      try { end.send(kind === TEXT ? message.toString('utf8') : message); } catch { /* The relay closed it meanwhile. */ }
    }
  });
}
