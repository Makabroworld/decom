import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { fingerprint } from '../../shared/secure';
import type { PeerInfo } from '../../shared/protocol';
import { loadComputers, PcConnection, saveComputers, type PairTarget, type SavedComputer } from './conn';
import { Computer } from './Computer';
import { Home } from './Home';
import { I, Toaster, useConnState } from './ui';
import { isNative, onBackButton, onDeepLink } from './native';
import { Scanner } from './Scanner';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import './phone.css';
import './theme.css';

/** Read (and remove) pairing info from the QR link's #fragment. */
function takePairFromHash(): PairTarget | null {
  const h = location.hash;
  if (!h.startsWith('#pair&')) return null;
  history.replaceState(null, '', location.pathname);
  const p = new URLSearchParams(h.slice('#pair&'.length));
  const pub = p.get('k');
  const token = p.get('t');
  if (!pub || !token) return null;
  const addr = location.protocol === 'https:' ? location.origin : location.host;
  return { addr, pub, token, name: p.get('n') ?? 'Computer' };
}

function PairView({ conn, onDone, onCancel }: { conn: PcConnection; onDone: () => void; onCancel: () => void }) {
  const st = useConnState(conn);
  useEffect(() => {
    if (st?.kind === 'ready') onDone();
  }, [st, onDone]);
  return (
    <div className="pairing">
      <p className="eyebrow">Connecting</p>
      <h1 className="display">{conn.name}</h1>
      {st?.kind === 'connecting' && (
        <p>
          <span className="spinner" /> Setting up an encrypted connection…
        </p>
      )}
      {st?.kind === 'pending' && (
        <>
          <p>Check that the computer shows this code, then click <b>Allow</b> there:</p>
          <div className="sas" aria-label={`Code ${st.sas.split('').join(' ')}`}>
            {st.sas.slice(0, 3)} {st.sas.slice(3)}
          </div>
          <p className="hint">If the codes don't match, click Deny: someone may be trying to intercept the connection.</p>
        </>
      )}
      {st?.kind === 'error' && (
        <>
          <p className="error-text">{st.message}</p>
          <button className="btn" onClick={onCancel}>
            Back
          </button>
        </>
      )}
      {st?.kind !== 'error' && (
        <button className="btn ghost" onClick={onCancel}>
          Cancel
        </button>
      )}
    </div>
  );
}

function Welcome({ onScan }: { onScan: () => void }) {
  const native = isNative();
  return (
    <div className="pairing">
      <img src="/logo.png" alt="DeCom" className="welcome-logo" />
      <h1 className="display">
        Your computer, <em>in hand.</em>
      </h1>
      <p>See the screen, take control, or just say what you need. DeCom does it on your computer.</p>
      {native ? (
        <button className="btn primary big-cta" onClick={onScan}>
          Scan a code
        </button>
      ) : (
        <ol className="steps">
          <li>Open DeCom on your computer.</li>
          <li>Scan its QR code with this phone's camera.</li>
          <li>Add more computers the same way.</li>
        </ol>
      )}
      <p className="hint">
        <I.shield width={14} height={14} /> Phone and computer talk directly over your Wi-Fi, end-to-end encrypted.
      </p>
    </div>
  );
}

