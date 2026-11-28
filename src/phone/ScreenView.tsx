import { useEffect, useRef, useState } from 'react';
import type { PcConnection } from './conn';
import type { Send } from './Keyboard';
import { LiveTyper, QuickKeys } from './Keyboard';
import { Touchpad } from './Touchpad';
import { haptic, I } from './ui';

type Media = 'loading' | 'video' | 'snap' | 'none' | 'paused';

/**
 * Live view of a computer's screen. Touch mode works like a touchscreen:
 *   tap → click there · long-press → right-click · drag → drag with left button
 *   two fingers → pinch to zoom, pan when zoomed, scroll when not zoomed
 */
export function ScreenView({ conn, send, displayId }: { conn: PcConnection; send: Send; displayId: string }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [media, setMedia] = useState<Media>('loading');
  const [aspect, setAspect] = useState(() => {
    const d = conn.displays.find((v) => v.id === displayId) ?? conn.displays[0];
    return d ? d.width / d.height : 16 / 9;
  });
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [view, setView] = useState({ s: 1, x: 0, y: 0 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const [nextRight, setNextRight] = useState(false);
  const nextRightRef = useRef(false);
  nextRightRef.current = nextRight;
  const [kb, setKb] = useState(false);
  const [pad, setPad] = useState(false);
  const [fps, setFps] = useState<number | null>(null);
  const [visible, setVisible] = useState(!document.hidden);

  useEffect(() => {
    const on = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);

  // container size
  useEffect(() => {
    const el = boxRef.current!;
    const measure = () => setBox({ w: el.clientWidth, h: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  // ---------------------------------------------------------------- media: WebRTC with snapshot fallback
  useEffect(() => {
    if (!visible) return;
    let pc: RTCPeerConnection | null = null;
    let snapTimer: ReturnType<typeof setTimeout> | null = null;
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
    let seq = 0;
    let stopped = false;
    let lastUrl = '';
    let frames = 0;
    let fpsTimer: ReturnType<typeof setInterval> | null = null;
    const features = conn.welcome?.features;
    const maxW = Math.min(2560, Math.round(Math.max(screen.width, screen.height) * Math.min(devicePixelRatio, 2) * 1.25));

    const requestSnap = () => {
      if (stopped) return;
      conn.send({ t: 'snap', d: displayId, w: Math.min(maxW, 1600), seq: ++seq });
      snapTimer = setTimeout(requestSnap, 1500); // resend if a frame got lost
    };
    const startSnap = () => {
      if (stopped || !features?.snapshot) {
        setMedia(conn.welcome?.paused ? 'paused' : 'none');
        return;
      }
      pc?.close();
      pc = null;
      conn.send({ t: 'rtc', op: 'stop' });
      setMedia('snap');
      requestSnap();
    };

    const off = conn.on((h, body) => {
      if (h.t === 'snap' && h.d === displayId) {
        if (snapTimer) clearTimeout(snapTimer);
        const url = URL.createObjectURL(new Blob([body as BlobPart], { type: 'image/jpeg' }));
        const img = imgRef.current;
        if (img) {
          img.onload = () => {
            if (lastUrl) URL.revokeObjectURL(lastUrl);
            lastUrl = url;
            if (img.naturalWidth) setAspect(img.naturalWidth / img.naturalHeight);
          };
          img.src = url;
        }
        frames++;
        snapTimer = setTimeout(requestSnap, 120);
      } else if (h.t === 'rtc') {
        if (h.op === 'unavailable') startSnap();
        else if (h.op === 'offer' && typeof h.sdp === 'string') void answer(h.sdp);
        else if (h.op === 'ice' && h.cand && pc) void pc.addIceCandidate(h.cand as RTCIceCandidateInit).catch(() => {});
      } else if (h.t === 'paused') {
        setMedia(h.on ? 'paused' : 'loading');
      }
    });

    const answer = async (sdp: string) => {
      pc?.close();
      pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] });
      pc.onicecandidate = (e) => e.candidate && conn.send({ t: 'rtc', op: 'ice', cand: e.candidate.toJSON() });
      pc.ontrack = (e) => {
        const v = videoRef.current;
        if (!v) return;
        v.srcObject = e.streams[0] ?? new MediaStream([e.track]);
        void v.play().catch(() => {});
      };
      pc.onconnectionstatechange = () => {
        if (pc?.connectionState === 'failed') startSnap();
      };
      await pc.setRemoteDescription({ type: 'offer', sdp });
      const ans = await pc.createAnswer();
      await pc.setLocalDescription(ans);
      conn.send({ t: 'rtc', op: 'answer', sdp: ans.sdp });
    };

    const v = videoRef.current!;
    const onFrame = () => {
      if (v.videoWidth) {
        setAspect(v.videoWidth / v.videoHeight);
        setMedia('video');
        if (fallbackTimer) clearTimeout(fallbackTimer);
      }
    };
    v.addEventListener('loadeddata', onFrame);
    v.addEventListener('resize', onFrame);

    if (conn.welcome?.paused) setMedia('paused');
    else if (features?.video && typeof RTCPeerConnection !== 'undefined') {
      setMedia('loading');
      conn.send({ t: 'rtc', op: 'start', d: displayId, w: maxW, fps: 30 });
      fallbackTimer = setTimeout(startSnap, 6000);
    } else startSnap();

    let lastTotal = -1;
    fpsTimer = setInterval(() => {
      const q = v.getVideoPlaybackQuality?.();
      if (q && v.srcObject) {
        const total = q.totalVideoFrames;
        setFps(lastTotal < 0 ? 0 : Math.max(0, total - lastTotal));
        lastTotal = total;
      } else {
        setFps(frames);
        frames = 0;
      }
    }, 1000);

    return () => {
      stopped = true;
      off();
      if (snapTimer) clearTimeout(snapTimer);
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (fpsTimer) clearInterval(fpsTimer);
      v.removeEventListener('loadeddata', onFrame);
      v.removeEventListener('resize', onFrame);
      conn.send({ t: 'rtc', op: 'stop' });
      pc?.close();
      v.srcObject = null;
      if (lastUrl) URL.revokeObjectURL(lastUrl);
    };
  }, [conn, displayId, visible]);

  // ---------------------------------------------------------------- gestures
  const fit = (() => {
    if (!box.w || !box.h) return { w: 0, h: 0 };
    return box.w / box.h > aspect ? { w: box.h * aspect, h: box.h } : { w: box.w, h: box.w / aspect };
  })();
  const fitRef = useRef(fit);
  fitRef.current = fit;

  useEffect(() => {
    const el = boxRef.current!;
    const pts = new Map<number, { x: number; y: number; sx: number; sy: number }>();
    let longTimer: ReturnType<typeof setTimeout> | null = null;
    let consumed = false;
    let dragging = false;
    let downAt = 0;
    let maxPts = 0;
    let pinch: { d0: number; s0: number; mx: number; my: number; x0: number; y0: number; scrolled: boolean } | null = null;
    let scrollAcc = { x: 0, y: 0 };

    const toUV = (cx: number, cy: number) => {
      const r = layerRef.current!.getBoundingClientRect();
      return { x: (cx - r.left) / r.width, y: (cy - r.top) / r.height };
    };
    const inside = (u: { x: number; y: number }) => u.x >= 0 && u.x <= 1 && u.y >= 0 && u.y <= 1;
    const tap = (op: string, cx: number, cy: number, b = 0) => {
      const u = toUV(cx, cy);
      if (op === 'click' && !inside(u)) return;
      conn.send({ t: 'tap', d: displayId, x: Math.min(1, Math.max(0, u.x)), y: Math.min(1, Math.max(0, u.y)), b, op });
    };
    const clampView = (s: number, x: number, y: number) => {
      const f = fitRef.current;
      const mx = (f.w * (s - 1)) / 2;
      const my = (f.h * (s - 1)) / 2;
      return { s, x: Math.max(-mx, Math.min(mx, x)), y: Math.max(-my, Math.min(my, y)) };
    };
    const center = () => {
      const [a, b] = [...pts.values()];
      return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) };
    };

    const down = (e: PointerEvent) => {
      if ((e.target as HTMLElement).closest('.screen-tools, .screen-overlay-panel')) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY });
      maxPts = Math.max(maxPts, pts.size);
      if (pts.size === 1) {
        maxPts = 1;
        consumed = false;
        dragging = false;
        downAt = performance.now();
        longTimer = setTimeout(() => {
          consumed = true;
          tap('click', e.clientX, e.clientY, 1);
          haptic([10, 40, 10]);
        }, 550);
      } else if (pts.size === 2) {
        if (longTimer) clearTimeout(longTimer);
        if (dragging) {
          const p = [...pts.values()][0];
          tap('up', p.x, p.y);
          dragging = false;
        }
        consumed = true;
        const c = center();
        const v = viewRef.current;
        pinch = { d0: c.d, s0: v.s, mx: c.x, my: c.y, x0: v.x, y0: v.y, scrolled: false };
        scrollAcc = { x: 0, y: 0 };
      }
    };
    const move = (e: PointerEvent) => {
      const p = pts.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      p.x = e.clientX;
      p.y = e.clientY;
      if (pts.size === 1 && !consumed) {
        if (!dragging && Math.hypot(p.x - p.sx, p.y - p.sy) > 10) {
          if (longTimer) clearTimeout(longTimer);
          dragging = true;
          tap('down', p.sx, p.sy);
        }
        if (dragging) tap('move', p.x, p.y);
      } else if (pts.size === 2 && pinch) {
        const c = center();
        const ratio = c.d / Math.max(1, pinch.d0);
        if (pinch.s0 === 1 && Math.abs(ratio - 1) < 0.12 && !(viewRef.current.s > 1)) {
          // two-finger swipe at 1x → scroll the computer
          pinch.scrolled = true;
          scrollAcc.y += (dy / 2) * 5;
          scrollAcc.x += (-dx / 2) * 5;
          const sx = Math.trunc(scrollAcc.x);
          const sy = Math.trunc(scrollAcc.y);
          if (sx || sy) {
            conn.send({ t: 's', x: sx, y: sy });
            scrollAcc.x -= sx;
            scrollAcc.y -= sy;
          }
          return;
        }
        const s = Math.max(1, Math.min(6, pinch.s0 * ratio));
        // keep the point under the fingers anchored
        const r = boxRef.current!.getBoundingClientRect();
        const ox = pinch.mx - (r.left + r.width / 2);
        const oy = pinch.my - (r.top + r.height / 2);
        const k = s / pinch.s0;
        const x = ox - (ox - pinch.x0) * k + (c.x - pinch.mx);
        const y = oy - (oy - pinch.y0) * k + (c.y - pinch.my);
        setView(clampView(s, x, y));
      }
    };
    const up = (e: PointerEvent) => {
      const p = pts.get(e.pointerId);
      if (!p) return;
      pts.delete(e.pointerId);
      if (longTimer) clearTimeout(longTimer);
      if (pts.size === 1) {
        // one finger left after a pinch: don't start a drag with it
        consumed = true;
        return;
      }
      if (pts.size > 0) return;
      const dur = performance.now() - downAt;
      if (dragging) {
        tap('up', p.x, p.y);
        dragging = false;
      } else if (maxPts === 2 && pinch && !pinch.scrolled && Math.abs(viewRef.current.s - pinch.s0) < 0.05 && dur < 300) {
        tap('click', pinch.mx, pinch.my, 1);
        haptic([8, 30, 8]);
      } else if (!consumed && dur < 450) {
        const right = nextRightRef.current;
        tap('click', p.x, p.y, right ? 1 : 0);
        if (right) setNextRight(false);
        haptic(8);
      }
      pinch = null;
      if (viewRef.current.s < 1.05) setView({ s: 1, x: 0, y: 0 });
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      if (longTimer) clearTimeout(longTimer);
    };
  }, [conn, displayId]);

  const fullscreen = () => {
    const el = document.documentElement;
    if (document.fullscreenElement) void document.exitFullscreen?.();
    else void el.requestFullscreen?.().catch(() => {});
  };

  return (
    <div className="screen-view">
      <div ref={boxRef} className="screen-box" aria-label="Computer screen. Tap to click, long-press to right-click, pinch to zoom.">
        <div
          ref={layerRef}
          className="screen-layer"
          style={{ width: fit.w, height: fit.h, transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` }}
        >
          <video ref={videoRef} muted playsInline autoPlay style={{ display: media === 'video' ? 'block' : 'none' }} />
          <img ref={imgRef} alt="" style={{ display: media === 'snap' ? 'block' : 'none' }} draggable={false} />
        </div>
        {media === 'loading' && <div className="screen-msg"><span className="spinner" />Connecting to the screen…</div>}
        {media === 'none' && (
          <div className="screen-msg">
            Screen view needs the DeCom desktop app on this computer. You can still use the Touchpad and Keyboard tabs.
          </div>
        )}
        {media === 'paused' && <div className="screen-msg">Remote control is paused on this computer.</div>}
        <div className="screen-tools">
          {media === 'video' || media === 'snap' ? (
            <span className="badge">
              {media === 'video' ? 'Live' : 'Snapshots'}
              {fps !== null ? ` · ${fps} fps` : ''}
            </span>
          ) : (
            <span />
          )}
          <div className="tools-right">
            {view.s > 1 && (
              <button className="tool" onClick={() => setView({ s: 1, x: 0, y: 0 })} aria-label="Reset zoom">
                <I.zoomOut />
              </button>
            )}
            <button className={`tool ${nextRight ? 'on' : ''}`} onClick={() => setNextRight((v) => !v)} aria-pressed={nextRight} aria-label="Next tap is a right-click">
              <I.rightClick />
            </button>
            <button className={`tool ${pad ? 'on' : ''}`} onClick={() => (setPad((v) => !v), setKb(false))} aria-pressed={pad} aria-label="Touchpad">
              <I.mouse />
            </button>
            <button className={`tool ${kb ? 'on' : ''}`} onClick={() => (setKb((v) => !v), setPad(false))} aria-pressed={kb} aria-label="Keyboard">
              <I.keyboard />
            </button>
            <button className="tool" onClick={fullscreen} aria-label="Full screen">
              <I.expand />
            </button>
          </div>
        </div>
      </div>
      {kb && (
        <div className="screen-overlay-panel">
          <LiveTyper send={send} autoFocus />
          <QuickKeys send={send} />
        </div>
      )}
      {pad && (
        <div className="screen-overlay-panel">
          <Touchpad conn={conn} compact />
        </div>
      )}
    </div>
  );
}
