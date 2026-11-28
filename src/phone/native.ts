import { App as CapApp } from '@capacitor/app';
import { Capacitor } from '@capacitor/core';
import type { PairTarget } from './conn';

/** Running inside the installed Android app (not a browser tab). */
export const isNative = () => Capacitor.isNativePlatform();
export const isAndroid = () => /Android/i.test(navigator.userAgent);

/**
 * Understands every way a pairing link reaches the phone:
 *  - the QR code itself:   http://192.168.1.20:8642/#pair&k=…&t=…&n=…
 *  - the app deep link:    decom://pair?a=192.168.1.20:8642&k=…&t=…&n=…
 */
export function parsePairLink(raw: string): PairTarget | null {
  try {
    const u = new URL(raw.trim());
    let p: URLSearchParams;
    let addr: string;
    if (u.protocol === 'decom:') {
      p = u.searchParams;
      addr = p.get('a') ?? '';
    } else if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hash.startsWith('#pair&')) {
      p = new URLSearchParams(u.hash.slice('#pair&'.length));
      addr = u.protocol === 'https:' ? u.origin : u.host;
    } else return null;
    const pub = p.get('k');
    const token = p.get('t');
    if (!addr || !/^(https:\/\/)?[\w.-]+(:\d+)?$/.test(addr) || !pub || !token) return null;
    return { addr, pub, token, name: p.get('n') ?? 'Computer' };
  } catch {
    return null;
  }
}

/** decom:// link carrying the same pairing info (used by the browser landing page). */
export function appLink(t: PairTarget) {
  const q = new URLSearchParams({ a: t.addr, k: t.pub ?? '', t: t.token ?? '', n: t.name ?? '' });
  return `decom://pair?${q}`;
}

/** Android intent link: opens the app if installed, otherwise downloads it from the computer. */
export function intentLink(t: PairTarget) {
  const q = new URLSearchParams({ a: t.addr, k: t.pub ?? '', t: t.token ?? '', n: t.name ?? '' });
  const fallback = encodeURIComponent(t.addr.startsWith('https://') ? `${t.addr}/decom.apk` : `http://${t.addr}/decom.apk`);
  return `intent://pair?${q}#Intent;scheme=decom;package=app.decom.phone;S.browser_fallback_url=${fallback};end`;
}

/** Deliver deep links (cold start and while running) to the app. */
export function onDeepLink(cb: (t: PairTarget) => void): () => void {
  if (!isNative()) return () => {};
  let off: (() => void) | null = null;
  let dead = false;
  void CapApp.getLaunchUrl().then((r) => {
    const t = r?.url ? parsePairLink(r.url) : null;
    if (t && !dead) cb(t);
  });
  void CapApp.addListener('appUrlOpen', (e) => {
    const t = parsePairLink(e.url);
    if (t) cb(t);
  }).then((h) => {
    if (dead) void h.remove();
    else off = () => void h.remove();
  });
  return () => {
    dead = true;
    off?.();
  };
}

/** Android back button: return true if handled. */
export function onBackButton(handler: () => boolean): () => void {
  if (!isNative()) return () => {};
  let h: { remove: () => Promise<void> } | null = null;
  void CapApp.addListener('backButton', () => {
    if (!handler()) void CapApp.minimizeApp();
  }).then((x) => (h = x));
  return () => void h?.remove();
}
