import { execFile } from 'node:child_process';
import type { AppEntry } from '../shared/protocol';

const HIDE = /(uninstall|readme|help|license|release notes|documentation|manual|website|support|\bfaq\b|what's new)/i;

let cache: { at: number; list: AppEntry[] } | null = null;

/** Installed apps from the Start menu (desktop and Store apps), via Get-StartApps. */
export function listApps(): Promise<AppEntry[]> {
  if (process.platform !== 'win32') return Promise.resolve(DEMO_APPS);
  if (cache && Date.now() - cache.at < 60_000) return Promise.resolve(cache.list);
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-StartApps | ConvertTo-Json -Compress'],
      { windowsHide: true, maxBuffer: 8 * 1024 * 1024, timeout: 15000 },
      (err, stdout) => {
        if (err) return resolve(cache?.list ?? []);
        try {
          const raw = JSON.parse(stdout) as { Name: string; AppID: string }[] | { Name: string; AppID: string };
          const seen = new Set<string>();
          const list = (Array.isArray(raw) ? raw : [raw])
            .filter((a) => a?.Name && a?.AppID && !HIDE.test(a.Name))
            .filter((a) => (seen.has(a.Name) ? false : (seen.add(a.Name), true)))
            .map((a) => ({ id: a.AppID, name: a.Name }))
            .sort((a, b) => a.name.localeCompare(b.name));
          cache = { at: Date.now(), list };
          resolve(list);
        } catch {
          resolve(cache?.list ?? []);
        }
      },
    );
  });
}

/** Launch target for an app id that came from listApps (never arbitrary input). */
export function launchTarget(id: string): string {
  return `shell:AppsFolder\\${id}`;
}

const DEMO_APPS: AppEntry[] = ['Browser', 'Calculator', 'Files', 'Mail', 'Music', 'Notes', 'Settings', 'Terminal'].map((n) => ({
  id: n.toLowerCase(),
  name: n,
}));
