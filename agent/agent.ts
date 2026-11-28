import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, type WebSocket } from 'ws';
import QRCode from 'qrcode';
import { b64u, fromB64u } from '../shared/b64';
import { fingerprint, parseClientHello, randomBytes, serverRespond, type Channel, type Header } from '../shared/secure';
import {
  DEFAULT_PORT,
  KEYS,
  MAX_FILE_BYTES,
  MODIFIERS,
  SYSTEM_ACTIONS,
  type AppEntry,
  type DisplayInfo,
  type Modifier,
  type SystemAction,
  type Welcome,
} from '../shared/protocol';
import { modVks, type InputDriver } from './input';
import { Store, type DeviceRecord } from './store';
import { Inbox } from './files';
import { Discovery } from './discovery';
import { isLoopback, lanAddresses } from './net';
import { findCloudflared, Tunnel } from './tunnel';
import { launchTarget, listApps } from './apps';
import { Assistant, ELEVEN_PRESET_VOICES, GEMINI_MODELS, GEMINI_VOICES, MODEL_PREFS, pickModel, type AgentEvent } from './assistant';

export interface HostDisplay extends DisplayInfo {
  /** physical-pixel bounds on the virtual desktop */
  phys: { x: number; y: number; w: number; h: number };
}

/** What the surrounding app (Electron or headless Node) provides. */
export interface Host {
  displays(): Promise<HostDisplay[]>;
  /** desktopCapturer source id for WebRTC streaming of a display */
  sourceId?(displayId: string): Promise<string | null>;
  snapshot?(displayId: string, maxWidth: number): Promise<Uint8Array | null>;
  revealFile?(p: string): void;
  notify?(title: string, body: string): void;
  showDesk?(): void;
}

export interface AgentOptions {
  port?: number;
  bind?: string;
  distDir: string;
  input: InputDriver;
  host: Host;
  store?: Store;
  inboxDir?: string;
  discovery?: boolean;
  /** Android app handed out at /decom.apk (default: <distDir>/../apk/decom.apk) */
  apkPath?: string;
  /** path to cloudflared (internet mode); default: bundled / vendor / PATH */
  cloudflared?: string;
  /** whether the store encrypts secrets (shown in the settings UI) */
  secretsEncrypted?: boolean;
  /** QR / pairing token lifetime */
  tokenTtlMs?: number;
  log?: (msg: string) => void;
}

type LogEntry = { at: number; kind: 'info' | 'warn' | 'security' | 'action'; device?: string; msg: string };

interface Session {
  id: string;
  ws: WebSocket;
  ip: string;
  state: 'hello' | 'auth' | 'pending' | 'ready' | 'closed';
  channel?: Channel;
  sas?: string;
  mode?: 'pair' | 'resume';
  viaQr?: boolean;
  device?: DeviceRecord;
  name: string;
  connectedAt: number;
  inputCount: number;
  typedChars: number;
  files: Set<string>;
  streaming: boolean;
  run?: AbortController;
}

