import { useEffect, useRef, useState } from 'react';
import { DEFAULT_PORT, type PeerInfo } from '../../shared/protocol';
import type { Header } from '../../shared/secure';
import { probe, type PcConnection } from './conn';
import { LiveTyper } from './Keyboard';
import { isNative } from './native';
import { haptic, I, Sheet, toast, useConnsState } from './ui';

function Thumb({ conn }: { conn: PcConnection }) {
  const [url, setUrl] = useState('');
  const ready = conn.state.kind === 'ready';
  const can = ready && conn.welcome?.features.snapshot && !conn.welcome?.paused;
  useEffect(() => {
    if (!can) return;
    let last = '';
    let timer: ReturnType<typeof setTimeout>;
    const d = conn.displays.find((x) => x.primary) ?? conn.displays[0];
    const ask = () => {
      if (!document.hidden) conn.send({ t: 'snap', d: d?.id ?? '', w: 480 });
      timer = setTimeout(ask, 2500);
    };
    const off = conn.on((h, body) => {
      if (h.t === 'snap' && h.seq === undefined) {
        const u = URL.createObjectURL(new Blob([body as BlobPart], { type: 'image/jpeg' }));
        if (last) URL.revokeObjectURL(last);
        last = u;
        setUrl(u);
      }
    });
    ask();
    return () => {
      clearTimeout(timer);
      off();
      if (last) URL.revokeObjectURL(last);
    };
  }, [conn, can]);
  return (
    <div className="thumb">
      {can && url ? <img src={url} alt="" /> : <I.monitor width={40} height={40} />}
    </div>
  );
}

export function Home({
  conns,
  onOpen,
  onPair,
  onScan,
}: {
  conns: PcConnection[];
  onOpen: (fp: string) => void;
  onPair: (target: { addr: string; pub: string; name: string }) => void;
  onScan?: () => void;
}) {
  useConnsState(conns);
  const [adding, setAdding] = useState(false);
  const [all, setAll] = useState(false);
  const [hideInstall, setHideInstall] = useState(() => localStorage.getItem('decom.hideInstall') === '1');
  const ready = conns.filter((c) => c.state.kind === 'ready');
  const standalone = isNative() || matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone;

  return (
    <div className="home">
      <header className="topbar">
        <img src="/icon.png" alt="" className="logo" />
        <div className="title">
          <strong>DeCom</strong>
          <small className="muted">
            {conns.length} computer{conns.length === 1 ? '' : 's'} · {ready.length} online
          </small>
        </div>
        {ready.length > 1 && (
          <button className="icon-btn" onClick={() => setAll(true)} aria-label="Control all computers">
            <I.broadcast />
          </button>
        )}
      </header>
      <main className="content scroll">
        {!standalone && !hideInstall && (
          <div className="install">
            <div>
              <b>Keep DeCom on your home screen</b>
              <p>
                {/iPhone|iPad/.test(navigator.userAgent)
                  ? 'Tap Share, then “Add to Home Screen”.'
                  : 'Open the browser menu (⋮), then “Add to Home screen”.'}{' '}
                Your computers stay paired.
              </p>
            </div>
            <button
              className="icon-btn"
              aria-label="Dismiss"
              onClick={() => {
                setHideInstall(true);
                try {
                  localStorage.setItem('decom.hideInstall', '1');
                } catch {
                  /* ignore */
                }
              }}
            >
              <I.x />
            </button>
          </div>
        )}

        <div className="wall">
          {conns.map((c) => {
            const st = c.state.kind;
            return (
              <button key={c.fp} className="pc-card" onClick={() => onOpen(c.fp)}>
                <Thumb conn={c} />
                <div className="pc-meta">
                  <span className={`dot ${st === 'ready' ? (c.welcome?.paused ? 'warn' : 'ok') : 'bad'}`} />
                  <strong className="ellipsis">{c.name}</strong>
                  <small className="muted">{st === 'ready' ? `${c.rtt ?? '…'} ms` : st === 'connecting' ? 'connecting' : 'offline'}</small>
                </div>
              </button>
            );
          })}
          <button className="pc-card add" onClick={() => setAdding(true)}>
            <div className="thumb">
              <I.plus width={36} height={36} />
            </div>
            <div className="pc-meta">
              <strong>Add a computer</strong>
            </div>
          </button>
        </div>
        <p className="hint center">
          <I.shield width={14} height={14} /> End-to-end encrypted on your local network. No cloud account.
        </p>
      </main>
      {adding && <AddSheet onScan={onScan ? () => (setAdding(false), onScan()) : undefined} conns={conns} onClose={() => setAdding(false)} onPair={(t) => (setAdding(false), onPair(t))} />}
      {all && <ControlAll conns={ready} onClose={() => setAll(false)} />}
    </div>
  );
}

