import { useEffect, useRef, useState } from 'react';
import type { PcConnection } from './conn';
import { haptic } from './ui';

/**
 * Laptop-style touchpad:
 *  1 finger move → pointer (with acceleration)   tap → left click
 *  2 finger move → scroll                         2 finger tap → right click
 *  tap then hold+drag → drag (left button held)   3 finger tap → middle click
 */
export function Touchpad({ conn, compact = false }: { conn: PcConnection; compact?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [speed, setSpeed] = useState(() => Number(localStorage.getItem('decom.speed') ?? '1.6'));
  const [natural, setNatural] = useState(() => localStorage.getItem('decom.natural') !== '0');
  const [held, setHeld] = useState<number | null>(null);
  const cfg = useRef({ speed, natural });
  cfg.current = { speed, natural };

  useEffect(() => {
    try {
      localStorage.setItem('decom.speed', String(speed));
      localStorage.setItem('decom.natural', natural ? '1' : '0');
    } catch {
      /* ignore */
    }
  }, [speed, natural]);

  useEffect(() => {
    const el = ref.current!;
    const pts = new Map<number, { x: number; y: number; sx: number; sy: number; t: number }>();
    let maxPts = 0;
    let moved = false;
    let downAt = 0;
    let lastTapUp = 0;
    let dragging = false;
    let acc = { x: 0, y: 0, sx: 0, sy: 0 };
    let raf = 0;

    const flush = () => {
      raf = 0;
      if (acc.x || acc.y) {
        const ix = Math.trunc(acc.x);
        const iy = Math.trunc(acc.y);
        if (ix || iy) conn.send({ t: 'm', x: ix, y: iy });
        acc.x -= ix;
        acc.y -= iy;
      }
      if (acc.sx || acc.sy) {
        const sx = Math.trunc(acc.sx);
        const sy = Math.trunc(acc.sy);
        if (sx || sy) conn.send({ t: 's', x: sx, y: sy });
        acc.sx -= sx;
        acc.sy -= sy;
      }
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(flush);
    };

    const down = (e: PointerEvent) => {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: performance.now() });
      if (pts.size === 1) {
        maxPts = 1;
        moved = false;
        downAt = performance.now();
        // tap-then-hold: second touch within 300ms of a tap starts a drag
        if (downAt - lastTapUp < 300) {
          dragging = true;
          conn.send({ t: 'b', b: 0, d: 1 });
          haptic(12);
        }
      } else maxPts = Math.max(maxPts, pts.size);
    };
    const move = (e: PointerEvent) => {
      const p = pts.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      p.x = e.clientX;
      p.y = e.clientY;
      if (Math.hypot(p.x - p.sx, p.y - p.sy) > 6) moved = true;
      if (pts.size === 1) {
        const v = Math.hypot(dx, dy);
        const gain = cfg.current.speed * (1 + Math.min(v, 40) / 14);
        acc.x += dx * gain;
        acc.y += dy * gain;
      } else if (pts.size === 2) {
        // average both fingers; each finger contributes half
        const dir = cfg.current.natural ? 1 : -1;
        acc.sy += (dy / 2) * 6 * dir;
        acc.sx += (-dx / 2) * 6 * dir;
      }
      schedule();
    };
    const up = (e: PointerEvent) => {
      if (!pts.has(e.pointerId)) return;
      pts.delete(e.pointerId);
      if (pts.size > 0) return;
      const dur = performance.now() - downAt;
      if (dragging) {
        dragging = false;
        conn.send({ t: 'b', b: 0, d: 0 });
        if (!moved && dur < 250) conn.send({ t: 'c', b: 0, n: 1 }); // it was a double tap
        lastTapUp = 0;
        return;
      }
      if (!moved && dur < 260) {
        const b = maxPts >= 3 ? 2 : maxPts === 2 ? 1 : 0;
        conn.send({ t: 'c', b, n: 1 });
        haptic(b ? [8, 30, 8] : 8);
        lastTapUp = b === 0 ? performance.now() : 0;
      }
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    return () => {
      if (dragging) conn.send({ t: 'b', b: 0, d: 0 });
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      cancelAnimationFrame(raf);
    };
  }, [conn]);

  const hold = (b: number, d: boolean) => {
    conn.send({ t: 'b', b, d: d ? 1 : 0 });
    setHeld(d ? b : null);
    if (d) haptic(10);
  };

  return (
    <div className={`touchpad-wrap ${compact ? 'compact' : ''}`}>
      <div ref={ref} className="touchpad" aria-label="Touchpad">
        {!compact && (
          <div className="pad-hint">
            <span>1 finger: move · tap: click</span>
            <span>2 fingers: scroll · tap: right-click</span>
            <span>Tap, then hold and drag: drag</span>
          </div>
        )}
      </div>
      <div className="pad-buttons">
        {[0, 2, 1].map((b) => (
          <button
            key={b}
            className={`pad-btn ${held === b ? 'held' : ''} ${b === 2 ? 'mid' : ''}`}
            onPointerDown={(e) => {
              e.preventDefault();
              hold(b, true);
            }}
            onPointerUp={() => hold(b, false)}
            onPointerCancel={() => hold(b, false)}
            onContextMenu={(e) => e.preventDefault()}
          >
            {b === 0 ? 'Left' : b === 1 ? 'Right' : '•'}
          </button>
        ))}
      </div>
      {!compact && (
        <div className="pad-settings">
          <label>
            Speed
            <input type="range" min="0.6" max="3.5" step="0.1" value={speed} onChange={(e) => setSpeed(Number(e.target.value))} />
          </label>
          <label className="toggle">
            <input type="checkbox" checked={natural} onChange={(e) => setNatural(e.target.checked)} /> Natural scrolling
          </label>
        </div>
      )}
    </div>
  );
}
