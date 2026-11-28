import { b64u, fromB64u } from '../../shared/b64';
import { clientFinish, clientHello, fingerprint, randomBytes, type Channel, type Header } from '../../shared/secure';
import type { DisplayInfo, Welcome } from '../../shared/protocol';

export interface SavedComputer {
  fp: string;
  pub: string;
  name: string;
  /** host:port we last reached it at */
  addr: string;
  deviceId: string;
  deviceKey: string;
  addedAt: number;
}

const STORE_KEY = 'decom.computers.v1';

/**
 * A computer's address is either "host:port" on the local network (plain ws/http)
 * or "https://name.trycloudflare.com" in internet mode (wss/https through the tunnel).
 */
export const wsUrl = (addr: string) => (addr.startsWith('https://') ? `wss://${addr.slice(8)}/ws` : `ws://${addr}/ws`);
export const httpUrl = (addr: string, path: string) => (addr.startsWith('https://') ? `${addr}${path}` : `http://${addr}${path}`);

export function loadComputers(): SavedComputer[] {
  try {
    const v = JSON.parse(localStorage.getItem(STORE_KEY) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
export function saveComputers(list: SavedComputer[]) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(list));
  } catch {
    /* storage full / blocked */
  }
}

export function deviceName(): string {
  try {
    const saved = localStorage.getItem('decom.deviceName');
    if (saved) return saved;
  } catch {
    /* ignore */
  }
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  const m = ua.match(/Android [\d.]+; ([^;)]+?)(?: Build|\))/);
  if (m && m[1] && !/^K$/.test(m[1])) return m[1].trim().slice(0, 30);
  if (/Android/.test(ua)) return 'Android phone';
  return 'Browser';
}

export type ConnState =
  | { kind: 'connecting' }
  | { kind: 'pending'; sas: string }
  | { kind: 'ready' }
  | { kind: 'offline'; retryIn: number }
  | { kind: 'error'; code: string; message: string };

export interface PairTarget {
  addr: string;
  /** expected PC identity key (from QR or discovery); undefined = trust on first use, confirmed by code */
  pub?: string;
  token?: string;
  name?: string;
}

const ERRORS: Record<string, string> = {
  'unknown-device': 'This computer no longer recognizes this phone. Scan its QR code again.',
  'expired-qr': 'That QR code expired or was already used. Scan the new code on the computer.',
  'auth-failed': 'The secure handshake failed. Scan the QR code again.',
  'identity-mismatch': 'The computer at this address is not the one you paired with. Connection refused.',
  'rate-limited': 'Too many failed attempts. Wait a minute and try again.',
  'pairing-disabled': 'This computer only accepts phones that scan its QR code.',
  denied: 'The pairing request was declined on the computer.',
  revoked: 'This phone was removed on the computer. Scan its QR code to pair again.',
};

type Listener = (h: Header, body: Uint8Array) => void;

/**
 * One encrypted connection to one computer. Reconnects automatically while
 * the computer is saved; emits decrypted messages to listeners.
 */
export class PcConnection {
  state: ConnState = { kind: 'connecting' };
  welcome: Welcome | null = null;
  rtt: number | null = null;
  private ws: WebSocket | null = null;
  private channel: Channel | null = null;
  private listeners = new Set<Listener>();
  private stateListeners = new Set<() => void>();
  private retry = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  computer: SavedComputer | null;
  private pair: PairTarget | null;
  onPaired?: (c: SavedComputer) => void;

  constructor(opts: { computer?: SavedComputer; pair?: PairTarget }) {
    this.computer = opts.computer ?? null;
    this.pair = opts.pair ?? null;
    this.connect();
  }

  get name() {
    return this.welcome?.pc.name ?? this.computer?.name ?? this.pair?.name ?? 'Computer';
  }
  get fp() {
    return this.computer?.fp ?? (this.pair?.pub ? fingerprint(this.pair.pub) : '');
  }
  get displays(): DisplayInfo[] {
    return this.welcome?.displays ?? [];
  }

  on(fn: Listener) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
  onState(fn: () => void) {
    this.stateListeners.add(fn);
    return () => {
      this.stateListeners.delete(fn);
    };
  }
  private setState(s: ConnState) {
    this.state = s;
    for (const fn of this.stateListeners) fn();
  }

  send(h: Header, body?: Uint8Array): boolean {
    if (!this.channel || this.ws?.readyState !== WebSocket.OPEN || this.state.kind !== 'ready') return false;
    this.ws.send(this.channel.seal(h, body) as Uint8Array<ArrayBuffer>);
    return true;
  }
  get buffered() {
    return this.ws?.bufferedAmount ?? 0;
  }