function App() {
  const [computers, setComputers] = useState<SavedComputer[]>(loadComputers);
  const conns = useRef(new Map<string, PcConnection>());
  const [pairing, setPairing] = useState<PcConnection | null>(null);
  const [active, setActive] = useState<string | null>(() => {
    const saved = loadComputers();
    const last = localStorage.getItem('decom.active');
    if (last && saved.some((c) => c.fp === last)) return last;
    return saved.length === 1 ? saved[0].fp : null;
  });
  const [mirror, setMirror] = useState<string[]>([]);
  const [scanning, setScanning] = useState(false);
  const [, force] = useState(0);

  const upsert = useCallback((c: SavedComputer) => {
    setComputers((list) => {
      const next = [...list.filter((x) => x.fp !== c.fp), c].sort((a, b) => a.addedAt - b.addedAt);
      saveComputers(next);
      return next;
    });
  }, []);

  // one live connection per saved computer
  for (const c of computers) {
    if (!conns.current.has(c.fp)) {
      const conn = new PcConnection({ computer: c });
      conn.onPaired = upsert;
      conns.current.set(c.fp, conn);
    }
  }
  for (const [fp, conn] of conns.current) {
    if (!computers.some((c) => c.fp === fp)) {
      conn.close();
      conns.current.delete(fp);
    }
  }
  const list = useMemo(() => computers.map((c) => conns.current.get(c.fp)!).filter(Boolean), [computers]);

  const startPair = useCallback(
    (target: PairTarget) => {
      const fp = target.pub ? fingerprint(target.pub) : '';
      const existing = computers.find((c) => c.fp === fp);
      if (existing) {
        // already paired: just update the address (DHCP may have changed it) and open it
        if (existing.addr !== target.addr) {
          conns.current.get(fp)?.close();
          conns.current.delete(fp);
          upsert({ ...existing, addr: target.addr });
        }
        setActive(fp);
        return;
      }
      const conn = new PcConnection({ pair: target });
      conn.onPaired = (c) => {
        conns.current.set(c.fp, conn);
        upsert(c);
        setActive(c.fp);
      };
      setPairing(conn);
    },
    [computers, upsert],
  );

  // QR link → pair (runs once)
  const pairRef = useRef(startPair);
  pairRef.current = startPair;
  useEffect(() => {
    const check = () => {
      const t = takePairFromHash();
      if (t) pairRef.current(t);
    };
    check();
    window.addEventListener('hashchange', check);
    return () => window.removeEventListener('hashchange', check);
  }, []);

  // decom:// links (from the browser landing page) open straight into pairing
  const startRef = useRef(startPair);
  startRef.current = startPair;
  useEffect(() => onDeepLink((t) => startRef.current(t)), []);

  // Android back button
  const backRef = useRef<() => boolean>(() => false);
  backRef.current = () => {
    if (scanning) return setScanning(false), true;
    if (active) return setActive(null), true;
    return false;
  };
  useEffect(() => onBackButton(() => backRef.current()), []);

  useEffect(() => {
    try {
      if (active) localStorage.setItem('decom.active', active);
      else localStorage.removeItem('decom.active');
    } catch {
      /* ignore */
    }
  }, [active]);

  // reconnect when the phone wakes up / comes back to the app
  useEffect(() => {
    const wake = () => !document.hidden && conns.current.forEach((c) => c.reconnect());
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    return () => {
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    };
  }, []);

  // A computer's IP changed? Ask the computers we can reach where it went (LAN discovery).
  useEffect(() => {
    const offs = list.map((c) =>
      c.on((h) => {
        if (h.t !== 'peers' || !Array.isArray(h.list)) return;
        for (const p of h.list as PeerInfo[]) {
          const saved = computers.find((x) => x.fp === p.fp);
          const conn = conns.current.get(p.fp);
          const addr = `${p.addrs[0]}:${p.port}`;
          if (saved && conn && conn.state.kind !== 'ready' && saved.addr !== addr && p.pub === saved.pub) {
            conn.close();
            conns.current.delete(p.fp);
            upsert({ ...saved, addr });
          }
        }
      }),
    );
    const t = setInterval(() => {
      if (list.some((c) => c.state.kind === 'offline')) list.find((c) => c.state.kind === 'ready')?.send({ t: 'peers' });
    }, 8000);
    return () => {
      clearInterval(t);
      offs.forEach((o) => o());
    };
  }, [list, computers, upsert]);

  const forget = (fp: string) => {
    if (!confirm('Forget this computer? You will need to scan its QR code again.')) return;
    setComputers((l) => {
      const next = l.filter((c) => c.fp !== fp);
      saveComputers(next);
      return next;
    });
    setMirror((m) => m.filter((x) => x !== fp));
    setActive(null);
    force((x) => x + 1);
  };

  if (scanning) {
    return (
      <Scanner
        onClose={() => setScanning(false)}
        onFound={(t) => {
          setScanning(false);
          startPair(t);
        }}
      />
    );
  }
  if (pairing) {
    return (
      <>
        <PairView
          conn={pairing}
          onDone={() => setPairing(null)}
          onCancel={() => {
            if (!pairing.computer) pairing.close();
            setPairing(null);
          }}
        />
        <Toaster />
      </>
    );
  }
  if (list.length === 0) return <Welcome onScan={() => setScanning(true)} />;

  const current = active ? conns.current.get(active) : undefined;
  return (
    <>
      {current ? (
        <Computer
          key={current.fp}
          conn={current}
          others={list.filter((c) => c !== current)}
          mirror={mirror}
          setMirror={setMirror}
          showBack
          onBack={() => setActive(null)}
          onForget={() => forget(current.fp)}
        />
      ) : (
        <Home conns={list} onOpen={setActive} onPair={(t) => startPair(t)} onScan={isNative() ? () => setScanning(true) : undefined} />
      )}
      <Toaster />
    </>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
