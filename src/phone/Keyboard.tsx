import { useRef, useState } from 'react';
import { SHORTCUTS, type Modifier } from '../../shared/protocol';
import type { Header } from '../../shared/secure';
import { haptic, I } from './ui';

export type Send = (h: Header, body?: Uint8Array) => void;

// Mobile keyboards don't send reliable key events, so we keep a sentinel
// character in the field and diff each change: deletions → Backspace,
// insertions → typed text. This also makes autocorrect work.
const SENTINEL = '​';

export function LiveTyper({ send, placeholder = 'Tap here and type…', autoFocus = false }: { send: Send; placeholder?: string; autoFocus?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  const prev = useRef(SENTINEL);
  const composing = useRef(false);

  const flush = (value: string) => {
    const before = prev.current;
    let i = 0;
    while (i < before.length && i < value.length && before[i] === value[i]) i++;
    const deleted = before.length - i;
    const inserted = value.slice(i);
    if (deleted > 0) send({ t: 'bs', n: deleted });
    if (inserted) send({ t: 'text', s: inserted.replaceAll(SENTINEL, '') });
    prev.current = value;
    if (!value.startsWith(SENTINEL) || value.length > 60) reset();
  };
  const reset = () => {
    prev.current = SENTINEL;
    if (ref.current) {
      ref.current.value = SENTINEL;
      ref.current.setSelectionRange(1, 1);
    }
  };

  return (
    <input
      ref={ref}
      className="typer"
      defaultValue={SENTINEL}
      placeholder={placeholder}
      autoFocus={autoFocus}
      autoCapitalize="off"
      autoComplete="off"
      spellCheck={false}
      enterKeyHint="send"
      aria-label="Type on the computer"
      onFocus={(e) => {
        const el = e.currentTarget;
        requestAnimationFrame(() => el.setSelectionRange(el.value.length, el.value.length));
      }}
      onCompositionStart={() => (composing.current = true)}
      onCompositionEnd={(e) => {
        composing.current = false;
        flush(e.currentTarget.value);
      }}
      onInput={(e) => {
        if (!composing.current || /Android/.test(navigator.userAgent)) flush(e.currentTarget.value);
      }}
      onKeyDown={(e) => {
        const map: Record<string, string> = { Enter: 'enter', Tab: 'tab', Escape: 'esc', ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
        const k = map[e.key];
        if (k) {
          e.preventDefault();
          send({ t: 'key', k, mods: [] });
          if (k === 'enter') reset();
        } else if (e.key === 'Backspace' && e.currentTarget.value === SENTINEL) {
          // nothing left in the field: still delete on the PC
          e.preventDefault();
          send({ t: 'bs', n: 1 });
        }
      }}
    />
  );
}

const KEYROW: { label: string; k: string; wide?: boolean }[] = [
  { label: 'Esc', k: 'esc' },
  { label: 'Tab', k: 'tab' },
  { label: '⌫', k: 'backspace' },
  { label: 'Del', k: 'delete' },
  { label: 'Enter', k: 'enter', wide: true },
];
const NAV: { label: string; k: string }[] = [
  { label: 'Home', k: 'home' },
  { label: '↑', k: 'up' },
  { label: 'End', k: 'end' },
  { label: 'PgUp', k: 'pageup' },
  { label: '←', k: 'left' },
  { label: '↓', k: 'down' },
  { label: '→', k: 'right' },
  { label: 'PgDn', k: 'pagedown' },
];

export function QuickKeys({ send }: { send: Send }) {
  return (
    <div className="quickkeys">
      {['esc', 'tab', 'backspace', 'enter', 'left', 'up', 'down', 'right'].map((k) => (
        <button
          key={k}
          className="key sm"
          onClick={() => {
            haptic(6);
            send({ t: 'key', k, mods: [] });
          }}
        >
          {({ esc: 'Esc', tab: 'Tab', backspace: '⌫', enter: '⏎', left: '←', up: '↑', down: '↓', right: '→' } as Record<string, string>)[k]}
        </button>
      ))}
    </div>
  );
}

export function KeyboardTab({ send }: { send: Send }) {
  const [mods, setMods] = useState<Modifier[]>([]);
  const [compose, setCompose] = useState('');
  const [showF, setShowF] = useState(false);
  const press = (k: string) => {
    haptic(6);
    send({ t: 'key', k, mods });
    if (mods.length) setMods([]);
  };
  const toggle = (m: Modifier) => setMods((v) => (v.includes(m) ? v.filter((x) => x !== m) : [...v, m]));
  const groups = [...new Set(SHORTCUTS.map((s) => s.group))];

  return (
    <div className="tab-body scroll">
      <section className="panel">
        <h3>Type live</h3>
        <LiveTyper send={send} />
        <p className="hint">Every letter appears on the computer as you type. Use the phone's keyboard, voice typing or paste.</p>
      </section>

      <section className="panel">
        <div className="mods">
          {(['ctrl', 'shift', 'alt', 'win'] as Modifier[]).map((m) => (
            <button key={m} className={`key mod ${mods.includes(m) ? 'on' : ''}`} onClick={() => toggle(m)} aria-pressed={mods.includes(m)}>
              {m === 'win' ? '⊞ Win' : m[0].toUpperCase() + m.slice(1)}
            </button>
          ))}
        </div>
        {mods.length > 0 && <p className="hint">Next key is sent with {mods.join(' + ')}. Letters below:</p>}
        {mods.length > 0 && (
          <div className="letters">
            {'abcdefghijklmnopqrstuvwxyz0123456789'.split('').map((c) => (
              <button key={c} className="key sm" onClick={() => press(c)}>
                {c.toUpperCase()}
              </button>
            ))}
          </div>
        )}
        <div className="keyrow">
          {KEYROW.map((k) => (
            <button key={k.k} className={`key ${k.wide ? 'wide' : ''}`} onClick={() => press(k.k)}>
              {k.label}
            </button>
          ))}
        </div>
        <div className="navgrid">
          {NAV.map((k) => (
            <button key={k.k} className="key" onClick={() => press(k.k)}>
              {k.label}
            </button>
          ))}
        </div>
        <button className="link-btn" onClick={() => setShowF((v) => !v)}>
          {showF ? 'Hide' : 'Show'} F1–F12
        </button>
        {showF && (
          <div className="letters">
            {Array.from({ length: 12 }, (_, i) => `f${i + 1}`).map((k) => (
              <button key={k} className="key sm" onClick={() => press(k)}>
                {k.toUpperCase()}
              </button>
            ))}
          </div>
        )}
      </section>

      {groups.map((g) => (
        <section className="panel" key={g}>
          <h3>{g}</h3>
          <div className="chips">
            {SHORTCUTS.filter((s) => s.group === g).map((s) => (
              <button
                key={s.label}
                className="chip-btn"
                onClick={() => {
                  haptic(6);
                  send({ t: 'key', k: s.key, mods: s.mods });
                }}
              >
                {s.label}
                <small>{[...s.mods, s.key].map((x) => (x === 'win' ? '⊞' : x.length === 1 ? x.toUpperCase() : x[0].toUpperCase() + x.slice(1))).join('+')}</small>
              </button>
            ))}
          </div>
        </section>
      ))}

      <section className="panel">
        <h3>Compose, then send</h3>
        <textarea
          className="compose"
          rows={3}
          value={compose}
          onChange={(e) => setCompose(e.target.value)}
          placeholder="Write or paste a longer text, then send it in one go"
        />
        <button
          className="btn primary"
          disabled={!compose}
          onClick={() => {
            send({ t: 'text', s: compose });
            setCompose('');
          }}
        >
          <I.keyboard /> Type it on the computer
        </button>
      </section>
    </div>
  );
}
