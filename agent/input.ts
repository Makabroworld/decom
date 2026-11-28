import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { KEYS, type Modifier, type SystemAction } from '../shared/protocol';

/**
 * Low-level input for the PC. On Windows this is a long-lived PowerShell
 * process hosting a small C# class (SendInput, clipboard, ShellExecute), so no
 * native Node modules are needed. Elsewhere, or with --dry-run, input is only
 * recorded.
 */
export interface InputDriver {
  readonly kind: 'windows' | 'dry-run';
  move(dx: number, dy: number): void;
  /** nx, ny: 0..65535 across the whole virtual desktop */
  moveAbs(nx: number, ny: number): void;
  button(b: number, down: boolean): void;
  click(b: number, count: number): void;
  scroll(dx: number, dy: number): void;
  type(text: string): void;
  key(vk: number, mods: number[]): void;
  keyState(vk: number, down: boolean): void;
  system(a: SystemAction): void;
  open(target: string): void;
  getClipboard(): Promise<string>;
  setClipboard(text: string): Promise<void>;
  /** physical virtual-desktop bounds */
  virtualScreen(): Promise<{ x: number; y: number; w: number; h: number }>;
  cursor(): Promise<{ x: number; y: number }>;
  snapshot?(maxWidth: number): Promise<Uint8Array | null>;
  close(): void;
}

export const modVks = (mods: Modifier[]) => mods.map((m) => KEYS[m]).filter((v): v is number => typeof v === 'number');

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

const CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class PD {
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int x; public int y; }

  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern bool LockWorkStation();
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("powrprof.dll")] static extern bool SetSuspendState(bool hibernate, bool force, bool disableWake);

  const uint MOVE = 0x1, LDOWN = 0x2, LUP = 0x4, RDOWN = 0x8, RUP = 0x10, MDOWN = 0x20, MUP = 0x40;
  const uint WHEEL = 0x800, HWHEEL = 0x1000, VDESK = 0x4000, ABS = 0x8000;
  const uint KUP = 0x2, UNICODE = 0x4, EXT = 0x1;

  public static void Init() {
    try { if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware(); } catch { try { SetProcessDPIAware(); } catch {} }
  }

  static INPUT Mouse(int dx, int dy, uint data, uint flags) {
    var i = new INPUT(); i.type = 0; i.u.mi.dx = dx; i.u.mi.dy = dy; i.u.mi.mouseData = data; i.u.mi.dwFlags = flags; return i;
  }
  static bool IsExt(int vk) {
    return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C || vk == 0x5D || vk == 0x6F || vk == 0x90 || vk == 0xA3 || vk == 0xA5 || (vk >= 0xAD && vk <= 0xB3);
  }
  static INPUT Key(int vk, bool up) {
    var i = new INPUT(); i.type = 1; i.u.ki.wVk = (ushort)vk; i.u.ki.wScan = (ushort)MapVirtualKey((uint)vk, 0);
    i.u.ki.dwFlags = (up ? KUP : 0) | (IsExt(vk) ? EXT : 0); return i;
  }
  static INPUT Uni(char c, bool up) {
    var i = new INPUT(); i.type = 1; i.u.ki.wVk = 0; i.u.ki.wScan = c; i.u.ki.dwFlags = UNICODE | (up ? KUP : 0); return i;
  }
  static void Send(List<INPUT> list) {
    if (list.Count == 0) return;
    SendInput((uint)list.Count, list.ToArray(), Marshal.SizeOf(typeof(INPUT)));
  }
  static uint Down(int b) { return b == 1 ? RDOWN : b == 2 ? MDOWN : LDOWN; }
  static uint Up(int b) { return b == 1 ? RUP : b == 2 ? MUP : LUP; }
  static string Dec(string s) { return Encoding.UTF8.GetString(Convert.FromBase64String(s)); }
  static string Enc(string s) { return Convert.ToBase64String(Encoding.UTF8.GetBytes(s ?? "")); }

  static string Sta(Func<string> f) {
    string r = null; Exception err = null;
    var t = new Thread(() => { try { r = f(); } catch (Exception e) { err = e; } });
    t.SetApartmentState(ApartmentState.STA); t.Start(); t.Join(3000);
    if (err != null) throw err; return r;
  }

  public static string Handle(string line) {
    var p = line.Split(' ');
    var L = new List<INPUT>();
    switch (p[0]) {
      case "m": L.Add(Mouse(int.Parse(p[1]), int.Parse(p[2]), 0, MOVE)); break;
      case "a": L.Add(Mouse(int.Parse(p[1]), int.Parse(p[2]), 0, MOVE | ABS | VDESK)); break;
      case "b": { int b = int.Parse(p[1]); L.Add(Mouse(0, 0, 0, p[2] == "1" ? Down(b) : Up(b))); break; }
      case "c": { int b = int.Parse(p[1]); int n = int.Parse(p[2]); for (int k = 0; k < n; k++) { L.Add(Mouse(0, 0, 0, Down(b))); L.Add(Mouse(0, 0, 0, Up(b))); } break; }
      case "w": { int dy = int.Parse(p[1]); int dx = int.Parse(p[2]);
        if (dy != 0) L.Add(Mouse(0, 0, unchecked((uint)dy), WHEEL));
        if (dx != 0) L.Add(Mouse(0, 0, unchecked((uint)dx), HWHEEL)); break; }
      case "t": {
        foreach (char c in Dec(p[1])) {
          if (c == '\r') continue;
          if (c == '\n') { L.Add(Key(0x0D, false)); L.Add(Key(0x0D, true)); continue; }
          if (c == '\t') { L.Add(Key(0x09, false)); L.Add(Key(0x09, true)); continue; }
          L.Add(Uni(c, false)); L.Add(Uni(c, true));
        }
        break; }
      case "k": {
        var vks = p[1].Split(',');
        foreach (var v in vks) L.Add(Key(int.Parse(v), false));
        for (int k = vks.Length - 1; k >= 0; k--) L.Add(Key(int.Parse(vks[k]), true));
        break; }
      case "ks": L.Add(Key(int.Parse(p[1]), p[2] != "1")); break;
      case "lock": LockWorkStation(); return null;
      case "displayoff": PostMessage(new IntPtr(0xFFFF), 0x0112, new IntPtr(0xF170), new IntPtr(2)); return null;
      case "sleep": SetSuspendState(false, false, false); return null;
      case "open": { var psi = new ProcessStartInfo(Dec(p[1])); psi.UseShellExecute = true; Process.Start(psi); return null; }
      case "clipget": return "clip " + Enc(Sta(() => System.Windows.Forms.Clipboard.ContainsText() ? System.Windows.Forms.Clipboard.GetText() : ""));
      case "clipset": { var text = Dec(p[1]); Sta(() => { System.Windows.Forms.Clipboard.SetText(text.Length == 0 ? " " : text); return null; }); return "ok"; }
      case "vs": return "vs " + GetSystemMetrics(76) + " " + GetSystemMetrics(77) + " " + GetSystemMetrics(78) + " " + GetSystemMetrics(79);
      case "pos": { POINT pt; GetCursorPos(out pt); return "pos " + pt.x + " " + pt.y; }
      case "snap": {
        int maxW = Math.Max(320, Math.Min(1920, int.Parse(p[1])));
        var b = System.Windows.Forms.Screen.PrimaryScreen.Bounds;
        double scale = Math.Min(1.0, (double)maxW / Math.Max(1, b.Width));
        int tw = Math.Max(1, (int)Math.Round(b.Width * scale));
        int th = Math.Max(1, (int)Math.Round(b.Height * scale));
        using (var src = new Bitmap(b.Width, b.Height, PixelFormat.Format24bppRgb))
        using (var g = Graphics.FromImage(src)) {
          g.CopyFromScreen(b.X, b.Y, 0, 0, b.Size, CopyPixelOperation.SourceCopy);
          using (var dst = new Bitmap(tw, th, PixelFormat.Format24bppRgb))
          using (var gd = Graphics.FromImage(dst))
          using (var ms = new MemoryStream()) {
            gd.InterpolationMode = InterpolationMode.Bilinear;
            gd.DrawImage(src, 0, 0, tw, th);
            ImageCodecInfo jpgCodec = null;
            foreach (var c in ImageCodecInfo.GetImageEncoders()) if (c.MimeType == "image/jpeg") { jpgCodec = c; break; }
            if (jpgCodec != null) {
              var ep = new EncoderParameters(1);
              ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 70L);
              dst.Save(ms, jpgCodec, ep);
            } else dst.Save(ms, ImageFormat.Jpeg);
            return "snap " + Convert.ToBase64String(ms.ToArray());
          }
        }
      }
      case "ping": return "pong";
    }
    Send(L);
    return null;
  }
}
`;

const SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition $env:PD_CSHARP
[PD]::Init()
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $r = [PD]::Handle($line)
    if ($null -ne $r) { [Console]::Out.WriteLine($r); [Console]::Out.Flush() }
  } catch {
    [Console]::Out.WriteLine('err ' + ($_.Exception.Message -replace '\\s+', ' ')); [Console]::Out.Flush()
  }
}
`;

