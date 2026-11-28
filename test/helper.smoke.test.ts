// Real Windows input helper. Opt-in: PD_SMOKE=1 npx vitest run test/helper.smoke.test.ts
// Moves the cursor 40px right and back; reads (does not print) the clipboard length.
import { test, expect } from 'vitest';
import { WindowsInput } from '../agent/input';

test.skipIf(!process.env.PD_SMOKE)('windows helper round trip', async () => {
  const t0 = Date.now();
  const w = new WindowsInput((m) => console.log('[log]', m));
  await w.ready;
  console.log('ready in', Date.now() - t0, 'ms');
  console.log('virtual screen', await w.virtualScreen());
  const a = await w.cursor();
  w.move(40, 0);
  const b = await w.cursor();
  w.move(-40, 0);
  const c = await w.cursor();
  console.log('cursor', a, '->', b, '->', c);
  expect(b.x).not.toBe(a.x);
  const t1 = performance.now();
  for (let i = 0; i < 200; i++) await w.cursor();
  console.log('round trip avg', ((performance.now() - t1) / 200).toFixed(2), 'ms');
  console.log('clipboard text length', (await w.getClipboard()).length);
  w.close();
}, 30000);
