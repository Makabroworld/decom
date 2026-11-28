import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { b64u, fromB64u } from '../shared/b64';
import { keyPairFromPriv, newKeyPair, randomBytes, type KeyPair } from '../shared/secure';

export interface DeviceRecord {
  id: string;
  name: string;
  /** base64url 32-byte shared device key */
  key: string;
  created: number;
  lastSeen: number;
}

export interface AiSettings {
  provider: 'gemini' | 'openai';
  geminiModel: string;
  geminiVoice: string;
  chatModel: string;
  sttModel: string;
  ttsModel: string;
  ttsVoice: string;
  elevenVoice: string;
  elevenModel: string;
  elevenVoices: { id: string; name: string }[];
  baseUrl: string;
  /** models the key can use, from the last successful test */
  available: string[];
}

/** Encrypts secrets at rest (Electron: Windows DPAPI via safeStorage). */
export interface SecretBox {
  encrypt(plain: string): string;
  decrypt(boxed: string): string;
}

export interface Settings {
  /** Ask on the PC even when the phone scanned the QR code */
  approveQr: boolean;
  /** Allow pairing requests from phones that did not scan the QR (discovery / manual) */
  allowCodePairing: boolean;
  pcName: string;
  /** Internet mode: reachable through a Cloudflare tunnel, not only on this Wi-Fi */
  remote: boolean;
  ai: AiSettings;
}

interface StoreFile {
  identity: string;
  devices: DeviceRecord[];
  settings: Settings;
  secrets?: Record<string, string>;
}

export const DEFAULT_AI: AiSettings = {
  provider: 'gemini',
  geminiModel: 'gemini-3.5-flash-lite',
  geminiVoice: 'Aoede',
  chatModel: 'gpt-4o',
  sttModel: 'whisper-1',
  ttsModel: 'tts-1',
  ttsVoice: 'alloy',
  elevenVoice: '21m00Tcm4TlvDq8ikWAM',
  elevenModel: 'eleven_flash_v2_5',
  elevenVoices: [],
  baseUrl: 'https://api.openai.com/v1',
  available: [],
};

/** Persists the PC identity key, paired devices and settings in a user-only folder. */
export class Store {
  readonly dir: string;
  private file: string;
  identity: KeyPair;
  devices: DeviceRecord[];
  settings: Settings;
  private secrets: Record<string, string>;
  private box: SecretBox | null;

  constructor(dir = path.join(os.homedir(), '.decom'), box: SecretBox | null = null) {
    this.box = box;
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    let data: Partial<StoreFile> = {};
    try {
      data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      /* first run */
    }
    this.identity = data.identity ? keyPairFromPriv(fromB64u(data.identity)) : newKeyPair();
    this.devices = Array.isArray(data.devices) ? data.devices : [];
    this.settings = {
      approveQr: false,
      allowCodePairing: true,
      pcName: os.hostname(),
      remote: false,
      ...(data.settings ?? {}),
      ai: { ...DEFAULT_AI, ...(data.settings?.ai ?? {}) },
    };
    this.secrets = data.secrets ?? {};
    this.save();
  }

  save() {
    fs.mkdirSync(this.dir, { recursive: true });
    const data: StoreFile = { identity: b64u(this.identity.priv), devices: this.devices, settings: this.settings, secrets: this.secrets };
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  getSecret(name: string): string {
    const v = this.secrets[name];
    if (!v) return '';
    try {
      if (v.startsWith('box:')) return this.box ? this.box.decrypt(v.slice(4)) : '';
      return v.startsWith('plain:') ? v.slice(6) : '';
    } catch {
      return '';
    }
  }

  setSecret(name: string, value: string) {
    if (!value) delete this.secrets[name];
    else this.secrets[name] = this.box ? `box:${this.box.encrypt(value)}` : `plain:${value}`;
    this.save();
  }

  device(id: string) {
    return this.devices.find((d) => d.id === id);
  }

  addDevice(name: string): DeviceRecord {
    const d: DeviceRecord = { id: b64u(randomBytes(12)), name, key: b64u(randomBytes(32)), created: Date.now(), lastSeen: Date.now() };
    this.devices.push(d);
    this.save();
    return d;
  }

  removeDevice(id: string) {
    this.devices = this.devices.filter((d) => d.id !== id);
    this.save();
  }

  touch(id: string) {
    const d = this.device(id);
    if (d) {
      d.lastSeen = Date.now();
      this.save();
    }
  }
}