type Waiter = { prefix: string; resolve: (v: string) => void; reject: (e: Error) => void };

export class WindowsInput implements InputDriver {
  readonly kind = 'windows' as const;
  private proc: ChildProcessWithoutNullStreams;
  private buf = '';
  private waiters: Waiter[] = [];
  readonly ready: Promise<void>;
  private closed = false;

  constructor(private onLog: (msg: string) => void = () => {}) {
    this.proc = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '& ([scriptblock]::Create($env:PD_SCRIPT))'],
      { env: { ...process.env, PD_SCRIPT: SCRIPT, PD_CSHARP: CSHARP }, windowsHide: true },
    );
    let ready: () => void;
    let fail: (e: Error) => void;
    this.ready = new Promise<void>((res, rej) => ((ready = res), (fail = rej)));
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk: string) => {
      this.buf += chunk;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, '');
        this.buf = this.buf.slice(i + 1);
        if (line === 'ready') ready();
        else if (line.startsWith('err ')) {
          this.onLog(`input helper: ${line.slice(4)}`);
        } else {
          const idx = this.waiters.findIndex((w) => line.startsWith(w.prefix));
          if (idx >= 0) {
            const w = this.waiters.splice(idx, 1)[0];
            w.resolve(line.slice(w.prefix.length));
          }
        }
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (d: string) => this.onLog(`input helper stderr: ${d.trim()}`));
    this.proc.on('exit', (code) => {
      this.closed = true;
      fail(new Error(`input helper exited (${code})`));
      for (const w of this.waiters.splice(0)) w.reject(new Error('input helper exited'));
      this.onLog(`input helper exited with code ${code}`);
    });
  }

  private send(line: string) {
    if (!this.closed) this.proc.stdin.write(line + '\n');
  }
  private request(line: string, prefix: string, timeoutMs = 4000): Promise<string> {
    return new Promise((resolve, reject) => {
      const w: Waiter = {
        prefix,
        resolve: (v) => (clearTimeout(t), resolve(v)),
        reject: (e) => (clearTimeout(t), reject(e)),
      };
      const t = setTimeout(() => {
        const i = this.waiters.indexOf(w);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error('input helper timeout'));
      }, timeoutMs);
      this.waiters.push(w);
      this.send(line);
    });
  }

  move(dx: number, dy: number) {
    this.send(`m ${Math.round(dx)} ${Math.round(dy)}`);
  }
  moveAbs(nx: number, ny: number) {
    this.send(`a ${Math.round(nx)} ${Math.round(ny)}`);
  }
  button(b: number, down: boolean) {
    this.send(`b ${b} ${down ? 1 : 0}`);
  }
  click(b: number, count: number) {
    this.send(`c ${b} ${count}`);
  }
  scroll(dx: number, dy: number) {
    this.send(`w ${Math.round(dy)} ${Math.round(dx)}`);
  }
  type(text: string) {
    if (text) this.send(`t ${b64(text)}`);
  }
  key(vk: number, mods: number[]) {
    this.send(`k ${[...mods, vk].join(',')}`);
  }
  keyState(vk: number, down: boolean) {
    this.send(`ks ${vk} ${down ? 1 : 0}`);
  }
  system(a: SystemAction) {
    this.send(a);
  }
  open(target: string) {
    this.send(`open ${b64(target)}`);
  }
  async getClipboard() {
    return Buffer.from(await this.request('clipget', 'clip '), 'base64').toString('utf8');
  }
  async setClipboard(text: string) {
    await this.request(`clipset ${b64(text)}`, 'ok');
  }
  async virtualScreen() {
    const [x, y, w, h] = (await this.request('vs', 'vs ')).split(' ').map(Number);
    return { x, y, w, h };
  }
  async cursor() {
    const [x, y] = (await this.request('pos', 'pos ')).split(' ').map(Number);
    return { x, y };
  }
  async snapshot(maxWidth: number): Promise<Uint8Array | null> {
    try {
      const raw = await this.request(`snap ${Math.round(maxWidth)}`, 'snap ', 5000);
      return new Uint8Array(Buffer.from(raw, 'base64'));
    } catch {
      return null;
    }
  }
  close() {
    this.closed = true;
    this.proc.stdin.end();
    setTimeout(() => this.proc.kill(), 500);
  }
}

