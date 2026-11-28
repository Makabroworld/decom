import { useEffect, useMemo, useState } from 'react';
import type { AppEntry } from '../../shared/protocol';
import type { PcConnection } from './conn';
import type { Send } from './Keyboard';
import { haptic, I } from './ui';

const hue = (s: string) => {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
};

export function AppsTab({ conn, send }: { conn: PcConnection; send: Send }) {
  const [apps, setApps] = useState<AppEntry[] | null>(null);
  const [q, setQ] = useState('');
  const [url, setUrl] = useState('');
  const [recent, setRecent] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(`decom.recent.${conn.fp}`) ?? '[]');
    } catch {
      return [];
    }
  });

  useEffect(() => {
    const off = conn.on((h) => {
      if (h.t === 'apps' && Array.isArray(h.list)) setApps(h.list as AppEntry[]);
    });
    conn.send({ t: 'apps' });
    return () => void off();
  }, [conn]);

  const filtered = useMemo(() => {
    if (!apps) return [];
    const s = q.trim().toLowerCase();
    return s ? apps.filter((a) => a.name.toLowerCase().includes(s)) : apps;
  }, [apps, q]);
  const recentApps = (apps ?? []).filter((a) => recent.includes(a.id)).sort((a, b) => recent.indexOf(a.id) - recent.indexOf(b.id));

  const launch = (a: AppEntry) => {
    haptic(10);
    conn.send({ t: 'launch', id: a.id });
    const next = [a.id, ...recent.filter((r) => r !== a.id)].slice(0, 8);
    setRecent(next);
    try {
      localStorage.setItem(`decom.recent.${conn.fp}`, JSON.stringify(next));
    } catch {
      /* ignore */
    }
  };

  const Tile = ({ a }: { a: AppEntry }) => (
    <button className="app-tile" onClick={() => launch(a)}>
      <span className="app-icon" style={{ background: `hsl(${hue(a.name)} 55% 45%)` }}>
        {a.name.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 1).toUpperCase() || '•'}
      </span>
      <span className="app-name">{a.name}</span>
    </button>
  );

  return (
    <div className="tab-body scroll">
      <section className="panel">
        <h3>Open a link on the computer</h3>
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            if (!url.trim()) return;
            send({ t: 'url', url: url.trim() });
            setUrl('');
          }}
        >
          <input className="input" type="url" inputMode="url" placeholder="example.com" value={url} onChange={(e) => setUrl(e.target.value)} />
          <button className="btn primary" type="submit" aria-label="Open link">
            <I.link />
          </button>
        </form>
      </section>
      <section className="panel">
        <div className="search">
          <I.search />
          <input className="input bare" placeholder={apps ? `Search ${apps.length} apps` : 'Loading apps…'} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        {!q && recentApps.length > 0 && (
          <>
            <h3 className="sub">Recent</h3>
            <div className="app-grid">
              {recentApps.map((a) => (
                <Tile key={a.id} a={a} />
              ))}
            </div>
            <h3 className="sub">All apps</h3>
          </>
        )}
        {apps === null ? (
          <p className="hint">
            <span className="spinner" /> Asking the computer for its apps…
          </p>
        ) : (
          <div className="app-grid">
            {filtered.map((a) => (
              <Tile key={a.id} a={a} />
            ))}
            {filtered.length === 0 && <p className="hint">No app matches “{q}”.</p>}
          </div>
        )}
      </section>
    </div>
  );
}
