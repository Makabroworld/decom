import { useEffect, useReducer, useState, type ReactNode, type SVGProps } from 'react';
import type { PcConnection } from './conn';

/** Re-render whenever a connection's state (or RTT) changes. */
export function useConnState(conn: PcConnection | null | undefined) {
  const [, bump] = useReducer((x: number) => x + 1, 0);
  useEffect(() => conn?.onState(bump), [conn]);
  return conn?.state;
}

export function useConnsState(conns: PcConnection[]) {
  const [, bump] = useReducer((x: number) => x + 1, 0);
  useEffect(() => {
    const offs = conns.map((c) => c.onState(bump));
    return () => offs.forEach((o) => o());
  }, [conns]);
}

let toastFn: ((m: string) => void) | null = null;
export const toast = (m: string) => toastFn?.(m);
export function Toaster() {
  const [msg, setMsg] = useState<{ text: string; id: number } | null>(null);
  useEffect(() => {
    toastFn = (text) => setMsg({ text, id: Date.now() });
    return () => {
      toastFn = null;
    };
  }, []);
  useEffect(() => {
    if (!msg) return;
    const t = setTimeout(() => setMsg(null), 2600);
    return () => clearTimeout(t);
  }, [msg]);
  return msg ? (
    <div className="toast" role="status" key={msg.id}>
      {msg.text}
    </div>
  ) : null;
}

export const haptic = (ms: number | number[] = 8) => {
  try {
    navigator.vibrate?.(ms);
  } catch {
    /* unsupported */
  }
};

export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="sheet-backdrop" onClick={onClose}>
      <div className="sheet" role="dialog" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="sheet-head">
          <h2>{title}</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <I.x />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** Copy text without the async Clipboard API (unavailable on plain-HTTP pages). */
export function copyText(text: string): boolean {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      void navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
  document.body.appendChild(ta);
  const range = document.createRange();
  range.selectNodeContents(ta);
  const sel = window.getSelection();
  sel?.removeAllRanges();
  sel?.addRange(range);
  ta.setSelectionRange(0, text.length);
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

type P = SVGProps<SVGSVGElement>;
const svg = (d: ReactNode) =>
  function Icon(props: P) {
    return (
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
        {d}
      </svg>
    );
  };

export const I = {
  x: svg(<path d="M18 6 6 18M6 6l12 12" />),
  back: svg(<path d="m15 18-6-6 6-6" />),
  monitor: svg(<><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8M12 17v4" /></>),
  screen: svg(<><rect x="2" y="3" width="20" height="14" rx="2" /><path d="m10 8 4 2.5-4 2.5z" fill="currentColor" stroke="none" /></>),
  pad: svg(<><rect x="3" y="3" width="18" height="18" rx="3" /><path d="M3 15h18M12 15v6" /></>),
  keyboard: svg(<><rect x="2" y="5" width="20" height="14" rx="2" /><path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M18 13h.01M8 16h8M10 13h4" /></>),
  apps: svg(<><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>),
  more: svg(<><circle cx="12" cy="12" r="1" /><circle cx="19" cy="12" r="1" /><circle cx="5" cy="12" r="1" /></>),
  plus: svg(<path d="M12 5v14M5 12h14" />),
  play: svg(<path d="m7 4 13 8-13 8z" />),
  pause: svg(<path d="M8 5v14M16 5v14" />),
  playpause: svg(<><path d="m4 5 9 7-9 7z" /><path d="M16 5v14M20 5v14" /></>),
  next: svg(<><path d="m5 4 10 8-10 8z" /><path d="M19 5v14" /></>),
  prev: svg(<><path d="m19 20-10-8 10-8z" /><path d="M5 19V5" /></>),
  volUp: svg(<><path d="M11 5 6 9H2v6h4l5 4z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M19 5a10 10 0 0 1 0 14" /></>),
  volDown: svg(<><path d="M11 5 6 9H2v6h4l5 4z" /><path d="M15.5 8.5a5 5 0 0 1 0 7" /></>),
  mute: svg(<><path d="M11 5 6 9H2v6h4l5 4z" /><path d="m22 9-6 6M16 9l6 6" /></>),
  lock: svg(<><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></>),
  moon: svg(<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />),
  displayOff: svg(<><rect x="2" y="3" width="20" height="14" rx="2" /><path d="M8 21h8M12 17v4M2 2l20 20" /></>),
  upload: svg(<><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m17 8-5-5-5 5M12 3v12" /></>),
  clipboard: svg(<><rect x="8" y="2" width="8" height="4" rx="1" /><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" /></>),
  link: svg(<><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" /></>),
  wifi: svg(<><path d="M5 12.5a10 10 0 0 1 14 0M8.5 16a5 5 0 0 1 7 0M2 8.8a15 15 0 0 1 20 0" /><path d="M12 20h.01" /></>),
  shield: svg(<><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /><path d="m9 12 2 2 4-4" /></>),
  trash: svg(<><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" /></>),
  search: svg(<><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></>),
  zoomOut: svg(<><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3M8 11h6" /></>),
  mouse: svg(<><rect x="6" y="3" width="12" height="18" rx="6" /><path d="M12 7v4" /></>),
  hand: svg(<path d="M18 11V6a2 2 0 0 0-4 0v5M14 10V4a2 2 0 0 0-4 0v6M10 10.5V6a2 2 0 0 0-4 0v8a8 8 0 0 0 16 0v-3a2 2 0 0 0-4 0" />),
  rightClick: svg(<><rect x="6" y="3" width="12" height="18" rx="6" /><path d="M12 3v8h6" fill="currentColor" fillOpacity=".35" /></>),
  layers: svg(<><path d="m12 2 10 5-10 5L2 7z" /><path d="m2 17 10 5 10-5M2 12l10 5 10-5" /></>),
  presenter: svg(<><path d="M3 3h18v12H3z" /><path d="m12 15-4 6M12 15l4 6M7 8h10" /></>),
  expand: svg(<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />),
  check: svg(<path d="M20 6 9 17l-5-5" />),
  refresh: svg(<><path d="M21 12a9 9 0 1 1-3-6.7L21 8" /><path d="M21 3v5h-5" /></>),
  grid: svg(<><rect x="3" y="3" width="8" height="8" rx="1.5" /><rect x="13" y="3" width="8" height="8" rx="1.5" /><rect x="3" y="13" width="8" height="8" rx="1.5" /><rect x="13" y="13" width="8" height="8" rx="1.5" /></>),
  mic: svg(<><rect x="9" y="2" width="6" height="12" rx="3" /><path d="M5 11a7 7 0 0 0 14 0M12 18v4" /></>),
  stop: svg(<rect x="6" y="6" width="12" height="12" rx="3" fill="currentColor" stroke="none" />),
  send: svg(<path d="M4 12 20 4l-6 16-3-7z" />),
  sparkle: svg(<><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" /><path d="M19 15l.7 2 2 .7-2 .7-.7 2-.7-2-2-.7 2-.7z" /></>),
  scan: svg(<><path d="M3 7V5a2 2 0 0 1 2-2h2M17 3h2a2 2 0 0 1 2 2v2M21 17v2a2 2 0 0 1-2 2h-2M7 21H5a2 2 0 0 1-2-2v-2" /><path d="M7 12h10" /></>),
  broadcast: svg(<><circle cx="12" cy="12" r="2" /><path d="M16.2 7.8a6 6 0 0 1 0 8.5M7.8 16.2a6 6 0 0 1 0-8.5M19.1 4.9a10 10 0 0 1 0 14.2M4.9 19.1a10 10 0 0 1 0-14.2" /></>),
};
