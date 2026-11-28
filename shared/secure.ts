/**
 * DeCom secure channel.
 *
 * Handshake (over a plain WebSocket):
 *   phone -> PC   ClientHello {v, mode, e, id?, tok}      e = phone ephemeral X25519 key
 *   PC -> phone   ServerHello {e, s, name}                s = PC long-term X25519 identity key
 *   ikm  = DH(e_phone, e_pc) || DH(e_phone, s_pc) || secret
 *          secret = device key (resume), one-time QR token (pair via QR), or empty (pair by approval)
 *   keys = HKDF-SHA256(ikm, salt = SHA-256(ClientHello || ServerHello))
 *
 * Every later frame is ChaCha20-Poly1305 with a per-direction key and a
 * counter nonce: a replayed, reordered, dropped or altered frame fails to
 * decrypt and the connection is closed. The phone pins the PC's identity key
 * (from the QR code), so an impostor PC cannot complete the handshake.
 */
import { x25519 } from '@noble/curves/ed25519.js';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { concatBytes, randomBytes } from '@noble/hashes/utils.js';
import { b64u, fromB64u, fromUtf8, utf8 } from './b64';

export const PROTOCOL_VERSION = 1;
export { randomBytes };

export type Mode = 'pair' | 'resume';
export interface ClientHello {
  v: number;
  mode: Mode;
  /** phone ephemeral public key */
  e: string;
  /** device id (resume) */
  id?: string;
  /** true when pairing with the one-time token from the QR code */
  tok?: boolean;
}
export interface ServerHello {
  e: string;
  /** PC identity public key */
  s: string;
  name: string;
}

export interface KeyPair {
  priv: Uint8Array;
  pub: Uint8Array;
}

export function newKeyPair(): KeyPair {
  const priv = x25519.utils.randomSecretKey();
  return { priv, pub: x25519.getPublicKey(priv) };
}
export function keyPairFromPriv(priv: Uint8Array): KeyPair {
  return { priv, pub: x25519.getPublicKey(priv) };
}

/** Short, human-checkable fingerprint of a PC identity key. */
export function fingerprint(pub: Uint8Array | string): string {
  return b64u(sha256(typeof pub === 'string' ? fromB64u(pub) : pub)).slice(0, 16);
}

function dh(priv: Uint8Array, pubB64: string): Uint8Array {
  const pub = fromB64u(pubB64);
  if (pub.length !== 32) throw new Error('bad public key');
  const shared = x25519.getSharedSecret(priv, pub);
  if (shared.every((b) => b === 0)) throw new Error('low-order key');
  return shared;
}

export interface SessionKeys {
  channel: Channel;
  /** 6-digit code both screens show; they match only if nobody is in the middle */
  sas: string;
}

function derive(role: 'client' | 'server', ikm: Uint8Array, helloC: string, helloS: string): SessionKeys {
  const salt = sha256(concatBytes(utf8(helloC), new Uint8Array([0]), utf8(helloS)));
  const okm = hkdf(sha256, ikm, salt, utf8('decom/v1 keys'), 64);
  const sasBytes = hkdf(sha256, ikm, salt, utf8('decom/v1 sas'), 4);
  const n = ((sasBytes[0] << 24) | (sasBytes[1] << 16) | (sasBytes[2] << 8) | sasBytes[3]) >>> 0;
  const c2s = okm.slice(0, 32);
  const s2c = okm.slice(32, 64);
  ikm.fill(0);
  return {
    channel: role === 'client' ? new Channel(c2s, s2c) : new Channel(s2c, c2s),
    sas: String(n % 1_000_000).padStart(6, '0'),
  };
}

/** Phone side: build the hello. Keep `eph` to finish the handshake. */
export function clientHello(mode: Mode, opts: { id?: string; tok?: boolean } = {}) {
  const eph = newKeyPair();
  const hello: ClientHello = { v: PROTOCOL_VERSION, mode, e: b64u(eph.pub) };
  if (opts.id) hello.id = opts.id;
  if (opts.tok) hello.tok = true;
  return { eph, text: JSON.stringify(hello) };
}

/** Phone side: finish the handshake once the ServerHello arrives. */
export function clientFinish(
  eph: KeyPair,
  helloText: string,
  serverText: string,
  secret: Uint8Array,
  expectedServerKey?: string,
): SessionKeys & { server: ServerHello } {
  const server = JSON.parse(serverText) as ServerHello;
  if (typeof server.e !== 'string' || typeof server.s !== 'string') throw new Error('bad server hello');
  if (expectedServerKey && server.s !== expectedServerKey) throw new Error('identity-mismatch');
  const ikm = concatBytes(dh(eph.priv, server.e), dh(eph.priv, server.s), secret);
  eph.priv.fill(0);
  return { ...derive('client', ikm, helloText, serverText), server };
}

export function parseClientHello(text: string): ClientHello {
  if (text.length > 512) throw new Error('hello too large');
  const h = JSON.parse(text) as ClientHello;
  if (h.v !== PROTOCOL_VERSION) throw new Error('unsupported version');
  if (h.mode !== 'pair' && h.mode !== 'resume') throw new Error('bad mode');
  if (typeof h.e !== 'string' || h.e.length > 64) throw new Error('bad key');
  if (h.mode === 'resume' && (typeof h.id !== 'string' || h.id.length > 64)) throw new Error('bad id');
  return h;
}

/** PC side: answer a ClientHello. */
export function serverRespond(
  identity: KeyPair,
  name: string,
  helloText: string,
  hello: ClientHello,
  secret: Uint8Array,
): SessionKeys & { text: string } {
  const eph = newKeyPair();
  const sh: ServerHello = { e: b64u(eph.pub), s: b64u(identity.pub), name };
  const text = JSON.stringify(sh);
  const ikm = concatBytes(dh(eph.priv, hello.e), dh(identity.priv, hello.e), secret);
  eph.priv.fill(0);
  return { ...derive('server', ikm, helloText, text), text };
}

export type Header = { t: string; [k: string]: unknown };
const EMPTY = new Uint8Array(0);

/** Authenticated, ordered, replay-proof message channel. */
export class Channel {
  private sendCtr = 0n;
  private recvCtr = 0n;
  private tx: Uint8Array;
  private rx: Uint8Array;
  constructor(tx: Uint8Array, rx: Uint8Array) {
    this.tx = tx;
    this.rx = rx;
  }

  private static nonce(ctr: bigint): Uint8Array {
    const n = new Uint8Array(12);
    new DataView(n.buffer).setBigUint64(4, ctr);
    return n;
  }

  seal(header: Header, body: Uint8Array = EMPTY): Uint8Array {
    const h = utf8(JSON.stringify(header));
    const pt = new Uint8Array(4 + h.length + body.length);
    new DataView(pt.buffer).setUint32(0, h.length);
    pt.set(h, 4);
    pt.set(body, 4 + h.length);
    return chacha20poly1305(this.tx, Channel.nonce(this.sendCtr++)).encrypt(pt);
  }

  /** Throws on any tampering, replay or reordering. */
  open(frame: Uint8Array): { header: Header; body: Uint8Array } {
    const pt = chacha20poly1305(this.rx, Channel.nonce(this.recvCtr)).decrypt(frame);
    this.recvCtr++;
    const len = new DataView(pt.buffer, pt.byteOffset).getUint32(0);
    if (len + 4 > pt.length) throw new Error('bad frame');
    const header = JSON.parse(fromUtf8(pt.subarray(4, 4 + len))) as Header;
    if (!header || typeof header.t !== 'string') throw new Error('bad header');
    return { header, body: pt.subarray(4 + len) };
  }
}
