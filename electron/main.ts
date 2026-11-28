import { app, BrowserWindow, safeStorage, desktopCapturer, Menu, nativeImage, Notification, screen, session, shell, Tray } from 'electron';
import path from 'node:path';
import { Agent, type Host, type HostDisplay } from '../agent/agent';
import { DryRunInput, WindowsInput, type InputDriver } from '../agent/input';
import { Store, type SecretBox } from '../agent/store';
import { DEFAULT_PORT } from '../shared/protocol';
import { ICON_PNG_BASE64 } from './icon';

const args = process.argv.slice(1);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const DRY_RUN = flag('dry-run') || process.platform !== 'win32';
const PORT = Number(opt('port') ?? process.env.PD_PORT ?? DEFAULT_PORT);
const HIDDEN = flag('hidden');
const LOCAL = flag('local');

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => showDesk());
  app.whenReady().then(start).catch((e) => {
    console.error(e);
    app.quit();
  });
}

let agent: Agent;
let desk: BrowserWindow | null = null;
let streamer: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
const icon = nativeImage.createFromBuffer(Buffer.from(ICON_PNG_BASE64, 'base64'));

function displays(): HostDisplay[] {
  const all = screen.getAllDisplays();
  const primary = screen.getPrimaryDisplay().id;
  return all.map((d, i) => {
    const phys = process.platform === 'win32' ? screen.dipToScreenRect(null, d.bounds) : d.bounds;
    return {
      id: String(d.id),
      label: all.length > 1 ? `Screen ${i + 1}${d.id === primary ? ' (main)' : ''}` : 'Screen',
      width: Math.round(d.size.width * d.scaleFactor),
      height: Math.round(d.size.height * d.scaleFactor),
      primary: d.id === primary,
      phys: { x: phys.x, y: phys.y, w: phys.width, h: phys.height },
    };
  });
}

const host: Host = {
  displays: async () => displays(),
  async sourceId(displayId) {
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
    const s = sources.find((v) => v.display_id === displayId) ?? sources[0];
    return s?.id ?? null;
  },
  async snapshot(displayId, maxWidth) {
    const d = displays().find((v) => v.id === displayId) ?? displays()[0];
    const scale = Math.min(1, maxWidth / d.width);
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: Math.round(d.width * scale), height: Math.round(d.height * scale) },
    });
    const s = sources.find((v) => v.display_id === displayId) ?? sources[0];
    return s ? new Uint8Array(s.thumbnail.toJPEG(70)) : null;
  },
  revealFile(p) {
    if (/\.[^\\/]+$/.test(p)) shell.showItemInFolder(p);
    else void shell.openPath(p);
  },
  notify(title, body) {
    if (Notification.isSupported()) new Notification({ title, body, icon }).show();
  },
  showDesk: () => showDesk(),
};

function uiUrl(page: string) {
  return `http://127.0.0.1:${PORT}/${page}?token=${encodeURIComponent(agent.deskToken)}`;
}

function lockDown(win: BrowserWindow) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(`http://127.0.0.1:${PORT}/`)) e.preventDefault();
  });
}

function showDesk() {
  if (!desk) {
    desk = new BrowserWindow({
      width: 1240,
      height: 800,
      minWidth: 860,
      minHeight: 600,
      title: 'DeCom',
      icon,
      backgroundColor: '#06070d',
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#06070d', symbolColor: '#c2bfb8', height: 40 },
      autoHideMenuBar: true,
      webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
    });
    lockDown(desk);
    void desk.loadURL(uiUrl('desk.html'));
    desk.on('close', (e) => {
      if (!quitting) {
        e.preventDefault();
        desk?.hide();
      }
    });
    desk.on('closed', () => (desk = null));
  }
  if (desk.isMinimized()) desk.restore();
  desk.show();
  desk.focus();
}

function startStreamer() {
  streamer = new BrowserWindow({
    show: false,
    width: 320,
    height: 240,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false },
  });
  lockDown(streamer);
  void streamer.loadURL(uiUrl('streamer.html'));
  streamer.on('closed', () => {
    streamer = null;
    if (!quitting) setTimeout(startStreamer, 1000);
  });
}

function buildTray() {
  tray = new Tray(icon.resize({ width: 16, height: 16 }));
  tray.setToolTip('DeCom');
  const refresh = () =>
    tray?.setContextMenu(
      Menu.buildFromTemplate([
        { label: 'Open DeCom', click: showDesk },
        {
          label: agent.paused ? 'Resume remote control' : 'Pause remote control',
          click: () => {
            agent.setPaused(!agent.paused);
            refresh();
          },
        },
        { type: 'separator' },
        { label: 'Quit', click: () => app.quit() },
      ]),
    );
  refresh();
  tray.on('click', showDesk);
  setInterval(refresh, 3000);
}

async function start() {
  Menu.setApplicationMenu(null);
  const ses = session.defaultSession;
  // Only our own local pages may ask for capture/notification permissions.
  ses.setPermissionRequestHandler((wc, permission, cb) => {
    const local = wc.getURL().startsWith(`http://127.0.0.1:${PORT}/`);
    cb(local && ['media', 'display-capture', 'notifications'].includes(permission));
  });
  ses.setDisplayMediaRequestHandler((_req, cb) => {
    void desktopCapturer.getSources({ types: ['screen'] }).then((s) => cb({ video: s[0] }));
  });

  let input: InputDriver;
  if (DRY_RUN) input = new DryRunInput();
  else {
    const w = new WindowsInput((m) => console.log(m));
    await w.ready;
    input = w;
  }
  const box: SecretBox | null = safeStorage.isEncryptionAvailable()
    ? {
        encrypt: (v) => safeStorage.encryptString(v).toString('base64'),
        decrypt: (v) => safeStorage.decryptString(Buffer.from(v, 'base64')),
      }
    : null;
  agent = new Agent({
    port: PORT,
    bind: LOCAL ? '127.0.0.1' : '0.0.0.0',
    discovery: !LOCAL,
    store: new Store(opt('data'), box),
    secretsEncrypted: !!box,
    inboxDir: opt('inbox'),
    distDir: path.join(app.getAppPath(), 'dist'),
    input,
    host,
    log: (m) => console.log(m),
  });
  try {
    await agent.listen();
  } catch (e) {
    console.error(`DeCom could not listen on port ${PORT}:`, (e as Error).message);
    app.quit();
    return;
  }
  console.log(`DeCom running. Pair a phone: ${agent.pairingUrl()}`);
  startStreamer();
  buildTray();
  if (!HIDDEN) showDesk();
}

app.on('before-quit', () => {
  quitting = true;
  void agent?.close();
});
app.on('window-all-closed', () => {
  /* keep running in the tray */
});
