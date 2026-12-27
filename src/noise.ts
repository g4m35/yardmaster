import { createCipheriv, createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, type KeyObject } from 'node:crypto';

/**
 * Noise_NK_25519_AESGCM_SHA256, revision 34 of the Noise specification (https://noiseprotocol.org/noise.html):
 *
 *   <- s          the machine knows the hub's public key beforehand, from its join link
 *   -> e, es      only the holder of the hub's private key can read this or answer it
 *   <- e, ee      both temporary keys are mixed in, so a stolen hub key cannot open past connections
 *
 * Each side then has one key per direction and a counter that is never sent. A message that is changed, replayed,
 * dropped or out of order fails to open, and a link that failed once stays failed.
 */

const PROTOCOL = 'Noise_NK_25519_AESGCM_SHA256';
const KEY = 32;
const TAG = 16;
/** What Noise allows for one message, tag included. */
export const MAX_SEALED = 65_535;
export const MAX_PLAIN = MAX_SEALED - TAG;
const NOTHING = Buffer.alloc(0);

// A raw X25519 key is 32 bytes behind a fixed DER header.
const PRIVATE_DER = Buffer.from('302e020100300506032b656e04220420', 'hex');
const PUBLIC_DER = Buffer.from('302a300506032b656e032100', 'hex');

export const generateKey = (): KeyObject => generateKeyPairSync('x25519').privateKey;
export const publicBytes = (key: KeyObject): Buffer => createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(PUBLIC_DER.length);
export const privateBytes = (key: KeyObject): Buffer => key.export({ type: 'pkcs8', format: 'der' }).subarray(PRIVATE_DER.length);

export function privateKeyFrom(raw: Buffer): KeyObject {
  if (raw.length !== KEY) throw new Error('An X25519 key has 32 bytes.');
  return createPrivateKey({ key: Buffer.concat([PRIVATE_DER, raw]), type: 'pkcs8', format: 'der' });
}

function publicKeyFrom(raw: Buffer): KeyObject {
  if (raw.length !== KEY) throw new Error('An X25519 key has 32 bytes.');
  return createPublicKey({ key: Buffer.concat([PUBLIC_DER, raw]), type: 'spki', format: 'der' });
}

const sha256 = (...parts: Buffer[]) => parts.reduce((hash, part) => hash.update(part), createHash('sha256')).digest();
const hmac = (key: Buffer, ...parts: Buffer[]) => parts.reduce((mac, part) => mac.update(part), createHmac('sha256', key)).digest();

/** Noise's HKDF with two outputs. */
function derive(chaining: Buffer, input: Buffer): [Buffer, Buffer] {
  const secret = hmac(chaining, input);
  const first = hmac(secret, Buffer.of(1));
  return [first, hmac(secret, first, Buffer.of(2))];
}

/** One direction: a key and the number of the next message. */
class Cipher {
  private readonly key: Buffer;
  private count = 0;
  private broken = false;
  constructor(key: Buffer) { this.key = key; }

  private nonce(): Buffer {
    if (this.broken) throw new Error('This connection is no longer safe to use.');
    if (this.count >= Number.MAX_SAFE_INTEGER) throw new Error('This connection carried too many messages.');
    const nonce = Buffer.alloc(12);
    nonce.writeBigUInt64BE(BigInt(this.count++), 4);
    return nonce;
  }

  seal(plain: Uint8Array, bound: Buffer = NOTHING): Buffer<ArrayBuffer> {
    const cipher = createCipheriv('aes-256-gcm', this.key, this.nonce());
    cipher.setAAD(bound);
    return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  }

  open(sealed: Uint8Array, bound: Buffer = NOTHING): Buffer {
    try {
      if (sealed.length < TAG) throw new Error('The message is cut short.');
      const decipher = createDecipheriv('aes-256-gcm', this.key, this.nonce(), { authTagLength: TAG });
      decipher.setAAD(bound);
      decipher.setAuthTag(sealed.subarray(sealed.length - TAG));
      return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - TAG)), decipher.final()]);
    } catch (err) {
      this.broken = true;
      throw err;
    }
  }
}

