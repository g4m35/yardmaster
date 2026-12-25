import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answerHello, generateKey, NoiseInitiator, privateKeyFrom, publicBytes } from '../src/noise.ts';

const hex = (s: string) => Buffer.from(s, 'hex');

/** Noise_NK_25519_AESGCM_SHA256 from the published cacophony vectors (haskell-cryptography/cacophony, vectors/cacophony.txt). */
const VECTOR = {
  prologue: '4a6f686e2047616c74',
  initEphemeral: '893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a',
  remoteStatic: '31e0303fd6418d2f8c0e78b91f22e8caed0fbe48656dcf4767e4834f701b8f62',
  respStatic: '4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893',
  respEphemeral: 'bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b',
  handshakeHash: 'f8a87aa8add4fea6e33365b89637486c2f6564546ce29d1df9ce9abf78c507d7',
  messages: [
    ['4c756477696720766f6e204d69736573', 'ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c794475ab4d66d222457dd414bc5f296bc7b4078cc7d72af5192628b68bca7d28844b'],
    ['4d757272617920526f746862617264', '95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f14480884303c7d89310502baa8299520ba451624c3c0492e2698f8d457c32400b91fd8a'],
    ['462e20412e20486179656b', '304f70c37c93573099228016d54cb15213af94eb598d1b17df1153'],
    ['4361726c204d656e676572', 'a1bf6c954529f29b31d8ae9f67d2c18dbd332aa1a0918690c6d80b'],
    ['4a65616e2d426170746973746520536179', '2e8f3e51888360b2b2d83a64dde9943c7dd3c5e84ac7c4b4e2d5cfc025b6c854d3'],
    ['457567656e2042f6686d20766f6e2042617765726b', '8498bf41212a8b87c9eeb408274c75b3558fd0530865b5a7932d4b3af812d85b3df27e6f33'],
  ] as [string, string][],
};

test('the handshake and every message match the published Noise NK vector', () => {
  const m = VECTOR.messages;
  const hub = privateKeyFrom(hex(VECTOR.respStatic));
  assert.equal(publicBytes(hub).toString('hex'), VECTOR.remoteStatic);
  const machine = new NoiseInitiator(hex(VECTOR.remoteStatic), hex(VECTOR.prologue), { ephemeral: privateKeyFrom(hex(VECTOR.initEphemeral)), payload: hex(m[0]![0]) });
  assert.equal(machine.hello.toString('hex'), m[0]![1]);
  const answer = answerHello(hub, hex(VECTOR.prologue), machine.hello, { ephemeral: privateKeyFrom(hex(VECTOR.respEphemeral)), payload: hex(m[1]![0]) });
  assert.equal(answer.payload.toString('hex'), m[0]![0]);
  assert.equal(answer.reply.toString('hex'), m[1]![1]);
  const done = machine.finish(answer.reply);
  assert.equal(done.payload.toString('hex'), m[1]![0]);
  assert.equal(answer.link.transcript.toString('hex'), VECTOR.handshakeHash);
  assert.equal(done.link.transcript.toString('hex'), VECTOR.handshakeHash);
  for (const [i, [plain, sealed]] of m.slice(2).entries()) {
    const [from, to] = i % 2 ? [answer.link, done.link] : [done.link, answer.link];
    assert.equal(from.seal(hex(plain)).toString('hex'), sealed);
    assert.equal(to.open(hex(sealed)).toString('hex'), plain);
  }
});

function links(prologue = 'yardmaster hub-1') {
  const hub = generateKey();
  const machine = new NoiseInitiator(publicBytes(hub), Buffer.from(prologue));
  const answer = answerHello(hub, Buffer.from(prologue), machine.hello);
  return { machine: machine.finish(answer.reply).link, hub: answer.link };
}

test('a changed, replayed, reordered, missing or cut message is refused, and so is everything after it', () => {
  const attacks: Record<string, (sent: Buffer[]) => Buffer> = {
    changed: ([a]) => { const b = Buffer.from(a!); b[3]! ^= 1; return b; },
    'cut short': ([a]) => a!.subarray(0, -1),
    empty: () => Buffer.alloc(0),
    'out of order': ([, b]) => b!,
    'sent back to its sender': ([, , own]) => own!,
  };
  for (const [name, attack] of Object.entries(attacks)) {
    const l = links();
    const sent = [l.machine.seal(Buffer.from('one')), l.machine.seal(Buffer.from('two')), l.hub.seal(Buffer.from('own'))];
    assert.throws(() => l.hub.open(attack(sent)), name);
    assert.throws(() => l.hub.open(sent[0]!), `${name}: a link never recovers`);
  }
  const l = links();
  const one = l.machine.seal(Buffer.from('one'));
  assert.equal(l.hub.open(one).toString(), 'one');
  assert.throws(() => l.hub.open(one), 'replayed');
});

test('another hub key, another hub id and a tampered answer all end the handshake', () => {
  const hub = generateKey(), other = generateKey();
  const hello = (key: Buffer, prologue: string) => new NoiseInitiator(key, Buffer.from(prologue));
  assert.throws(() => answerHello(hub, Buffer.from('hub-1'), hello(publicBytes(other), 'hub-1').hello), 'the wrong hub cannot read the first message');
  assert.throws(() => answerHello(hub, Buffer.from('hub-1'), hello(publicBytes(hub), 'hub-2').hello), 'the hub id is part of the handshake');
  const machine = hello(publicBytes(hub), 'hub-1');
  const { reply } = answerHello(hub, Buffer.from('hub-1'), machine.hello);
  const forged = Buffer.from(reply); forged[40]! ^= 1;
  assert.throws(() => machine.finish(forged));
  // Someone without the hub's key can answer, but not convince.
  const impostor = hello(publicBytes(hub), 'hub-1');
  const fake = answerHello(other, Buffer.from('hub-1'), hello(publicBytes(other), 'hub-1').hello).reply;
  assert.throws(() => impostor.finish(fake));
  assert.throws(() => hello(Buffer.alloc(32), 'hub-1'), 'a key that adds nothing secret is refused');
});

test('two connections with the same hub share no keys', () => {
  const hub = generateKey();
  const open = () => { const m = new NoiseInitiator(publicBytes(hub), Buffer.from('p')); return m.finish(answerHello(hub, Buffer.from('p'), m.hello).reply).link; };
  assert.notDeepEqual(open().seal(Buffer.from('same')), open().seal(Buffer.from('same')));
});
