import { useEffect, useMemo, useState } from 'react';
import type { Header } from '../../shared/secure';
import type { PcConnection } from './conn';
import { KeyboardTab, type Send } from './Keyboard';
import { ScreenView } from './ScreenView';
import { Touchpad } from './Touchpad';
import { AppsTab } from './AppsTab';
import { MoreTab } from './MoreTab';
import { AssistTab } from './AssistTab';
import { isAndroid, isNative } from './native';
import { I, Sheet, toast, useConnState, useConnsState } from './ui';

type Tab = 'assist' | 'screen' | 'pad' | 'keys' | 'apps' | 'more';
const TABS: { id: Tab; label: string; icon: keyof typeof I }[] = [
  { id: 'assist', label: 'Assist', icon: 'mic' },
  { id: 'screen', label: 'Screen', icon: 'screen' },
  { id: 'pad', label: 'Touch', icon: 'pad' },
  { id: 'keys', label: 'Keys', icon: 'keyboard' },
  { id: 'apps', label: 'Apps', icon: 'apps' },
  { id: 'more', label: 'More', icon: 'more' },
];

/** Inputs that make sense to mirror to several computers at once. */
const MIRRORABLE = new Set(['text', 'bs', 'key', 'media', 'sys', 'url', 'clip']);

export function Computer({
  conn,
  others,
  mirror,
  setMirror,
  onBack,
  onForget,
  showBack,
}: {
  conn: PcConnection;
  others: PcConnection[];
  mirror: string[];
  setMirror: (fps: string[]) => void;
  onBack: () => void;
  onForget: () => void;
  showBack: boolean;
}) {
  const state = useConnState(conn);
  useConnsState(others);
  const [tab, setTab] = useState<Tab>(() => (localStorage.getItem('decom.tab') as Tab) || (isNative() ? 'assist' : 'screen'));
  const [displayId, setDisplayId] = useState<string>('');
  const [mirrorSheet, setMirrorSheet] = useState(false);
  const [paused, setPaused] = useState(false);
  const [appBar, setAppBar] = useState(() => isAndroid() && !isNative() && localStorage.getItem('decom.hideAppBar') !== '1');

  useEffect(() => {
    try {
      localStorage.setItem('decom.tab', tab);
    } catch {
      /* ignore */
    }
  }, [tab]);

  useEffect(() => {
    const d = conn.displays;
    if (d.length && !d.some((x) => x.id === displayId)) setDisplayId((d.find((x) => x.primary) ?? d[0]).id);
    setPaused(!!conn.welcome?.paused);
  }, [conn, state, displayId]);

  useEffect(
    () =>
      conn.on((h) => {
        if (h.t === 'toast') toast(String(h.msg));
        if (h.t === 'paused') setPaused(!!h.on);
      }),
    [conn],
  );

  const mirrored = others.filter((o) => mirror.includes(o.fp) && o.state.kind === 'ready');
  const send: Send = useMemo(
    () => (h: Header, body?: Uint8Array) => {
      conn.send(h, body);
      if (MIRRORABLE.has(h.t)) for (const o of mirrored) o.send(h, body);
    },
    [conn, mirrored],
  );

  const ready = state?.kind === 'ready';
  const status =
    state?.kind === 'ready'
      ? paused
        ? 'Paused on the computer'
        : `Connected · ${conn.rtt ?? '…'} ms`
      : state?.kind === 'offline'
        ? 'Offline · retrying'
        : state?.kind === 'error'
          ? 'Not connected'
          : 'Connecting…';

  return (
    <div className="computer">
      <header className="topbar">
        {showBack && (
          <button className="icon-btn" onClick={onBack} aria-label="All computers">
            <I.back />
          </button>
        )}
        <div className="title">
          <strong className="ellipsis">{conn.name}</strong>
          <small className={`status ${ready ? (paused ? 'warn' : 'ok') : 'bad'}`}>
            <span className="dot" />
            {status}
          </small>
        </div>
        {conn.displays.length > 1 && tab === 'screen' && (
          <select className="display-pick" value={displayId} onChange={(e) => setDisplayId(e.target.value)} aria-label="Screen">
            {conn.displays.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </select>
        )}
        {others.length > 0 && (
          <button className={`icon-btn ${mirrored.length ? 'accent' : ''}`} onClick={() => setMirrorSheet(true)} aria-label="Control several computers at once">
            <I.broadcast />
            {mirrored.length > 0 && <span className="count">{mirrored.length + 1}</span>}
          </button>
        )}
      </header>

      {appBar && (
        <div className="app-bar">
          <span className="grow">Talk to your computer with the DeCom app</span>
          <a className="app-bar-get" href="/decom.apk" download>
            Get app
          </a>
          <button
            className="app-bar-x"
            aria-label="Dismiss"
            onClick={() => {
              setAppBar(false);
              try {
                localStorage.setItem('decom.hideAppBar', '1');
              } catch {
                /* ignore */
              }
            }}
          >
            <I.x width={16} height={16} />
          </button>
        </div>
      )}

      {mirrored.length > 0 && (
        <div className="mirror-banner" onClick={() => setMirrorSheet(true)}>
          <I.broadcast width={16} /> Typing, shortcuts and media also go to {mirrored.map((m) => m.name).join(', ')}
        </div>
      )}

      <main className="content">
        {!ready ? (
          <div className="center-msg">
            {state?.kind === 'error' ? (
              <>
                <p>{state.message}</p>
                <button className="btn danger" onClick={onForget}>
                  Remove this computer
                </button>
              </>
            ) : (
              <>
                <span className="spinner big" />
                <p>{state?.kind === 'offline' ? `Can't reach ${conn.name}. Is DeCom running and on the same Wi-Fi?` : `Connecting to ${conn.name}…`}</p>
                {state?.kind === 'offline' && (
                  <button className="btn" onClick={() => conn.reconnect()}>
                    <I.refresh /> Retry now
                  </button>
                )}
              </>
            )}
          </div>
        ) : (
          <>
            {tab === 'assist' && <AssistTab conn={conn} />}
            {tab === 'screen' && displayId && <ScreenView key={`${conn.fp}-${displayId}`} conn={conn} send={send} displayId={displayId} />}
            {tab === 'pad' && (
              <div className="tab-body">
                <Touchpad conn={conn} />
              </div>
            )}
            {tab === 'keys' && <KeyboardTab send={send} />}
            {tab === 'apps' && <AppsTab conn={conn} send={send} />}
            {tab === 'more' && <MoreTab conn={conn} send={send} onForget={onForget} />}
          </>
        )}
      </main>

      <nav className="tabbar" aria-label="Controls">
        {TABS.map((t) => {
          const Icon = I[t.icon];
          return (
            <button key={t.id} className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)} aria-current={tab === t.id}>
              <Icon />
              <span>{t.label}</span>
            </button>
          );
        })}
      </nav>

      {mirrorSheet && (
        <Sheet title="Control several at once" onClose={() => setMirrorSheet(false)}>
          <p className="hint">
            Anything you type, keyboard shortcuts, links, media keys and lock/sleep go to <b>{conn.name}</b> and every computer you switch on
            here. The mouse and screen stay on {conn.name}.
          </p>
          <div className="list">
            {others.map((o) => {
              const on = mirror.includes(o.fp);
              const ok = o.state.kind === 'ready';
              return (
                <label className={`list-row ${ok ? '' : 'disabled'}`} key={o.fp}>
                  <span className={`dot ${ok ? 'ok' : 'bad'}`} />
                  <span className="grow">{o.name}</span>
                  <input
                    type="checkbox"
                    className="switch"
                    checked={on}
                    disabled={!ok}
                    onChange={() => setMirror(on ? mirror.filter((f) => f !== o.fp) : [...mirror, o.fp])}
                  />
                </label>
              );
            })}
          </div>
        </Sheet>
      )}
    </div>
  );
}