/** An agreed connection: what one side seals, only the other can open, once and in order. */
export class SecureLink {
  private readonly out: Cipher;
  private readonly in: Cipher;
  /** The hash both sides have of everything said while agreeing. */
  readonly transcript: Buffer;
  constructor(out: Buffer, inbound: Buffer, transcript: Buffer) {
    this.out = new Cipher(out);
    this.in = new Cipher(inbound);
    this.transcript = transcript;
  }
  seal(plain: Uint8Array): Buffer<ArrayBuffer> {
    if (plain.length > MAX_PLAIN) throw new Error('The message is too long to seal.');
    return this.out.seal(plain);
  }
  open(sealed: Uint8Array): Buffer { return this.in.open(sealed); }
}

/** Noise's SymmetricState: every value both sides see goes into the hash, every shared secret into the key. */
class Transcript {
  hash: Buffer;
  private chaining: Buffer;
  private cipher: Cipher | null = null;

  constructor(prologue: Buffer, hubPublic: Buffer) {
    this.hash = this.chaining = Buffer.concat([Buffer.from(PROTOCOL), Buffer.alloc(KEY)]).subarray(0, KEY);
    this.mix(prologue);
    this.mix(hubPublic);
  }
  mix(data: Buffer): void { this.hash = sha256(this.hash, data); }
  mixSecret(own: KeyObject, other: KeyObject): void {
    // OpenSSL refuses an all-zero result, which a key chosen to weaken the exchange would give.
    const [chaining, key] = derive(this.chaining, diffieHellman({ privateKey: own, publicKey: other }));
    this.chaining = chaining;
    this.cipher = new Cipher(key);
  }
  seal(plain: Buffer): Buffer {
    const sealed = this.cipher!.seal(plain, this.hash);
    this.mix(sealed);
    return sealed;
  }
  open(sealed: Buffer): Buffer {
    const plain = this.cipher!.open(sealed, this.hash);
    this.mix(sealed);
    return plain;
  }
  /** The two transport keys: first the machine's direction, then the hub's. */
  split(): [Buffer, Buffer] { return derive(this.chaining, NOTHING); }
}

interface Fixed { ephemeral?: KeyObject; payload?: Buffer }

/** The machine's side. Nothing secret may go in its first message: anyone who records it can replay it. */
export class NoiseInitiator {
  readonly hello: Buffer<ArrayBuffer>;
  private readonly transcript: Transcript;
  private readonly ephemeral: KeyObject;

  constructor(hubPublic: Buffer, prologue: Buffer, fixed: Fixed = {}) {
    this.ephemeral = fixed.ephemeral ?? generateKey();
    this.transcript = new Transcript(prologue, hubPublic);
    const e = publicBytes(this.ephemeral);
    this.transcript.mix(e);
    this.transcript.mixSecret(this.ephemeral, publicKeyFrom(hubPublic));
    this.hello = Buffer.concat([e, this.transcript.seal(fixed.payload ?? NOTHING)]);
  }

  /** Throws unless the answer came from the holder of the hub's key, for this very hello. */
  finish(reply: Buffer): { link: SecureLink; payload: Buffer } {
    const e = reply.subarray(0, KEY);
    this.transcript.mix(e);
    this.transcript.mixSecret(this.ephemeral, publicKeyFrom(e));
    const payload = this.transcript.open(reply.subarray(KEY));
    const [machine, hub] = this.transcript.split();
    return { link: new SecureLink(machine, hub, this.transcript.hash), payload };
  }
}

/** The hub's side. Throws when the hello was not made for this key and this prologue. */
export function answerHello(hubKey: KeyObject, prologue: Buffer, hello: Buffer, fixed: Fixed = {}): { reply: Buffer<ArrayBuffer>; link: SecureLink; payload: Buffer } {
  const transcript = new Transcript(prologue, publicBytes(hubKey));
  const theirs = hello.subarray(0, KEY);
  transcript.mix(theirs);
  transcript.mixSecret(hubKey, publicKeyFrom(theirs));
  const payload = transcript.open(hello.subarray(KEY));
  const ephemeral = fixed.ephemeral ?? generateKey();
  const e = publicBytes(ephemeral);
  transcript.mix(e);
  transcript.mixSecret(ephemeral, publicKeyFrom(theirs));
  const reply = Buffer.concat([e, transcript.seal(fixed.payload ?? NOTHING)]);
  const [machine, hub] = transcript.split();
  return { reply, link: new SecureLink(hub, machine, transcript.hash), payload };
}