interface Pending {
  id: string;
  session: Session;
  name: string;
  sas: string;
  viaQr: boolean;
  at: number;
  timer: NodeJS.Timeout;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

const clamp = (v: unknown, lo: number, hi: number) => {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 0;
  return Math.max(lo, Math.min(hi, n));
};
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
const safeEq = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export class Agent {
  readonly store: Store;
  readonly port: number;
  readonly deskToken = b64u(randomBytes(24));
  private server: http.Server;
  private wss: WebSocketServer;
  private sessions = new Map<string, Session>();
  private pending = new Map<string, Pending>();
  private desks = new Set<WebSocket>();
  private streamer: WebSocket | null = null;
  private inbox: Inbox;
  private discovery: Discovery | null = null;
  private token = { value: '', expires: 0 };
  private tokenTimer: NodeJS.Timeout | null = null;
  private failures = new Map<string, { count: number; until: number }>();
  private logs: LogEntry[] = [];
  private received: { at: number; name: string; path: string; size: number; device: string }[] = [];
  private deskTimer: NodeJS.Timeout | null = null;
  paused = false;
  private input: InputDriver;
  private host: Host;
  private opts: AgentOptions;
  readonly assistant: Assistant;
  private aiTest: { ok: boolean; msg: string; at: number } | null = null;
  /** what the assistant heard/did, shown live in the desk window */
  readonly tunnel: Tunnel;
  private feed: { at: number; device: string; kind: string; text: string }[] = [];

  constructor(opts: AgentOptions) {
    this.opts = opts;
    this.input = opts.input;
    this.host = opts.host;
    this.store = opts.store ?? new Store();
    this.port = opts.port ?? DEFAULT_PORT;
    this.inbox = new Inbox(opts.inboxDir);
    this.server = http.createServer((req, res) => this.serveHttp(req, res));
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
    this.server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/ws') {
        this.wss.handleUpgrade(req, socket, head, (ws) => this.onPhone(ws, req));
      } else if ((url.pathname === '/desk-ws' || url.pathname === '/streamer-ws') && this.isLocalUi(req, url)) {
        this.wss.handleUpgrade(req, socket, head, (ws) =>
          url.pathname === '/desk-ws' ? this.onDesk(ws) : this.onStreamer(ws),
        );
      } else {
        socket.destroy();
      }
    });
    this.rotateToken();
    this.tunnel = new Tunnel(
      () => (this.opts.cloudflared ? this.opts.cloudflared : findCloudflared()),
      this.port,
      this.store.dir,
      () => this.deskUpdate(),
      (m) => this.log('info', m),
    );
    this.assistant = new Assistant({
      config: () => {
        const ai = this.store.settings.ai;
        return {
          ...ai,
          geminiKey: this.store.getSecret('gemini') || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '',
          geminiBaseUrl: process.env.DECOM_GEMINI_BASE_URL || '',
          openaiKey: this.store.getSecret('openai') || process.env.OPENAI_API_KEY || '',
          baseUrl: process.env.DECOM_OPENAI_BASE_URL || ai.baseUrl,
          elevenKey: this.store.getSecret('elevenlabs') || process.env.ELEVENLABS_API_KEY || '',
        };
      },
      input: this.input,
      displays: () => this.host.displays(),
      snapshot: this.host.snapshot
        ? (d, w) => this.host.snapshot!(d, w)
        : this.input.snapshot
          ? (_d, w) => this.input.snapshot!(w)
          : undefined,
      absFor: (d, x, y) => this.absFor(d, x, y),
      listApps,
      launch: (app) => this.input.open(launchTarget(app.id)),
      openUrl: (url) => {
        const safe = this.safeUrl(url);
        if (safe) this.input.open(safe);
        return !!safe;
      },
      log: (m) => this.log('warn', m),
    });
  }

  /** Only http(s) links may be opened. */
  private safeUrl(raw: string): string | null {
    const t = raw.trim();
    try {
      const u = new URL(/^[a-z][\w+.-]*:/i.test(t) ? t : `https://${t}`);
      return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- lifecycle

  listen(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.opts.bind ?? '0.0.0.0', () => {
        this.log('info', `Listening on port ${this.port} (${this.opts.bind ?? 'all interfaces'})`);
        if (this.opts.discovery !== false) {
          this.discovery = new Discovery(
            () => ({ fp: this.fp, pub: b64u(this.store.identity.pub), name: this.pcName, port: this.port }),
            () => this.deskUpdate(),
          );
          this.discovery.start();
        }
        // verify the AI key once at start-up and pick the best available models
        if (this.assistant.configured) void this.testAi();
        if (this.store.settings.remote) this.tunnel.start();
        resolve();
      });
    });
  }

  async close() {
    if (this.tokenTimer) clearTimeout(this.tokenTimer);
    this.discovery?.stop();
    this.tunnel.stop();
    for (const s of this.sessions.values()) {
      s.run?.abort();
      s.ws.close();
    }
    for (const d of this.desks) d.close();
    this.streamer?.close();
    this.input.close();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  get fp() {
    return fingerprint(this.store.identity.pub);
  }
  get pcName() {
    return this.store.settings.pcName || os.hostname();
  }

  // ---------------------------------------------------------------- pairing token / QR

  private rotateToken() {
    this.token = { value: b64u(randomBytes(24)), expires: Date.now() + (this.opts.tokenTtlMs ?? 10 * 60_000) };
    if (this.tokenTimer) clearTimeout(this.tokenTimer);
    this.tokenTimer = setTimeout(() => this.rotateToken(), this.opts.tokenTtlMs ?? 10 * 60_000);
    this.tokenTimer.unref?.();
    this.deskUpdate();
  }

  /** The link inside the QR code. Secrets live in the #fragment, which browsers never send over the network. */
  pairingUrl(addr = lanAddresses()[0] ?? '127.0.0.1') {
    const frag = new URLSearchParams({ k: b64u(this.store.identity.pub), t: this.token.value, n: this.pcName });
    if (this.store.settings.remote && this.tunnel.status.url) return `${this.tunnel.status.url}/#pair&${frag.toString()}`;
    return `http://${addr}:${this.port}/#pair&${frag.toString()}`;
  }

  // ---------------------------------------------------------------- logging

  private log(kind: LogEntry['kind'], msg: string, device?: string) {
    const e: LogEntry = { at: Date.now(), kind, msg, device };
    this.logs.unshift(e);
    if (this.logs.length > 300) this.logs.pop();
    this.opts.log?.(`[${kind}] ${device ? device + ': ' : ''}${msg}`);
    this.deskUpdate();
  }

  // ---------------------------------------------------------------- HTTP

  private isLocalUi(req: http.IncomingMessage, url: URL) {
    const hostOk = [`127.0.0.1:${this.port}`, `localhost:${this.port}`].includes(req.headers.host ?? '');
    const origin = req.headers.origin;
    const originOk = !origin || [`http://127.0.0.1:${this.port}`, `http://localhost:${this.port}`].includes(origin);
    const tok = url.searchParams.get('token') ?? '';
    return isLoopback(req.socket.remoteAddress) && !viaTunnel(req) && hostOk && originOk && safeEq(tok, this.deskToken);
  }

  private serveHttp(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://x');
    const headers: Record<string, string> = {
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Content-Security-Policy':
        "default-src 'self'; connect-src 'self' ws: wss: http: https:; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, headers).end();
      return;
    }
    if (url.pathname === '/api/hello') {
      // Public, unauthenticated reachability check used by phones to find a PC.
      res.writeHead(200, { ...headers, 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ pd: 1, name: this.pcName, fp: this.fp, pub: b64u(this.store.identity.pub) }));
      return;
    }
    if (url.pathname === '/decom.apk') {
      // The Android app, handed out to phones that scan the QR code.
      const apk = this.opts.apkPath ?? path.join(this.opts.distDir, '..', 'apk', 'decom.apk');
      fs.stat(apk, (err, st) => {
        if (err || !st.isFile()) {
          res.writeHead(404, headers).end('The Android app is not bundled with this build.');
          return;
        }
        res.writeHead(200, {
          ...headers,
          'Content-Type': 'application/vnd.android.package-archive',
          'Content-Disposition': 'attachment; filename="DeCom.apk"',
          'Content-Length': String(st.size),
          'Cache-Control': 'no-cache',
        });
        if (req.method === 'HEAD') res.end();
        else fs.createReadStream(apk).pipe(res);
      });
      return;
    }
    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    if ((rel === '/desk.html' || rel === '/streamer.html') && (!isLoopback(req.socket.remoteAddress) || viaTunnel(req))) {
      res.writeHead(404, headers).end();
      return;
    }
    const root = path.resolve(this.opts.distDir);
    const file = path.resolve(root, '.' + rel);
    if (!file.startsWith(root + path.sep)) {
      res.writeHead(403, headers).end();
      return;
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, headers).end('Not found');
        return;
      }
      const ext = path.extname(file);
      res.writeHead(200, {
        ...headers,
        'Content-Type': MIME[ext] ?? 'application/octet-stream',
        'Cache-Control': rel.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  }

  // ---------------------------------------------------------------- phone sessions

  private blocked(ip: string) {
    const f = this.failures.get(ip);
    return !!f && f.until > Date.now();
  }
  private fail(s: Session, reason: string, code = 'auth-failed') {
    const f = this.failures.get(s.ip) ?? { count: 0, until: 0 };
    f.count++;
    if (f.count >= 8) {
      f.until = Date.now() + 60_000;
      f.count = 0;
      this.log('security', `Blocked ${s.ip} for 60 s after repeated failed handshakes`);
    }
    this.failures.set(s.ip, f);
    this.log('security', `Rejected connection from ${s.ip}: ${reason}`);
    try {
      s.ws.send(JSON.stringify({ error: code }));
    } catch {
      /* ignore */
    }
    s.ws.close();
  }

  private onPhone(ws: WebSocket, req: http.IncomingMessage) {
    // through the tunnel every connection arrives from 127.0.0.1; use the phone's real address
    const relayed = isLoopback(req.socket.remoteAddress) && viaTunnel(req);
    const cf = relayed ? String(req.headers['cf-connecting-ip'] ?? 'internet') : null;
    const ip = cf ?? (req.socket.remoteAddress ?? '?').replace(/^::ffff:/, '');
    const s: Session = {
      id: b64u(randomBytes(9)),
      ws,
      ip,
      state: 'hello',
      name: 'Phone',
      connectedAt: Date.now(),
      inputCount: 0,
      typedChars: 0,
      files: new Set(),
      streaming: false,
    };
    if (this.blocked(ip)) {
      ws.send(JSON.stringify({ error: 'rate-limited' }));
      ws.close();
      return;
    }
    this.sessions.set(s.id, s);
    const helloTimer = setTimeout(() => s.state !== 'ready' && s.state !== 'pending' && ws.close(), 15_000);
    ws.on('message', (data, isBinary) => {
      try {
        this.onPhoneMessage(s, data as Buffer, isBinary);
      } catch (e) {
        if (s.state === 'ready' || s.state === 'pending') {
          this.log('security', `Dropped connection: ${(e as Error).message}`, s.name);
          ws.close();
        } else this.fail(s, (e as Error).message);
      }
    });
    ws.on('close', () => {
      clearTimeout(helloTimer);
      const was = s.state;
      s.state = 'closed';
      this.sessions.delete(s.id);
      this.inbox.abortAll(s.files);
      s.run?.abort();
      for (const [pid, p] of this.pending) if (p.session === s) this.resolvePending(pid, false, 'phone left');
      if (s.streaming) this.toStreamer({ t: 'stop', sid: s.id });
      if (was === 'ready') this.log('info', `Disconnected${s.typedChars ? ` (typed ${s.typedChars} characters)` : ''}`, s.name);
      this.deskUpdate();
    });
  }

  private onPhoneMessage(s: Session, data: Buffer, isBinary: boolean) {
    if (s.state === 'hello') {
      if (isBinary) throw new Error('expected hello');
      const text = data.toString('utf8');
      const hello = parseClientHello(text);
      let secret: Uint8Array;
      if (hello.mode === 'resume') {
        const dev = this.store.device(hello.id!);
        if (!dev) {
          ws_send_plain(s.ws, { error: 'unknown-device' });
          this.log('security', `Unknown device id from ${s.ip} (removed or never paired)`);
          s.ws.close();
          return;
        }
        s.device = dev;
        s.name = dev.name;
        secret = fromB64u(dev.key);
      } else if (hello.tok) {
        if (Date.now() > this.token.expires) {
          ws_send_plain(s.ws, { error: 'expired-qr' });
          s.ws.close();
          return;
        }
        secret = fromB64u(this.token.value);
        s.viaQr = true;
      } else {
        if (!this.store.settings.allowCodePairing) {
          ws_send_plain(s.ws, { error: 'pairing-disabled' });
          s.ws.close();
          return;
        }
        secret = new Uint8Array(0);
      }
      s.mode = hello.mode;
      const r = serverRespond(this.store.identity, this.pcName, text, hello, secret);
      s.channel = r.channel;
      s.sas = r.sas;
      s.state = 'auth';
      s.ws.send(r.text);
      return;
    }
    if (!isBinary) throw new Error('unexpected text frame');
    const { header, body } = s.channel!.open(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));

    if (s.state === 'auth') {
      if (header.t !== 'auth') throw new Error('expected auth');
      // Decrypting this frame proves the phone holds the device key / QR token.
      if (s.mode === 'resume') {
        this.store.touch(s.device!.id);
        void this.ready(s);
        this.log('info', `Connected from ${s.ip}`, s.name);
        return;
      }
      s.name = str(header.name, 40).replace(/[\u0000-\u001f]/g, '') || 'Phone';
      if (s.viaQr) this.rotateToken(); // QR codes are single-use
      if (s.viaQr && !this.store.settings.approveQr) {
        this.approve(s, true);
      } else {
        s.state = 'pending';
        const id = b64u(randomBytes(6));
        const timer = setTimeout(() => this.resolvePending(id, false, 'timed out'), 120_000);
        this.pending.set(id, { id, session: s, name: s.name, sas: s.sas!, viaQr: !!s.viaQr, at: Date.now(), timer });
        this.send(s, { t: 'pending', sas: s.sas });
        this.log('security', `Pairing request from ${s.ip} (${s.viaQr ? 'scanned QR' : 'no QR'}), code ${s.sas}`, s.name);
        this.host.notify?.('DeCom: new phone', `${s.name} wants to control this PC. Code ${s.sas}`);
        this.host.showDesk?.();
      }
      return;
    }
    if (s.state === 'pending') {
      if (header.t === 'ping') this.send(s, { t: 'pong', ts: header.ts });
      return;
    }
    if (s.state === 'ready') this.handle(s, header, body);
  }

  private approve(s: Session, viaQr: boolean) {
    const dev = this.store.addDevice(s.name);
    s.device = dev;
    this.log('security', `Paired new device${viaQr ? ' (QR scan)' : ' (approved on PC)'}`, s.name);
    void this.ready(s, { id: dev.id, key: dev.key });
  }

  private resolvePending(id: string, ok: boolean, why = '') {
    const p = this.pending.get(id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(id);
    if (ok && p.session.state === 'pending') this.approve(p.session, false);
    else {
      if (p.session.state === 'pending') {
        this.send(p.session, { t: 'denied' });
        p.session.ws.close();
      }
      this.log('security', `Pairing request ${why || 'denied'}`, p.name);
    }
    this.deskUpdate();
  }

  private async ready(s: Session, device?: { id: string; key: string }) {
    s.state = 'ready';
    const displays = await this.host.displays().catch(() => []);
    const welcome: Welcome = {
      t: 'welcome',
      pc: { name: this.pcName, fp: this.fp, os: `${os.type()} ${os.release()}`, user: os.userInfo().username },
      displays: displays.map(({ phys: _p, ...d }) => d),
      features: {
        input: true,
        video: !!this.host.sourceId && !!this.streamer,
        snapshot: !!this.host.snapshot,
        apps: true,
        files: true,
        assistant: this.assistant.configured,
      },
      paused: this.paused,
      device,
    };
    this.send(s, welcome as unknown as Header);
    this.deskUpdate();
  }

  private send(s: Session, header: Header, body?: Uint8Array) {
    if (s.ws.readyState !== s.ws.OPEN || !s.channel) return;
    s.ws.send(s.channel.seal(header, body));
  }

  /** Map a tap on a display (0..1) to the 0..65535 virtual-desktop space SendInput uses. */
  private async absFor(displayId: string, x: number, y: number) {
    const displays = await this.host.displays();
    const d = displays.find((v) => v.id === displayId) ?? displays.find((v) => v.primary) ?? displays[0];
    const vs = await this.input.virtualScreen();
    if (!d || !vs.w) return null;
    const px = d.phys.x + clamp(x, 0, 1) * (d.phys.w - 1);
    const py = d.phys.y + clamp(y, 0, 1) * (d.phys.h - 1);
    return { nx: ((px - vs.x) * 65535) / Math.max(1, vs.w - 1), ny: ((py - vs.y) * 65535) / Math.max(1, vs.h - 1) };
  }

  private handle(s: Session, h: Header, body: Uint8Array) {
    const inp = this.input;
    const isInput = ['m', 'b', 'c', 's', 'tap', 'text', 'bs', 'key', 'ks', 'media', 'sys', 'launch', 'url', 'clip', 'ask', 'voice'].includes(h.t);
    if (isInput && this.paused) {
      if (h.t !== 'm' && h.t !== 's') this.send(s, { t: 'paused', on: true });
      return;
    }
    if (isInput) {
      s.inputCount++;
      if (s.inputCount % 200 === 1) this.deskUpdate();
    }
    switch (h.t) {
      case 'ping':
        this.send(s, { t: 'pong', ts: h.ts });
        return;
      case 'm':
        inp.move(clamp(h.x, -3000, 3000), clamp(h.y, -3000, 3000));
        return;
      case 'b':
        inp.button(clamp(h.b, 0, 2) | 0, !!h.d);
        return;
      case 'c':
        inp.click(clamp(h.b, 0, 2) | 0, clamp(h.n, 1, 3) | 0 || 1);
        return;
      case 's':
        inp.scroll(clamp(h.x, -2400, 2400), clamp(h.y, -2400, 2400));
        return;
      case 'tap': {
        void this.absFor(str(h.d, 64), Number(h.x), Number(h.y)).then((p) => {
          if (!p) return;
          inp.moveAbs(p.nx, p.ny);
          const b = clamp(h.b, 0, 2) | 0;
          if (h.op === 'down') inp.button(b, true);
          else if (h.op === 'up') inp.button(b, false);
          else if (h.op !== 'move') inp.click(b, clamp(h.n, 1, 3) | 0 || 1);
        });
        return;
      }
      case 'text': {
        const t = str(h.s, 4000);
        s.typedChars += t.length;
        inp.type(t);
        return;
      }
      case 'bs': {
        const n = clamp(h.n, 1, 200) | 0;
        for (let i = 0; i < n; i++) inp.key(KEYS.backspace, []);
        return;
      }
      case 'key': {
        const vk = KEYS[str(h.k, 20)];
        if (vk === undefined) return;
        const mods = (Array.isArray(h.mods) ? h.mods : []).filter((m): m is Modifier => MODIFIERS.includes(m as Modifier));
        inp.key(vk, modVks([...new Set(mods)]));
        return;
      }
      case 'ks': {
        const k = str(h.k, 10) as Modifier;
        if (MODIFIERS.includes(k)) inp.keyState(KEYS[k], !!h.d);
        return;
      }
      case 'media': {
        const k = str(h.a, 20);
        if (['volup', 'voldown', 'volmute', 'playpause', 'next', 'prev', 'stop'].includes(k)) inp.key(KEYS[k], []);
        return;
      }
      case 'sys': {
        const a = str(h.a, 20) as SystemAction;
        if (!SYSTEM_ACTIONS.includes(a)) return;
        this.log('action', `System: ${a}`, s.name);
        inp.system(a);
        return;
      }
      case 'url': {
        const safe = this.safeUrl(str(h.url, 2048));
        if (!safe) {
          this.log('security', 'Refused to open a non-web link', s.name);
          this.send(s, { t: 'toast', msg: 'Only http/https links can be opened' });
          return;
        }
        const u = new URL(safe);
        this.log('action', `Opened link ${u.host}`, s.name);
        inp.open(u.toString());
        this.send(s, { t: 'toast', msg: `Opened ${u.host} on ${this.pcName}` });
        return;
      }
      case 'apps':
        void listApps().then((list: AppEntry[]) => this.send(s, { t: 'apps', list }));
        return;
      case 'launch': {
        const id = str(h.id, 400);
        void listApps().then((list) => {
          const app = list.find((a) => a.id === id);
          if (!app) return this.send(s, { t: 'toast', msg: 'Unknown app' });
          this.log('action', `Launched ${app.name}`, s.name);
          inp.open(launchTarget(app.id));
          this.send(s, { t: 'toast', msg: `Opening ${app.name}` });
        });
        return;
      }
      case 'clip':
        if (h.op === 'get') {
          void inp
            .getClipboard()
            .then((text) => this.send(s, { t: 'clip', text: text.slice(0, 100_000) }))
            .catch(() => this.send(s, { t: 'toast', msg: 'Could not read the PC clipboard' }));
          this.log('action', 'Read the PC clipboard', s.name);
        } else if (h.op === 'set') {
          const text = str(h.text, 100_000);
          void inp
            .setClipboard(text)
            .then(() => this.send(s, { t: 'toast', msg: 'Copied to the PC clipboard' }))
            .catch(() => this.send(s, { t: 'toast', msg: 'Could not set the PC clipboard' }));
          this.log('action', `Set the PC clipboard (${text.length} characters)`, s.name);
        }
        return;
      case 'file':
        this.handleFile(s, h, body);
        return;
      case 'peers':
        this.send(s, { t: 'peers', list: this.discovery?.list() ?? [] });
        return;
      case 'snap': {
        const w = clamp(h.w, 160, 1920) | 0;
        if (!this.host.snapshot) return;
        void this.host.snapshot(str(h.d, 64), w).then((jpg) => {
          if (jpg) this.send(s, { t: 'snap', d: h.d, seq: h.seq }, jpg);
        });
        return;
      }
      case 'rtc':
        void this.handleRtc(s, h);
        return;
      case 'ask':
        void this.runAssistant(s, { text: str(h.text, 2000) });
        return;
      case 'voice':
        void this.runAssistant(s, { audio: body.slice(), mime: str(h.mime, 60) });
        return;
      case 'ask-stop':
        s.run?.abort();
        return;
      case 'ask-reset':
        this.assistant.forget(s.device?.id ?? s.id);
        return;
      case 'enable-https':
        void this.enableHttpsForPhone(s);
        return;
    }
  }

  private async enableHttpsForPhone(s: Session) {
    if (!this.store.settings.remote) {
      this.store.settings.remote = true;
      this.store.save();
      this.tunnel.start();
      this.deskUpdate();
    } else if (this.tunnel.status.state !== 'on' && this.tunnel.status.state !== 'starting') {
      this.tunnel.start();
    }
    for (let i = 0; i < 60; i++) {
      if (s.state !== 'ready') return;
      if (this.tunnel.status.state === 'on' && this.tunnel.status.url) {
        this.rotateToken();
        this.send(s, { t: 'https-ready', url: this.pairingUrl() });
        return;
      }
      if (this.tunnel.status.state === 'error') {
        this.send(s, { t: 'https-error', msg: this.tunnel.status.error ?? 'Could not open HTTPS tunnel' });
        return;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    this.send(s, { t: 'https-error', msg: 'Timed out opening HTTPS connection. Try installing the DeCom Android app instead.' });
  }

  private async runAssistant(s: Session, req: { text?: string; audio?: Uint8Array; mime?: string }) {
    s.run?.abort();
    const ctl = new AbortController();
    s.run = ctl;
    const emit = (e: AgentEvent) => {
      if (ctl.signal.aborted && e.op !== 'state') return;
      const { audio, ...rest } = e as AgentEvent & { audio?: Uint8Array };
      this.send(s, { t: 'agent', ...rest }, audio);
      if (e.op === 'heard' || e.op === 'step' || e.op === 'reply' || e.op === 'error') {
        this.feed.unshift({ at: Date.now(), device: s.name, kind: e.op, text: e.op === 'error' ? e.msg : e.text });
        this.feed.length = Math.min(this.feed.length, 40);
        this.deskUpdate();
      }
    };
    try {
      if (!this.assistant.configured) {
        throw new Error('The voice assistant needs a Gemini API key. Add it in the DeCom window on the computer (Settings → Assistant).');
      }
      let reply = '';
      if (req.audio) {
        this.log('action', 'Spoke to the assistant', s.name);
        const res = await this.assistant.runVoice(s.device?.id ?? s.id, this.pcName, req.audio, req.mime ?? 'audio/webm', emit, ctl.signal);
        if (res.silent) {
          emit({ op: 'silent' });
          return;
        }
        reply = res.reply;
      } else {
        const text = (req.text ?? '').trim();
        if (!text) return;
        emit({ op: 'heard', text });
        this.log('action', `Asked the assistant (${text.length} characters)`, s.name);
        reply = await this.assistant.run(s.device?.id ?? s.id, this.pcName, text, emit, ctl.signal);
      }
      emit({ op: 'state', state: 'speaking' });
      const voice = await this.assistant.speak(reply, ctl.signal).catch((e) => {
        this.log('warn', `Voice failed: ${(e as Error).message}`);
        return null;
      });
      emit({ op: 'reply', text: reply, audio: voice?.audio, mime: voice?.mime });
    } catch (e) {
      const msg = (e as Error).message;
      if (msg !== 'stopped' && !ctl.signal.aborted) {
        emit({ op: 'error', msg });
        this.log('warn', `Assistant: ${msg}`, s.name);
      }
    } finally {
      if (s.run === ctl) s.run = undefined;
      this.send(s, { t: 'agent', op: 'state', state: 'idle' });
    }
  }

  private async testAi() {
    try {
      const ai = this.store.settings.ai;
      if (this.assistant.usingGemini) {
        const { model } = await this.assistant.testGemini();
        let elevenNote = '';
        const hasEleven = !!(this.store.getSecret('elevenlabs') || process.env.ELEVENLABS_API_KEY);
        if (hasEleven) {
          try {
            const voices = await this.assistant.listElevenVoices();
            if (voices.length) ai.elevenVoices = voices;
            elevenNote = ` · ElevenLabs ready (${voices.length || 'active'} voices)`;
          } catch (ee) {
            elevenNote = ` · ElevenLabs error: ${(ee as Error).message}`;
          }
        }
        this.store.save();
        this.aiTest = { ok: !elevenNote.includes('error:'), msg: `Gemini verified (${model})${elevenNote}.`, at: Date.now() };
        this.log('info', `Gemini key verified (${model})`);
      } else {
        const models = await this.assistant.listModels();
        ai.available = models.filter((m) => /^(gpt|o\d|whisper|tts|chatgpt)/.test(m));
        if (!models.includes(ai.chatModel)) ai.chatModel = pickModel(models, MODEL_PREFS.chat, ai.chatModel);
        if (!models.includes(ai.sttModel)) ai.sttModel = pickModel(models, MODEL_PREFS.stt, ai.sttModel);
        if (!models.includes(ai.ttsModel)) ai.ttsModel = pickModel(models, MODEL_PREFS.tts, ai.ttsModel);
        this.store.save();
        this.aiTest = { ok: true, msg: `Key works. Using ${ai.chatModel}.`, at: Date.now() };
        this.log('info', 'OpenAI key verified');
      }
    } catch (e) {
      this.aiTest = { ok: false, msg: (e as Error).message, at: Date.now() };
    }
    this.deskUpdate();
  }

  private handleFile(s: Session, h: Header, body: Uint8Array) {
    const id = `${s.id}-${str(h.id, 32)}`;
    try {
      if (h.op === 'start') {
        this.inbox.start(id, str(h.name, 255), Number(h.size), MAX_FILE_BYTES);
        s.files.add(id);
      } else if (h.op === 'chunk') {
        const got = this.inbox.chunk(id, body);
        if (h.ack) this.send(s, { t: 'file', op: 'progress', id: h.id, got });
      } else if (h.op === 'end') {
        s.files.delete(id);
        const f = this.inbox.finish(id);
        this.received.unshift({ at: Date.now(), name: f.name, path: f.path, size: f.size, device: s.name });
        if (this.received.length > 30) this.received.pop();
        this.log('action', `Sent a file: ${f.name} (${fmtBytes(f.size)})`, s.name);
        this.host.notify?.('DeCom', `Received ${f.name} from ${s.name}`);
        this.send(s, { t: 'file', op: 'done', id: h.id, name: f.name });
      } else if (h.op === 'abort') {
        s.files.delete(id);
        this.inbox.abort(id);
      }
    } catch (e) {
      s.files.delete(id);
      this.inbox.abort(id);
      this.send(s, { t: 'file', op: 'error', id: h.id, msg: (e as Error).message });
    }
  }

  private async handleRtc(s: Session, h: Header) {
    if (h.op === 'start') {
      if (this.paused) return this.send(s, { t: 'paused', on: true });
      const sourceId = this.host.sourceId ? await this.host.sourceId(str(h.d, 64)) : null;
      if (!sourceId || !this.streamer) {
        this.send(s, { t: 'rtc', op: 'unavailable' });
        return;
      }
      s.streaming = true;
      this.toStreamer({ t: 'start', sid: s.id, sourceId, maxW: clamp(h.w, 320, 3840) | 0, fps: clamp(h.fps, 5, 60) | 0 });
      if (!s.inputCount) this.log('info', 'Started watching the screen', s.name);
    } else if (h.op === 'answer') {
      this.toStreamer({ t: 'answer', sid: s.id, sdp: str(h.sdp, 20000) });
    } else if (h.op === 'ice') {
      this.toStreamer({ t: 'ice', sid: s.id, cand: h.cand });
    } else if (h.op === 'stop') {
      s.streaming = false;
      this.toStreamer({ t: 'stop', sid: s.id });
    }
  }

  // ---------------------------------------------------------------- streamer (hidden window doing WebRTC capture)

  private onStreamer(ws: WebSocket) {
    this.streamer?.close();
    this.streamer = ws;
    this.log('info', 'Screen streamer ready');
    ws.on('message', (data) => {
      let m: Header;
      try {
        m = JSON.parse(data.toString());
      } catch {
        return;
      }
      const s = this.sessions.get(str(m.sid, 32));
      if (!s || s.state !== 'ready') return;
      if (m.t === 'offer') this.send(s, { t: 'rtc', op: 'offer', sdp: m.sdp });
      else if (m.t === 'ice') this.send(s, { t: 'rtc', op: 'ice', cand: m.cand });
      else if (m.t === 'error') this.send(s, { t: 'rtc', op: 'unavailable', msg: m.msg });
    });
    ws.on('close', () => {
      if (this.streamer === ws) this.streamer = null;
    });
  }

  private toStreamer(m: Header) {
    if (this.streamer?.readyState === this.streamer?.OPEN) this.streamer?.send(JSON.stringify(m));
  }

  // ---------------------------------------------------------------- desk (the desktop window)

  private onDesk(ws: WebSocket) {
    this.desks.add(ws);
    void this.sendDeskState(ws);
    ws.on('message', (data) => {
      let m: Header;
      try {
        m = JSON.parse(data.toString());
      } catch {
        return;
      }
      this.onDeskCommand(m);
    });
    ws.on('close', () => this.desks.delete(ws));
  }

  private onDeskCommand(m: Header) {
    switch (m.t) {
      case 'approve':
        this.resolvePending(str(m.id, 32), true);
        break;
      case 'deny':
        this.resolvePending(str(m.id, 32), false, 'denied on PC');
        break;
      case 'revoke': {
        const id = str(m.id, 64);
        const dev = this.store.device(id);
        if (!dev) break;
        this.store.removeDevice(id);
        for (const s of this.sessions.values()) {
          if (s.device?.id === id) {
            this.send(s, { t: 'revoked' });
            s.ws.close();
          }
        }
        this.log('security', 'Device removed; its key no longer works', dev.name);
        break;
      }
      case 'kick': {
        const s = this.sessions.get(str(m.id, 32));
        s?.ws.close();
        break;
      }
      case 'pause':
        this.setPaused(!!m.on);
        break;
      case 'rotate':
        this.rotateToken();
        this.log('security', 'Pairing QR code replaced');
        break;
      case 'settings': {
        const st = this.store.settings;
        if (typeof m.approveQr === 'boolean') st.approveQr = m.approveQr;
        if (typeof m.allowCodePairing === 'boolean') st.allowCodePairing = m.allowCodePairing;
        if (typeof m.pcName === 'string' && m.pcName.trim()) st.pcName = m.pcName.trim().slice(0, 40);
        if (typeof m.remote === 'boolean' && m.remote !== st.remote) {
          st.remote = m.remote;
          if (m.remote) this.tunnel.start();
          else this.tunnel.stop();
        }
        this.store.save();
        this.deskUpdate();
        break;
      }
      case 'ai-key': {
        if (typeof m.gemini === 'string') this.store.setSecret('gemini', m.gemini.trim());
        if (typeof m.openai === 'string') this.store.setSecret('openai', m.openai.trim());
        if (typeof m.elevenlabs === 'string') this.store.setSecret('elevenlabs', m.elevenlabs.trim());
        this.aiTest = null;
        if (this.assistant.configured) void this.testAi();
        this.deskUpdate();
        this.broadcastFeatures();
        break;
      }
      case 'ai-test':
        void this.testAi();
        break;
      case 'ai-settings': {
        const ai = this.store.settings.ai;
        for (const k of ['geminiModel', 'geminiVoice', 'elevenVoice', 'elevenModel', 'chatModel', 'sttModel', 'ttsModel', 'ttsVoice'] as const) {
          if (typeof m[k] === 'string') ai[k] = (m[k] as string).trim().slice(0, 80);
        }
        this.store.save();
        this.deskUpdate();
        break;
      }
      case 'reveal': {
        const f = this.received.find((r) => r.path === m.path);
        this.host.revealFile?.(f ? f.path : this.inbox.dir);
        break;
      }
    }
  }

  private broadcastFeatures() {
    for (const s of this.sessions.values()) if (s.state === 'ready') this.send(s, { t: 'features', assistant: this.assistant.configured });
  }

  setPaused(on: boolean) {
    this.paused = on;
    if (on) for (const s of this.sessions.values()) s.run?.abort();
    for (const s of this.sessions.values()) {
      if (s.state === 'ready') this.send(s, { t: 'paused', on });
      if (on && s.streaming) {
        s.streaming = false;
        this.toStreamer({ t: 'stop', sid: s.id });
      }
    }
    this.log('security', on ? 'Remote control paused on this PC' : 'Remote control resumed');
  }

  private deskUpdate() {
    if (this.deskTimer || !this.desks?.size) return;
    this.deskTimer = setTimeout(() => {
      this.deskTimer = null;
      for (const d of this.desks) void this.sendDeskState(d);
    }, 60);
  }

  async deskState() {
    const addrs = lanAddresses();
    const url = this.pairingUrl(addrs[0]);
    return {
      t: 'state',
      pc: { name: this.pcName, fp: this.fp, port: this.port, input: this.input.kind },
      addresses: addrs,
      qr: { url, svg: await QRCode.toString(url, { type: 'svg', errorCorrectionLevel: 'M', margin: 0, color: { dark: '#06070d', light: '#f3efe7' } }), expires: this.token.expires },
      paused: this.paused,
      settings: this.store.settings,
      sessions: [...this.sessions.values()]
        .filter((s) => s.state === 'ready')
        .map((s) => ({ id: s.id, name: s.name, ip: s.ip, since: s.connectedAt, deviceId: s.device?.id, inputs: s.inputCount, streaming: s.streaming })),
      devices: this.store.devices.map(({ key: _k, ...d }) => d),
      pending: [...this.pending.values()].map((p) => ({ id: p.id, name: p.name, sas: p.sas, viaQr: p.viaQr, ip: p.session.ip, at: p.at })),
      peers: this.discovery?.list() ?? [],
      received: this.received,
      inbox: this.inbox.dir,
      logs: this.logs.slice(0, 80),
      streamer: !!this.streamer,
      feed: this.feed,
      tunnel: this.tunnel.status,
      ai: {
        configured: this.assistant.configured,
        usingGemini: this.assistant.usingGemini,
        geminiHint: hint(this.store.getSecret('gemini') || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || ''),
        geminiFromEnv: !this.store.getSecret('gemini') && !!(process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY),
        keyHint: hint(this.store.getSecret('openai') || process.env.OPENAI_API_KEY || ''),
        fromEnv: !this.store.getSecret('openai') && !!process.env.OPENAI_API_KEY,
        elevenHint: hint(this.store.getSecret('elevenlabs') || process.env.ELEVENLABS_API_KEY || ''),
        elevenFromEnv: !this.store.getSecret('elevenlabs') && !!process.env.ELEVENLABS_API_KEY,
        geminiModels: GEMINI_MODELS,
        geminiVoices: GEMINI_VOICES,
        presetVoices: ELEVEN_PRESET_VOICES,
        settings: this.store.settings.ai,
        test: this.aiTest,
        encrypted: this.opts.secretsEncrypted ?? false,
      },
    };
  }

  private async sendDeskState(ws: WebSocket) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(await this.deskState()));
  }
}

/**
 * Request relayed by an internet tunnel. Relays connect from 127.0.0.1 like the desk window does, so
 * tell them apart by what they carry: Cloudflare adds its headers, and every relay keeps its own public
 * Host name, while the desk window always asks for 127.0.0.1 / localhost.
 */
function viaTunnel(req: http.IncomingMessage) {
  if (req.headers['cf-connecting-ip'] || req.headers['cf-ray'] || req.headers['x-forwarded-for'] || req.headers['forwarded']) return true;
  const host = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
  return !['127.0.0.1', 'localhost', '[::1]'].includes(host);
}

function hint(key: string) {
  return key ? `${key.slice(0, 3)}…${key.slice(-4)}` : '';
}

function ws_send_plain(ws: WebSocket, m: object) {
  try {
    ws.send(JSON.stringify(m));
  } catch {
    /* ignore */
  }
}

export function fmtBytes(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
