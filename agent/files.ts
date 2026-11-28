import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** Make a phone-supplied file name safe to write on Windows/macOS/Linux. */
export function safeFileName(name: string): string {
  let n = String(name ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*‪-‮⁦-⁩]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 150);
  if (!n || RESERVED.test(n)) n = `file_${n || Date.now()}`;
  return n;
}

export function uniquePath(dir: string, name: string): string {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let p = path.join(dir, name);
  for (let i = 1; fs.existsSync(p); i++) p = path.join(dir, `${base} (${i})${ext}`);
  return p;
}

export const defaultInbox = () => path.join(os.homedir(), 'Downloads', 'DeCom');

interface Transfer {
  id: string;
  name: string;
  size: number;
  received: number;
  tmp: string;
  fd: number;
}

/** Receives files from a phone in encrypted chunks and saves them with Mark-of-the-Web. */
export class Inbox {
  private transfers = new Map<string, Transfer>();
  constructor(readonly dir = defaultInbox()) {}

  start(id: string, name: string, size: number, maxBytes: number) {
    if (this.transfers.size >= 4) throw new Error('too many transfers');
    if (!Number.isSafeInteger(size) || size < 0 || size > maxBytes) throw new Error('file too large');
    fs.mkdirSync(this.dir, { recursive: true });
    const safe = safeFileName(name);
    const tmp = path.join(this.dir, `.${id.replace(/[^\w-]/g, '')}.part`);
    this.transfers.set(id, { id, name: safe, size, received: 0, tmp, fd: fs.openSync(tmp, 'w') });
  }

  chunk(id: string, data: Uint8Array) {
    const t = this.transfers.get(id);
    if (!t) throw new Error('unknown transfer');
    if (t.received + data.length > t.size) throw new Error('more data than announced');
    fs.writeSync(t.fd, data);
    t.received += data.length;
    return t.received;
  }

  finish(id: string): { path: string; name: string; size: number } {
    const t = this.transfers.get(id);
    if (!t) throw new Error('unknown transfer');
    this.transfers.delete(id);
    fs.closeSync(t.fd);
    if (t.received !== t.size) {
      fs.rmSync(t.tmp, { force: true });
      throw new Error('incomplete file');
    }
    const final = uniquePath(this.dir, t.name);
    fs.renameSync(t.tmp, final);
    // Mark-of-the-Web: Windows treats the file as downloaded from the internet
    // (SmartScreen / Office Protected View), same as a browser download.
    if (process.platform === 'win32') {
      try {
        fs.writeFileSync(`${final}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\nReferrerUrl=decom://phone\r\n');
      } catch {
        /* non-NTFS volume */
      }
    }
    return { path: final, name: path.basename(final), size: t.size };
  }

  abort(id: string) {
    const t = this.transfers.get(id);
    if (!t) return;
    this.transfers.delete(id);
    try {
      fs.closeSync(t.fd);
    } catch {
      /* ignore */
    }
    fs.rmSync(t.tmp, { force: true });
  }

  abortAll(ids: Iterable<string>) {
    for (const id of ids) this.abort(id);
  }
}
