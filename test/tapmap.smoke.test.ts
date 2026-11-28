// Opt-in: PD_PAIR_URL=<pairing link printed by the app> npx vitest run test/tapmap.smoke.test.ts
// Pairs like a phone, then sends a pointer *move* (no click) to the centre of the
// main display and checks where the real cursor ended up.
import { expect, test } from 'vitest';
import { PcConnection } from '../src/phone/conn';
import { WindowsInput } from '../agent/input';

test.skipIf(!process.env.PD_PAIR_URL)('tap lands on the right physical pixel', async () => {
  const u = new URL(process.env.PD_PAIR_URL!);
  const p = new URLSearchParams(u.hash.slice('#pair&'.length));
  const conn = new PcConnection({ pair: { addr: `127.0.0.1:${u.port}`, pub: p.get('k')!, token: p.get('t')!, name: 'test' } });
  await new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error(`state ${conn.state.kind}`)), 8000);
    conn.onState(() => conn.state.kind === 'ready' && (clearTimeout(t), res()));
  });
  const d = conn.displays.find((x) => x.primary)!;
  console.log('displays', conn.displays);
  const helper = new WindowsInput();
  await helper.ready;
  const errs: number[] = [];
  for (const [x, y] of [[0.25, 0.25], [0.5, 0.5], [0.75, 0.6]]) {
    conn.send({ t: 'tap', d: d.id, x, y, op: 'move' });
    await new Promise((r) => setTimeout(r, 300));
    const at = await helper.cursor();
    const ex = { x: x * (d.width - 1), y: y * (d.height - 1) };
    console.log('cursor at', at, 'expected', ex);
    errs.push(Math.hypot(at.x - ex.x, at.y - ex.y));
  }
  helper.close();
  conn.close();
  expect(Math.max(...errs)).toBeLessThan(4);
}, 20000);