/** Records input instead of performing it (tests, demos on non-Windows, --dry-run). */
export class DryRunInput implements InputDriver {
  readonly kind = 'dry-run' as const;
  readonly events: string[] = [];
  private clip = '';
  private pos = { x: 960, y: 540 };
  constructor(private onEvent: (e: string) => void = () => {}) {}
  private rec(e: string) {
    this.events.push(e);
    if (this.events.length > 500) this.events.shift();
    this.onEvent(e);
  }
  move(dx: number, dy: number) {
    this.pos = { x: Math.max(0, Math.min(1919, this.pos.x + dx)), y: Math.max(0, Math.min(1079, this.pos.y + dy)) };
    this.rec(`move ${Math.round(dx)} ${Math.round(dy)}`);
  }
  moveAbs(nx: number, ny: number) {
    this.pos = { x: Math.round((nx / 65535) * 1919), y: Math.round((ny / 65535) * 1079) };
    this.rec(`moveAbs ${Math.round(nx)} ${Math.round(ny)}`);
  }
  button(b: number, down: boolean) {
    this.rec(`button ${b} ${down ? 'down' : 'up'}`);
  }
  click(b: number, count: number) {
    this.rec(`click ${b} x${count}`);
  }
  scroll(dx: number, dy: number) {
    this.rec(`scroll ${Math.round(dx)} ${Math.round(dy)}`);
  }
  type(text: string) {
    this.rec(`type ${text.length} chars`);
  }
  key(vk: number, mods: number[]) {
    this.rec(`key ${[...mods, vk].map((v) => '0x' + v.toString(16)).join('+')}`);
  }
  keyState(vk: number, down: boolean) {
    this.rec(`keyState 0x${vk.toString(16)} ${down ? 'down' : 'up'}`);
  }
  system(a: SystemAction) {
    this.rec(`system ${a}`);
  }
  open(target: string) {
    this.rec(`open ${target}`);
  }
  async getClipboard() {
    return this.clip;
  }
  async setClipboard(text: string) {
    this.clip = text;
    this.rec(`clipboard set (${text.length} chars)`);
  }
  async virtualScreen() {
    return { x: 0, y: 0, w: 1920, h: 1080 };
  }
  async cursor() {
    return this.pos;
  }
  close() {}
}
