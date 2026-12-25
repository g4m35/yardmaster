import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// The Workers runtime module exists only on Cloudflare; the relay needs nothing from it but the base class.
const runtime = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }');
registerHooks({ resolve: (specifier, context, next) => specifier === 'cloudflare:workers' ? { url: runtime, shortCircuit: true } : next(specifier, context) });

function socket(authed: boolean) {
  const sent: Record<string, unknown>[] = [];
  return { sent, readyState: WebSocket.OPEN, deserializeAttachment: () => ({ authed, hubId: 'hub-fixture' }), send: (text: string) => { sent.push(JSON.parse(text)); } };
}

test('a socket that has not proven the hub secret never receives a browser request', async () => {
  const relay = '../relay/src/worker.ts';
  const { HubRelayDO } = await import(relay);
  const stranger = socket(false), hub = socket(true);
  const sockets = [stranger];
  const object = new HubRelayDO({ getWebSockets: () => sockets, storage: { get: async () => undefined } }, {});
  const pair = () => object.fetch(new Request('https://internal/forward', { method: 'POST', body: JSON.stringify({ type: 'pair', code: 'fixture-code' }) })) as Promise<Response>;

  assert.equal(((await (await pair()).json()) as { status: number }).status, 503, 'with only a stranger connected the hub is offline');
  assert.equal(((await (await object.fetch(new Request('https://internal/status'))).json()) as { online: boolean }).online, false);

  sockets.push(hub);
  const answer = pair();
  for (let i = 0; i < 100 && !hub.sent.length; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(hub.sent[0]?.code, 'fixture-code');
  await object.webSocketMessage(hub, JSON.stringify({ type: 'res', reqId: hub.sent[0]!.reqId, status: 200, body: { ok: true } }));
  assert.equal(((await (await answer).json()) as { status: number }).status, 200);
  assert.deepEqual(stranger.sent, []);
});
