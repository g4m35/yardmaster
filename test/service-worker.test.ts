import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { serviceWorkerSource } from '../src/service-worker.ts';

type Handler = (event: Record<string, unknown>) => void;

/** Runs the worker with a small cache storage and a network the test controls. */
function worker(source: string, stored: Record<string, Record<string, string>> = {}) {
  const caches = new Map(Object.entries(stored).map(([name, entries]) => [name, new Map(Object.entries(entries))]));
  const network = { answer: (): Response => new Response('fresh', { headers: { 'content-type': 'text/html' } }) as Response, asked: 0 };
  const handlers: Record<string, Handler> = {};
  const key = (request: string | Request) => new URL(typeof request === 'string' ? request : request.url, 'https://yard.example').pathname;
  const fetch = async () => { network.asked++; return network.answer(); };
  const open = async (name: string) => {
    const cache = caches.get(name) ?? new Map<string, string>();
    caches.set(name, cache);
    return {
      addAll: async (paths: string[]) => { for (const path of paths) { const res = await fetch(); if (!res.ok) throw new TypeError('refused'); cache.set(path, await res.text()); } },
      put: async (request: string | Request, res: Response) => { cache.set(key(request), await res.text()); },
      match: async (request: string | Request) => cache.has(key(request)) ? new Response(cache.get(key(request))) : undefined,
    };
  };
  const self = { location: new URL('https://yard.example/sw.js'), addEventListener: (type: string, handler: Handler) => { handlers[type] = handler; },
    skipWaiting: async () => undefined, clients: { claim: async () => undefined } };
  vm.runInNewContext(source, { self, URL, Promise, fetch, caches: { open, keys: async () => [...caches.keys()], delete: async (name: string) => caches.delete(name) } });
  const waited = async (type: string) => { let work: unknown; handlers[type]!({ waitUntil: (p: unknown) => { work = p; } }); await work; };
  const get = async (path: string, init: { mode?: string; method?: string } = {}) => {
    let answer: Promise<Response> | null = null;
    handlers.fetch!({ request: { url: 'https://yard.example' + path, method: init.method ?? 'GET', mode: init.mode ?? 'cors' }, respondWith: (p: Promise<Response>) => { answer = p; }, waitUntil: () => undefined });
    const res = await (answer as Promise<Response> | null);
    await new Promise((resolve) => setImmediate(resolve));
    return res;
  };
  return { caches, network, waited, get };
}

test('a new version removes the caches of earlier versions, the relay\'s first ones included', async () => {
  const source = serviceWorkerSource('0.14.0');
  assert.notEqual(source, serviceWorkerSource('0.14.1'));
  const w = worker(source, { 'ym-cloud-v1': { '/': 'old' }, 'yardmaster-shell-0.13.0': { '/': 'old' }, 'someone-else': {} });
  await w.waited('install');
  await w.waited('activate');
  assert.deepEqual([...w.caches.keys()].sort(), ['someone-else', 'yardmaster-shell-0.14.0']);
});

test('the page opens from the cache when the network is gone, and an error never replaces the good copy', async () => {
  const w = worker(serviceWorkerSource('1'));
  await w.waited('install');
  for (const answer of [() => new Response('down', { status: 503, headers: { 'content-type': 'text/html' } }), () => new Response('{}', { headers: { 'content-type': 'application/json' } })]) {
    w.network.answer = answer;
    await w.get('/', { mode: 'navigate' });
  }
  assert.equal(w.caches.get('yardmaster-shell-1')!.get('/'), 'fresh');
  w.network.answer = () => new Response('gone', { status: 500 });
  await w.get('/icon.svg');
  assert.equal(w.caches.get('yardmaster-shell-1')!.get('/icon.svg'), 'fresh');
  w.network.answer = () => { throw new TypeError('offline'); };
  assert.equal(await (await w.get('/', { mode: 'navigate' }))!.text(), 'fresh');
});

test('requests to the hub, and anything that is not the page itself, never touch the cache', async () => {
  const w = worker(serviceWorkerSource('1'));
  await w.waited('install');
  const before = JSON.stringify([...w.caches].map(([name, entries]) => [name, [...entries]]));
  for (const [path, init] of [['/api/rpc/board.status', { method: 'POST' }], ['/api/dashboard/session', {}], ['/api/stream', {}], ['/relay/hub/x', {}], ['/licenses', {}]] as const) {
    assert.equal(await w.get(path, init), null, path);
  }
  assert.equal(JSON.stringify([...w.caches].map(([name, entries]) => [name, [...entries]])), before);
});
