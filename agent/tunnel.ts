import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Internet mode: a free relay gives this computer a public https address, so a phone on any
 * network can reach it. Two relays, both free and account-less, tried in order:
 *   1. Cloudflare quick tunnel  (https://<random>.trycloudflare.com, needs the bundled cloudflared)
 *   2. localhost.run over SSH   (https://<random>.lhr.life, uses the SSH client built into Windows)
 * Relays only carry bytes: everything inside is end-to-end encrypted between phone and PC.
 */
export type TunnelState = { state: 'off' | 'starting' | 'on' | 'error'; url: string | null; error: string | null; via: string | null };

type Relay = { name: string; cmd: () => { bin: string; args: string[] } | null; url: RegExp; refused: RegExp };

function onPath(exe: string, extra: string[] = []): string | null {
  for (const c of extra) if (c && fs.existsSync(c)) return c;
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const p = path.join(dir, exe);
    if (dir && fs.existsSync(p)) return p;
  }
  return null;
}

export function findCloudflared(extra: string[] = []): string | null {
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  return onPath(exe, [...extra, resources ? path.join(resources, exe) : '', path.join(process.cwd(), 'vendor', exe)]);
}

export function findSsh(): string | null {
  if (process.platform !== 'win32') return onPath('ssh');
  return onPath('ssh.exe', [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe')]);
}

/** How long a relay may take to hand out an address before we try the next one. */
const URL_TIMEOUT = 20_000;

export class Tunnel {
  status: TunnelState = { state: 'off', url: null, error: null, via: null };
  private proc: ChildProcess | null = null;
  private wanted = false;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private pick = 0;
  private relays: Relay[];

  constructor(
    cloudflared: () => string | null,
    port: number,
    stateDir: string,
    private onChange: () => void,
    private log: (m: string) => void,
  ) {
    const target = `127.0.0.1:${port}`;
    this.relays = [
      {
        name: 'Cloudflare',
        cmd: () => {
          const bin = cloudflared();
          return bin ? { bin, args: ['tunnel', '--no-autoupdate', '--url', `http://${target}`] } : null;
        },
        url: /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/,
        refused: /failed to request quick Tunnel/i,
      },
      {
        name: 'localhost.run',
        cmd: () => {
          const bin = findSsh();
          if (!bin) return null;
          return {
            bin,
            args: [
              '-T',
              '-o', 'BatchMode=yes',
              '-o', 'StrictHostKeyChecking=accept-new',
              '-o', `UserKnownHostsFile=${path.join(stateDir, 'relay_known_hosts')}`,
              '-o', 'ServerAliveInterval=20',
              '-o', 'ExitOnForwardFailure=yes',
              '-R', `80:${target}`,
              'nokey@localhost.run',
            ],
          };
        },
        url: /https:\/\/[a-z0-9.-]+\.lhr\.life/,
        // only ssh's own error lines, not localhost.run's banner (which mentions "permission denied")
        refused: /^(ssh: .*|.*Permission denied \(publickey.*|.*Connection (refused|timed out).*)$/m,
      },
    ];
  }

  private set(s: Partial<TunnelState>) {
    this.status = { ...this.status, ...s };
    this.onChange();
  }

  start() {
    this.wanted = true;
    if (this.proc) return;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.launch(0);
  }

  /** Try relays starting at the last one that worked; `tried` counts how many failed this round. */
  private launch(tried: number): void {
    if (!this.wanted) return;
    if (tried >= this.relays.length) {
      this.failures++;
      this.set({ state: 'error', url: null, via: null, error: 'This network blocks the free relays. Retrying…' });
      this.retry = setTimeout(() => this.launch(0), Math.min(60_000, 5000 * this.failures));
      return;
    }
    const relay = this.relays[(this.pick + tried) % this.relays.length];
    const c = relay.cmd();
    if (!c) return this.launch(tried + 1);
    if (this.status.state !== 'on') this.set({ state: 'starting', url: null, error: null, via: relay.name });

    const p = spawn(c.bin, c.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = p;
    let gotUrl = false;
    let moved = false;
    const next = () => {
      if (moved) return;
      moved = true;
      clearTimeout(timer);
      if (this.proc === p) this.proc = null;
      p.kill();
      this.log(`${relay.name} relay unavailable on this network, trying the next one`);
      this.launch(tried + 1);
    };
    const timer = setTimeout(next, URL_TIMEOUT);
    const onData = (buf: Buffer) => {
      const text = buf.toString();
      if (!gotUrl && relay.refused.test(text)) return next();
      const m = text.match(relay.url);
      if (m && this.status.url !== m[0]) {
        gotUrl = true;
        clearTimeout(timer);
        this.failures = 0;
        this.pick = this.relays.indexOf(relay);
        this.set({ state: 'on', url: m[0], error: null, via: relay.name });
        this.log(`Internet access on at ${m[0]} (${relay.name})`);
      }
    };
    p.stdout?.on('data', onData);
    p.stderr?.on('data', onData);
    p.on('error', () => this.proc === p && next());
    p.on('exit', () => {
      clearTimeout(timer);
      if (this.proc !== p) return;
      if (!gotUrl) return next();
      this.proc = null;
      if (!this.wanted) return;
      // was working and dropped (network change, sleep, rotated address): reconnect
      this.set({ state: 'starting', url: null, error: null });
      this.retry = setTimeout(() => this.launch(0), 2000);
    });
  }

  stop() {
    this.wanted = false;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    const p = this.proc;
    this.proc = null;
    p?.kill();
    this.set({ state: 'off', url: null, error: null, via: null });
  }
}