function AddSheet({
  conns,
  onClose,
  onPair,
  onScan,
}: {
  conns: PcConnection[];
  onClose: () => void;
  onPair: (t: { addr: string; pub: string; name: string }) => void;
  onScan?: () => void;
}) {
  const [peers, setPeers] = useState<PeerInfo[]>([]);
  const [addr, setAddr] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const known = new Set(conns.map((c) => c.fp));

  useEffect(() => {
    const offs = conns.map((c) =>
      c.on((h) => {
        if (h.t === 'peers' && Array.isArray(h.list)) {
          setPeers((prev) => {
            const map = new Map(prev.map((p) => [p.fp, p]));
            for (const p of h.list as PeerInfo[]) map.set(p.fp, p);
            return [...map.values()];
          });
        }
      }),
    );
    const ask = () => conns.forEach((c) => c.send({ t: 'peers' }));
    ask();
    const t = setInterval(ask, 3000);
    return () => {
      clearInterval(t);
      offs.forEach((o) => o());
    };
  }, [conns]);

  const fresh = peers.filter((p) => !known.has(p.fp));

  const manual = async () => {
    setErr('');
    let a = addr.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!a) return;
    if (!/:\d+$/.test(a)) a += `:${DEFAULT_PORT}`;
    setBusy(true);
    try {
      const info = await probe(a);
      if (known.has(info.fp)) setErr(`${info.name} is already added.`);
      else onPair({ addr: a, pub: info.pub, name: info.name });
    } catch {
      setErr(`No DeCom found at ${a}. Check the address shown in the DeCom window.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Sheet title="Add a computer" onClose={onClose}>
      <p className="hint">
        Easiest: open DeCom on the other computer and <b>scan its QR code</b> with your camera. Or pick it below. You'll confirm a code on
        that computer.
      </p>
      {onScan && (
        <button className="btn primary block" onClick={onScan}>
          <I.scan /> Scan a QR code
        </button>
      )}
      <h3 className="sub">On your network</h3>
      <div className="list">
        {fresh.length === 0 && (
          <p className="hint">
            <span className="spinner" /> {conns.some((c) => c.state.kind === 'ready') ? 'Looking for other computers running DeCom…' : 'Connect to a computer first to search the network.'}
          </p>
        )}
        {fresh.map((p) => (
          <button className="list-row" key={p.fp} onClick={() => onPair({ addr: `${p.addrs[0]}:${p.port}`, pub: p.pub, name: p.name })}>
            <I.monitor />
            <span className="grow">
              {p.name}
              <small className="muted block">{p.addrs[0]}</small>
            </span>
            <span className="btn sm primary">Pair</span>
          </button>
        ))}
      </div>
      <h3 className="sub">By address</h3>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          void manual();
        }}
      >
        <input className="input" inputMode="decimal" placeholder="192.168.1.20" value={addr} onChange={(e) => setAddr(e.target.value)} />
        <button className="btn primary" disabled={busy || !addr}>
          {busy ? <span className="spinner" /> : 'Find'}
        </button>
      </form>
      {err && <p className="error-text">{err}</p>}
    </Sheet>
  );
}

function ControlAll({ conns, onClose }: { conns: PcConnection[]; onClose: () => void }) {
  const [sel, setSel] = useState<string[]>(() => conns.map((c) => c.fp));
  const [url, setUrl] = useState('');
  const selRef = useRef(sel);
  selRef.current = sel;
  const send = (h: Header) => {
    haptic(8);
    for (const c of conns) if (selRef.current.includes(c.fp)) c.send(h);
  };
  return (
    <Sheet title="Control all at once" onClose={onClose}>
      <div className="chips">
        {conns.map((c) => {
          const on = sel.includes(c.fp);
          return (
            <button key={c.fp} className={`chip-btn ${on ? 'on' : ''}`} onClick={() => setSel(on ? sel.filter((f) => f !== c.fp) : [...sel, c.fp])}>
              {on && <I.check width={14} />} {c.name}
            </button>
          );
        })}
      </div>
      <h3 className="sub">Type on {sel.length} computer{sel.length === 1 ? '' : 's'}</h3>
      <LiveTyper send={send} />
      <h3 className="sub">Actions</h3>
      <div className="chips">
        <button className="chip-btn" onClick={() => send({ t: 'media', a: 'playpause' })}>Play / pause</button>
        <button className="chip-btn" onClick={() => send({ t: 'media', a: 'volmute' })}>Mute</button>
        <button className="chip-btn" onClick={() => send({ t: 'key', k: 'd', mods: ['win'] })}>Show desktop</button>
        <button className="chip-btn" onClick={() => send({ t: 'key', k: 's', mods: ['ctrl'] })}>Save (Ctrl+S)</button>
        <button className="chip-btn" onClick={() => send({ t: 'key', k: 'f5', mods: [] })}>Refresh</button>
        <button className="chip-btn danger" onClick={() => (send({ t: 'sys', a: 'lock' }), toast(`Locked ${sel.length} computers`))}>
          Lock all
        </button>
      </div>
      <h3 className="sub">Open a link everywhere</h3>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault();
          if (url.trim()) send({ t: 'url', url: url.trim() });
          setUrl('');
        }}
      >
        <input className="input" type="url" inputMode="url" placeholder="example.com" value={url} onChange={(e) => setUrl(e.target.value)} />
        <button className="btn primary" aria-label="Open">
          <I.link />
        </button>
      </form>
    </Sheet>
  );
}
