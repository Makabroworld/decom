// DeCom without Electron: `npm run headless -- [--dry-run] [--local] [--port N]`.
// No screen streaming (that needs the desktop app); useful for tests and for
// trying the phone UI. --dry-run records input instead of performing it.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { Agent } from './agent';
import { findCloudflared } from './tunnel';
import { Store } from './store';
import { DryRunInput, WindowsInput, type InputDriver } from './input';
import { DEFAULT_PORT } from '../shared/protocol';

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const here = path.dirname(fileURLToPath(import.meta.url));
const port = Number(opt('port') ?? DEFAULT_PORT);
const dry = flag('dry-run') || process.platform !== 'win32';

let input: InputDriver;
if (dry) input = new DryRunInput((e) => console.log(`  [dry-run] ${e}`));
else {
  const w = new WindowsInput((m) => console.log(m));
  await w.ready;
  input = w;
}

const store = new Store(opt('data'));
if (opt('name')) {
  store.settings.pcName = opt('name')!;
  store.save();
}

const agent = new Agent({
  port,
  bind: flag('local') ? '127.0.0.1' : '0.0.0.0',
  distDir: path.resolve(here, '..', 'dist'),
  cloudflared: findCloudflared([path.resolve(here, '..', 'vendor', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared')]) ?? undefined,
  input,
  discovery: !flag('local'),
  store,
  inboxDir: opt('inbox'),
  host: {
    async displays() {
      const vs = await input.virtualScreen();
      return [{ id: 'all', label: 'Screen', width: vs.w, height: vs.h, primary: true, phys: vs }];
    },
    snapshot: input.snapshot ? (_d, maxW) => input.snapshot!(maxW) : undefined,
  },
  log: (m) => console.log(m),
});
await agent.listen();
const url = agent.pairingUrl(flag('local') ? '127.0.0.1' : undefined);
console.log(`\nDeCom (headless${dry ? ', dry-run' : ''})`);
console.log(`Desk (dev preview only; the real window is the Electron app):  http://127.0.0.1:${port}/desk.html?token=${agent.deskToken}`);
console.log(`Pair:  ${url}\n`);
if (!flag('no-qr')) console.log(await QRCode.toString(url, { type: 'utf8', errorCorrectionLevel: 'L', small: true } as QRCode.QRCodeToStringOptions));
process.on('SIGINT', () => void agent.close().then(() => process.exit(0)));
