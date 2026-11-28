/** Messages and allowlists shared by the phone app and the PC agent. */

export const DEFAULT_PORT = 8642;
export const DISCOVERY_PORT = 8643;

/** Allowlisted key names → Windows virtual-key codes. Nothing else can be pressed by name. */
export const KEYS: Record<string, number> = {
  backspace: 0x08, tab: 0x09, enter: 0x0d, shift: 0x10, ctrl: 0x11, alt: 0x12, pause: 0x13, capslock: 0x14,
  esc: 0x1b, space: 0x20, pageup: 0x21, pagedown: 0x22, end: 0x23, home: 0x24,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28, printscreen: 0x2c, insert: 0x2d, delete: 0x2e,
  win: 0x5b, menu: 0x5d,
  f1: 0x70, f2: 0x71, f3: 0x72, f4: 0x73, f5: 0x74, f6: 0x75, f7: 0x76, f8: 0x77, f9: 0x78, f10: 0x79, f11: 0x7a, f12: 0x7b,
  volmute: 0xad, voldown: 0xae, volup: 0xaf, next: 0xb0, prev: 0xb1, stop: 0xb2, playpause: 0xb3,
  ';': 0xba, '=': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe, '/': 0xbf, '`': 0xc0, '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde,
};
for (let c = 0; c < 26; c++) KEYS[String.fromCharCode(97 + c)] = 0x41 + c;
for (let d = 0; d < 10; d++) KEYS[String(d)] = 0x30 + d;

export const MODIFIERS = ['ctrl', 'shift', 'alt', 'win'] as const;
export type Modifier = (typeof MODIFIERS)[number];

/** System actions the phone may trigger (no arbitrary commands). */
export const SYSTEM_ACTIONS = ['lock', 'displayoff', 'sleep'] as const;
export type SystemAction = (typeof SYSTEM_ACTIONS)[number];

export interface DisplayInfo {
  id: string;
  label: string;
  width: number;
  height: number;
  primary: boolean;
}

export interface AppEntry {
  id: string;
  name: string;
}

export interface PeerInfo {
  /** fingerprint of the PC identity key */
  fp: string;
  pub: string;
  name: string;
  addrs: string[];
  port: number;
}

/** What the PC tells a phone once the channel is up. */
export interface Welcome {
  t: 'welcome';
  pc: { name: string; fp: string; os: string; user: string };
  displays: DisplayInfo[];
  features: { input: boolean; video: boolean; snapshot: boolean; apps: boolean; files: boolean; assistant: boolean };
  paused: boolean;
  device?: { id: string; key: string };
}

export const FILE_CHUNK = 192 * 1024;
export const MAX_FILE_BYTES = 4 * 1024 * 1024 * 1024;

/** Keyboard shortcuts offered on the phone. */
export const SHORTCUTS: { label: string; key: string; mods: Modifier[]; group: string }[] = [
  { label: 'Copy', key: 'c', mods: ['ctrl'], group: 'Edit' },
  { label: 'Paste', key: 'v', mods: ['ctrl'], group: 'Edit' },
  { label: 'Cut', key: 'x', mods: ['ctrl'], group: 'Edit' },
  { label: 'Undo', key: 'z', mods: ['ctrl'], group: 'Edit' },
  { label: 'Redo', key: 'y', mods: ['ctrl'], group: 'Edit' },
  { label: 'Select all', key: 'a', mods: ['ctrl'], group: 'Edit' },
  { label: 'Save', key: 's', mods: ['ctrl'], group: 'Edit' },
  { label: 'Find', key: 'f', mods: ['ctrl'], group: 'Edit' },
  { label: 'Switch app', key: 'tab', mods: ['alt'], group: 'Windows' },
  { label: 'Task view', key: 'tab', mods: ['win'], group: 'Windows' },
  { label: 'Desktop', key: 'd', mods: ['win'], group: 'Windows' },
  { label: 'Start', key: 'win', mods: [], group: 'Windows' },
  { label: 'Search', key: 's', mods: ['win'], group: 'Windows' },
  { label: 'Explorer', key: 'e', mods: ['win'], group: 'Windows' },
  { label: 'Close app', key: 'f4', mods: ['alt'], group: 'Windows' },
  { label: 'Snip', key: 's', mods: ['win', 'shift'], group: 'Windows' },
  { label: 'Maximize', key: 'up', mods: ['win'], group: 'Windows' },
  { label: 'Minimize', key: 'down', mods: ['win'], group: 'Windows' },
  { label: 'New tab', key: 't', mods: ['ctrl'], group: 'Browser' },
  { label: 'Close tab', key: 'w', mods: ['ctrl'], group: 'Browser' },
  { label: 'Reopen tab', key: 't', mods: ['ctrl', 'shift'], group: 'Browser' },
  { label: 'Next tab', key: 'tab', mods: ['ctrl'], group: 'Browser' },
  { label: 'Address bar', key: 'l', mods: ['ctrl'], group: 'Browser' },
  { label: 'Refresh', key: 'f5', mods: [], group: 'Browser' },
  { label: 'Back', key: 'left', mods: ['alt'], group: 'Browser' },
  { label: 'Full screen', key: 'f11', mods: [], group: 'Browser' },
];