  private connect() {
    if (this.stopped) return;
    this.setState({ kind: 'connecting' });
    const addr = this.computer?.addr ?? this.pair!.addr;
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl(addr));
    } catch {
      this.scheduleRetry();
      return;
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    const resuming = !!this.computer;
    const { eph, text } = resuming
      ? clientHello('resume', { id: this.computer!.deviceId })
      : clientHello('pair', { tok: !!this.pair!.token });
    const secret = resuming
      ? fromB64u(this.computer!.deviceKey)
      : this.pair!.token
        ? fromB64u(this.pair!.token)
        : new Uint8Array(0);
    const expected = resuming ? this.computer!.pub : this.pair!.pub;
    let gotHello = false;
    let fatal = false;

    ws.onopen = () => ws.send(text);
    ws.onmessage = (ev) => {
      try {
        if (typeof ev.data === 'string') {
          const msg = JSON.parse(ev.data);
          if (msg.error) {
            fatal = msg.error !== 'rate-limited';
            this.fail(msg.error);
            ws.close();
            return;
          }
          if (gotHello) return;
          gotHello = true;
          const r = clientFinish(eph, text, ev.data, secret, expected);
          this.channel = r.channel;
          this.pendingSas = r.sas;
          ws.send(r.channel.seal({ t: 'auth', name: deviceName() }) as Uint8Array<ArrayBuffer>);
          return;
        }
        const { header, body } = this.channel!.open(new Uint8Array(ev.data as ArrayBuffer));
        this.onMessage(header, body);
      } catch (e) {
        const code = (e as Error).message === 'identity-mismatch' ? 'identity-mismatch' : 'auth-failed';
        fatal = true;
        this.fail(code);
        ws.close();
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.channel = null;
      if (this.pingTimer) clearInterval(this.pingTimer);
      if (fatal || this.stopped) return;
      if (!this.computer) {
        // pairing attempt dropped before completion
        if (this.state.kind !== 'error') this.fail('auth-failed');
        return;
      }
      this.scheduleRetry();
    };
  }

  private pendingSas = '';

  private fail(code: string) {
    this.setState({ kind: 'error', code, message: ERRORS[code] ?? `Connection failed (${code})` });
  }

  private scheduleRetry() {
    if (this.stopped) return;
    const delay = Math.min(15000, 800 * 2 ** this.retry++);
    this.setState({ kind: 'offline', retryIn: delay });
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }

  /** Try again now (e.g. user tapped "Retry" or the page became visible). */
  reconnect() {
    if (this.stopped) return;
    if (this.state.kind === 'ready' || this.state.kind === 'connecting' || this.state.kind === 'pending') return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retry = 0;
    this.connect();
  }

  private onMessage(h: Header, body: Uint8Array) {
    switch (h.t) {
      case 'pending':
        this.setState({ kind: 'pending', sas: this.pendingSas });
        return;
      case 'denied':
        this.stopped = true;
        this.fail('denied');
        return;
      case 'revoked':
        this.stopped = true;
        this.fail('revoked');
        return;
      case 'welcome': {
        const w = h as unknown as Welcome;
        this.welcome = w;
        if (w.device && this.pair) {
          const pub = this.pair.pub ?? '';
          this.computer = {
            fp: w.pc.fp,
            pub: pub || '',
            name: w.pc.name,
            addr: this.pair.addr,
            deviceId: w.device.id,
            deviceKey: w.device.key,
            addedAt: Date.now(),
          };
          this.pair = null;
          this.onPaired?.(this.computer);
        } else if (this.computer && this.computer.name !== w.pc.name) {
          this.computer = { ...this.computer, name: w.pc.name };
          this.onPaired?.(this.computer);
        }
        this.retry = 0;
        this.setState({ kind: 'ready' });
        this.ping();
        this.pingTimer = setInterval(() => this.ping(), 5000);
        break;
      }
      case 'features':
        if (this.welcome && typeof h.assistant === 'boolean') this.welcome.features.assistant = h.assistant;
        for (const fn of this.stateListeners) fn();
        return;
      case 'pong':
        if (typeof h.ts === 'number') this.rtt = Math.round(performance.now() - h.ts);
        for (const fn of this.stateListeners) fn();
        return;
    }
    for (const fn of this.listeners) fn(h, body);
  }

  private ping() {
    this.send({ t: 'ping', ts: performance.now() });
  }

  close() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.ws?.close();
  }
}

/** Learn a PC's identity key from its public hello endpoint (manual add by address). */
export async function probe(addr: string): Promise<{ name: string; pub: string; fp: string }> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 4000);
  try {
    const r = await fetch(httpUrl(addr, '/api/hello'), { signal: ctl.signal });
    const j = await r.json();
    if (j?.pd !== 1 || typeof j.pub !== 'string') throw new Error('not a DeCom computer');
    if (fingerprint(j.pub) !== j.fp) throw new Error('bad identity');
    return { name: String(j.name), pub: j.pub, fp: j.fp };
  } finally {
    clearTimeout(t);
  }
}

export const newId = () => b64u(randomBytes(6));
