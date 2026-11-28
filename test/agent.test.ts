import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { Agent } from '../agent/agent';
import { DryRunInput } from '../agent/input';
import { Store } from '../agent/store';
import { safeFileName } from '../agent/files';
import { PcConnection, type SavedComputer } from '../src/phone/conn';

// Node 24 has a global WebSocket, which the phone code uses.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-test-'));
const dist = path.join(tmp, 'dist');
fs.mkdirSync(dist);
fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>phone</title>');
fs.writeFileSync(path.join(dist, 'desk.html'), '<!doctype html><title>desk</title>');
const PORT = 18642 + Math.floor(Math.random() * 500);
const input = new DryRunInput();
let agent: Agent;

const displays = [{ id: '1', label: 'Main', width: 1920, height: 1080, primary: true, phys: { x: 0, y: 0, w: 1920, h: 1080 } }];

beforeAll(async () => {
  agent = new Agent({
    port: PORT,
    bind: '127.0.0.1',
    distDir: dist,
    input,
    host: { displays: async () => displays },
    store: new Store(path.join(tmp, 'state')),
    inboxDir: path.join(tmp, 'inbox'),
    discovery: false,
  });
  await agent.listen();
});
afterAll(async () => {
  await agent.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function qrTarget() {
  const frag = new URL(agent.pairingUrl('127.0.0.1')).hash.slice(1).replace(/^pair&/, '');
  const p = new URLSearchParams(frag);
  return { addr: `127.0.0.1:${PORT}`, pub: p.get('k')!, token: p.get('t')!, name: p.get('n')! };
}

function waitFor(conn: PcConnection, kinds: string[], ms = 5000) {
  return new Promise<PcConnection['state']>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${kinds} (now ${conn.state.kind})`)), ms);
    const check = () => {
      if (kinds.includes(conn.state.kind)) {
        clearTimeout(t);
        off();
        resolve(conn.state);
      }
    };
    const off = conn.onState(check);
    check();
  });
}
const until = async (fn: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('condition not met');
    await new Promise((r) => setTimeout(r, 20));
  }
};

let paired: SavedComputer;

describe('pairing and control', () => {
  test('scan QR → paired and connected, QR is single-use', async () => {
    const target = qrTarget();
    const conn = new PcConnection({ pair: target });
    let saved: SavedComputer | null = null;
    conn.onPaired = (c) => (saved = c);
    await waitFor(conn, ['ready']);
    expect(saved).not.toBeNull();
    paired = saved!;
    expect(paired.fp).toBe(agent.fp);
    expect(conn.welcome?.displays[0].id).toBe('1');
    conn.close();

    // Same QR again: token was rotated, so the handshake fails
    const again = new PcConnection({ pair: target });
    const st = await waitFor(again, ['error']);
    expect(st.kind === 'error' && st.code).toBe('auth-failed');
    again.close();
  });

  test('resume with saved device key, then drive input', async () => {
    const conn = new PcConnection({ computer: paired });
    await waitFor(conn, ['ready']);
    input.events.length = 0;
    conn.send({ t: 'm', x: 12, y: -4 });
    conn.send({ t: 'c', b: 0, n: 2 });
    conn.send({ t: 'text', s: 'secret password' });
    conn.send({ t: 'key', k: 'c', mods: ['ctrl', 'evil'] });
    conn.send({ t: 'key', k: 'rm -rf', mods: [] });
    conn.send({ t: 'tap', d: '1', x: 0.5, y: 0.5, b: 0 });
    conn.send({ t: 'media', a: 'volup' });
    conn.send({ t: 'url', url: 'file:///C:/Windows/System32/cmd.exe' });
    conn.send({ t: 'url', url: 'example.com/page' });
    conn.send({ t: 'sys', a: 'format-disk' });
    await until(() => input.events.some((e) => e.startsWith('open https://example.com')));
    await until(() => input.events.some((e) => e.startsWith('click')) && input.events.some((e) => e.startsWith('moveAbs')));
    expect(input.events).toContain('move 12 -4');
    expect(input.events).toContain('click 0 x2');
    expect(input.events).toContain('type 15 chars');
    expect(input.events).toContain('key 0x11+0x43'); // ctrl+c, unknown modifier dropped
    expect(input.events.find((e) => e.startsWith('moveAbs'))).toBe('moveAbs 32768 32768');
    expect(input.events).toContain('key 0xaf');
    expect(input.events.some((e) => e.includes('file:'))).toBe(false);
    expect(input.events.some((e) => e.includes('format'))).toBe(false);
    expect(input.events.some((e) => e.includes('rm'))).toBe(false);
    // the PC log never contains typed text
    const state = await agent.deskState();
    expect(JSON.stringify(state.logs)).not.toContain('secret password');
    conn.close();
  });

  test('pause blocks input; revoking the device kills its key', async () => {
    const conn = new PcConnection({ computer: paired });
    await waitFor(conn, ['ready']);
    agent.setPaused(true);
    input.events.length = 0;
    conn.send({ t: 'c', b: 0, n: 1 });
    await new Promise((r) => setTimeout(r, 150));
    expect(input.events).toEqual([]);
    agent.setPaused(false);

    // revoke through the desk command path
    (agent as unknown as { onDeskCommand(m: object): void }).onDeskCommand({ t: 'revoke', id: paired.deviceId });
    const st = await waitFor(conn, ['error']);
    expect(st.kind === 'error' && st.code).toBe('revoked');
    const again = new PcConnection({ computer: paired });
    const st2 = await waitFor(again, ['error']);
    expect(st2.kind === 'error' && st2.code).toBe('unknown-device');
    again.close();
  });

  test('pairing without the QR needs approval on the PC (and shows matching codes)', async () => {
    const t = qrTarget();
    const conn = new PcConnection({ pair: { addr: t.addr, pub: t.pub } });
    const st = await waitFor(conn, ['pending']);
    const state = await agent.deskState();
    expect(state.pending).toHaveLength(1);
    expect(st.kind === 'pending' && st.sas).toBe(state.pending[0].sas);
    (agent as unknown as { onDeskCommand(m: object): void }).onDeskCommand({ t: 'approve', id: state.pending[0].id });
    await waitFor(conn, ['ready']);
    paired = conn.computer!;
    conn.close();
  });

  test('file transfer is saved with a safe name and Mark-of-the-Web', async () => {
    const conn = new PcConnection({ computer: paired });
    await waitFor(conn, ['ready']);
    const done = new Promise<string>((resolve) =>
      conn.on((h) => {
        if (h.t === 'file' && h.op === 'done') resolve(String(h.name));
      }),
    );
    const data = new TextEncoder().encode('hello from the phone');
    conn.send({ t: 'file', op: 'start', id: 'f1', name: '../../evil\\photo.jpg', size: data.length });
    conn.send({ t: 'file', op: 'chunk', id: 'f1' }, data);
    conn.send({ t: 'file', op: 'end', id: 'f1' });
    const name = await done;
    expect(name).toBe('_.._evil_photo.jpg'); // separators neutralized, stays inside the inbox
    const saved = path.join(tmp, 'inbox', name);
    expect(fs.readFileSync(saved, 'utf8')).toBe('hello from the phone');
    if (process.platform === 'win32') expect(fs.readFileSync(`${saved}:Zone.Identifier`, 'utf8')).toContain('ZoneId=3');
    conn.close();
  });

  test('impostor PC with a different identity is refused', async () => {
    const fake = { ...paired, pub: qrTarget().pub.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) };
    const conn = new PcConnection({ computer: fake });
    const st = await waitFor(conn, ['error']);
    expect(st.kind === 'error' && ['identity-mismatch', 'auth-failed'].includes(st.code)).toBe(true);
    conn.close();
  });

  test('desk endpoints are loopback + token only', async () => {
    const bad = new WebSocket(`ws://127.0.0.1:${PORT}/desk-ws?token=wrong`);
    const res = await new Promise<string>((r) => {
      bad.on('open', () => r('open'));
      bad.on('error', () => r('refused'));
    });
    expect(res).toBe('refused');
    const evil = new WebSocket(`ws://127.0.0.1:${PORT}/desk-ws?token=${agent.deskToken}`, { headers: { Origin: 'http://evil.example' } });
    const res2 = await new Promise<string>((r) => {
      evil.on('open', () => r('open'));
      evil.on('error', () => r('refused'));
    });
    expect(res2).toBe('refused');
    const good = new WebSocket(`ws://127.0.0.1:${PORT}/desk-ws?token=${agent.deskToken}`);
    const first = await new Promise<string>((r) => good.on('message', (d) => r(d.toString())));
    const st = JSON.parse(first);
    expect(st.t).toBe('state');
    expect(st.qr.svg).toContain('<svg');
    expect(JSON.stringify(st.devices)).not.toContain('"key"');
    good.close();
  });

  test('path traversal over HTTP is blocked', async () => {
    const r = await fetch(`http://127.0.0.1:${PORT}/..%2f..%2fpackage.json`);
    expect([403, 404]).toContain(r.status);
    const ok = await fetch(`http://127.0.0.1:${PORT}/`);
    expect(ok.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });
});

describe('file names', () => {
  test('sanitizes dangerous names', () => {
    expect(safeFileName('CON')).toMatch(/^file_/);
    expect(safeFileName('a/b\\c:d*?.txt')).toBe('a_b_c_d__.txt');
    expect(safeFileName('photo\u202egpj.exe')).toBe('photo_gpj.exe');
    expect(safeFileName('   ')).toMatch(/^file_/);
  });
});
