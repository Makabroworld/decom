import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import './desk.css';

interface AiSettings {
  geminiModel: string;
  geminiVoice: string;
  chatModel: string;
  sttModel: string;
  ttsModel: string;
  ttsVoice: string;
  elevenVoice: string;
  elevenModel: string;
  elevenVoices: { id: string; name: string }[];
  available: string[];
}
interface DeskState {
  pc: { name: string; fp: string; port: number; input: 'windows' | 'dry-run' };
  addresses: string[];
  qr: { url: string; svg: string; expires: number };
  paused: boolean;
  settings: { approveQr: boolean; allowCodePairing: boolean; pcName: string; remote: boolean };
  tunnel: { state: 'off' | 'starting' | 'on' | 'error'; url: string | null; error: string | null; via: string | null };
  sessions: { id: string; name: string; ip: string; since: number; deviceId?: string; inputs: number; streaming: boolean }[];
  devices: { id: string; name: string; created: number; lastSeen: number }[];
  pending: { id: string; name: string; sas: string; viaQr: boolean; ip: string; at: number }[];
  peers: { fp: string; name: string; addrs: string[]; port: number }[];
  received: { at: number; name: string; path: string; size: number; device: string }[];
  inbox: string;
  logs: { at: number; kind: string; device?: string; msg: string }[];
  streamer: boolean;
  feed: { at: number; device: string; kind: string; text: string }[];
  ai: {
    configured: boolean;
    usingGemini: boolean;
    geminiHint: string;
    geminiFromEnv: boolean;
    keyHint: string;
    fromEnv: boolean;
    elevenHint: string;
    elevenFromEnv: boolean;
    geminiModels: string[];
    geminiVoices: { id: string; name: string }[];
    presetVoices: { id: string; name: string }[];
    settings: AiSettings;
    test: { ok: boolean; msg: string; at: number } | null;
    encrypted: boolean;
  };
}

type Page = 'pair' | 'phones' | 'activity' | 'settings';

const params = new URLSearchParams(location.search);
const token = params.get('token') ?? '';
const inApp = /Electron/.test(navigator.userAgent) || params.has('preview');

function ago(t: number) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}
function bytes(n: number) {
  return n < 1048576 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1048576).toFixed(1)} MB`;
}
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function Header({ label, title, children }: { label: string; title: ReactNode; children?: ReactNode }) {
  return (
    <header className="page-head">
      <p className="label">{label}</p>
      <h1>{title}</h1>
      {children && <p className="lede">{children}</p>}
    </header>
  );
}

function Section({ label, aside, children }: { label: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="section">
      <div className="section-head">
        <h2 className="label">{label}</h2>
        {aside}
      </div>
      {children}
    </section>
  );
}

function Switch({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return <input type="checkbox" role="switch" className="switch" checked={checked} onChange={(e) => onChange(e.target.checked)} />;
}

/* ---------------------------------------------------------------- pages */

function PairPage({ st, cmd }: { st: DeskState; cmd: (m: object) => void }) {
  const secs = Math.max(0, Math.round((st.qr.expires - Date.now()) / 1000));
  const remote = st.settings.remote;
  const tun = st.tunnel;
  const ready = !remote || (tun.state === 'on' && !!tun.url);
  const addr = remote ? (tun.url ? tun.url.replace('https://', '') : tun.state === 'error' ? tun.error ?? 'Tunnel error' : 'Opening a public address…') : st.addresses[0] ? `${st.addresses[0]}:${st.pc.port}` : 'offline';
  return (
    <div className="pair">
      <figure className={`qr-wrap ${ready ? '' : 'waiting'}`}>
        <div className="qr" dangerouslySetInnerHTML={{ __html: st.qr.svg }} aria-label="Pairing code" />
        <figcaption className="qr-meta mono">
          <span>{addr}</span>
          <span>
            {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, '0')}
          </span>
          <button className="text-btn" onClick={() => cmd({ t: 'rotate' })}>
            Refresh
          </button>
        </figcaption>
      </figure>
      <ol className="pair-steps">
        <li>
          <span className="num mono">01</span>
          <b>Scan</b>
        </li>
        <li>
          <span className="num mono">02</span>
          <b>Install</b>
        </li>
        <li>
          <span className="num mono">03</span>
          <b>Talk</b>
        </li>
        <li className="pair-mode">
          <div className="seg" role="radiogroup" aria-label="Connection">
            <button role="radio" aria-checked={!remote} className={!remote ? 'on' : ''} onClick={() => remote && cmd({ t: 'settings', remote: false })}>
              Same Wi-Fi
            </button>
            <button role="radio" aria-checked={remote} className={remote ? 'on' : ''} onClick={() => !remote && cmd({ t: 'settings', remote: true })}>
              Anywhere
            </button>
          </div>
          <p className="hint">{remote ? 'Works on any network, through a free encrypted relay.' : 'Phone and computer on the same network.'}</p>
        </li>
      </ol>
    </div>
  );
}

function AssistantSettings({ st, cmd }: { st: DeskState; cmd: (m: object) => void }) {
  const ai = st.ai;
  const s = ai.settings;
  const [editingGemini, setEditingGemini] = useState(!ai.geminiHint);
  const [editingEleven, setEditingEleven] = useState(!ai.elevenHint);
  const [geminiKey, setGeminiKey] = useState('');
  const [eleven, setEleven] = useState('');

  useEffect(() => {
    if (ai.geminiHint) setEditingGemini(false);
  }, [ai.geminiHint]);
  useEffect(() => {
    if (ai.elevenHint) setEditingEleven(false);
  }, [ai.elevenHint]);

  const set = (k: keyof AiSettings, v: string) => cmd({ t: 'ai-settings', [k]: v });

  // Merge ElevenLabs user voices with built-in preset voices (deduplicated by voice ID)
  const voiceOptions = (() => {
    const map = new Map<string, string>();
    for (const v of s.elevenVoices ?? []) map.set(v.id, v.name);
    for (const v of ai.presetVoices ?? []) if (!map.has(v.id)) map.set(v.id, v.name);
    if (s.elevenVoice && !map.has(s.elevenVoice)) map.set(s.elevenVoice, `Custom (${s.elevenVoice.slice(0, 8)}…)`);
    return [...map.entries()].map(([id, name]) => ({ id, name }));
  })();

  return (
    <>
      <Section
        label="Assistant · Gemini API key"
        aside={
          <span className={`status ${ai.geminiHint ? (ai.test?.ok === false ? 'bad' : 'ok') : ''}`}>
            {ai.geminiHint ? (ai.test?.ok === false ? 'Problem' : 'Active') : 'Not set'}
          </span>
        }
      >
        {editingGemini ? (
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (geminiKey.trim()) cmd({ t: 'ai-key', gemini: geminiKey.trim() });
              setGeminiKey('');
            }}
          >
            <input
              type="password"
              placeholder="AIza… or AQ.… Gemini API key"
              value={geminiKey}
              onChange={(e) => setGeminiKey(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              autoFocus
            />
            <button className="btn primary" disabled={!geminiKey.trim()}>
              Save
            </button>
            {ai.geminiHint && (
              <button type="button" className="btn" onClick={() => setEditingGemini(false)}>
                Cancel
              </button>
            )}
          </form>
        ) : (
          <div className="row">
            <span className="mono key">{ai.geminiHint}</span>
            {ai.geminiFromEnv && <span className="hint">from environment</span>}
            <span className="grow" />
            <button className="btn" onClick={() => cmd({ t: 'ai-test' })}>
              Test
            </button>
            <button className="btn" onClick={() => setEditingGemini(true)}>
              Replace
            </button>
            {!ai.geminiFromEnv && (
              <button className="btn quiet" onClick={() => confirm('Remove the Gemini API key from this computer?') && cmd({ t: 'ai-key', gemini: '' })}>
                Remove
              </button>
            )}
          </div>
        )}
        <p className="hint">
          {ai.test ? <span className={ai.test.ok ? 'ok-text' : 'bad-text'}>{ai.test.msg} </span> : null}
          Supports Google AI Studio (`AIza…`) and Vertex AI Express (`AQ.…`) keys. {ai.encrypted ? 'Encrypted with Windows on this computer.' : 'Stored locally on this computer.'} Never sent to phones.
        </p>
      </Section>

      <Section
        label="Assistant · ElevenLabs realtime voice"
        aside={<span className={`status ${ai.elevenHint ? 'ok' : ''}`}>{ai.elevenHint ? 'Active' : 'Add key for natural voice'}</span>}
      >
        {editingEleven ? (
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (eleven.trim()) cmd({ t: 'ai-key', elevenlabs: eleven.trim() });
              setEleven('');
            }}
          >
            <input
              type="password"
              placeholder="sk_… ElevenLabs API key"
              value={eleven}
              onChange={(e) => setEleven(e.target.value)}
              autoComplete="off"
              spellCheck={false}
            />
            <button className="btn primary" disabled={!eleven.trim()}>
              Save
            </button>
            {ai.elevenHint && (
              <button type="button" className="btn" onClick={() => setEditingEleven(false)}>
                Cancel
              </button>
            )}
          </form>
        ) : (
          <div className="row">
            <span className="mono key">{ai.elevenHint}</span>
            {ai.elevenFromEnv && <span className="hint">from ELEVENLABS_API_KEY</span>}
            <span className="grow" />
            <button className="btn" onClick={() => cmd({ t: 'ai-test' })}>
              Refresh voices
            </button>
            <button className="btn" onClick={() => setEditingEleven(true)}>
              Replace
            </button>
            {!ai.elevenFromEnv && (
              <button type="button" className="btn quiet" onClick={() => confirm('Remove the ElevenLabs key?') && cmd({ t: 'ai-key', elevenlabs: '' })}>
                Remove
              </button>
            )}
          </div>
        )}
      </Section>

      {ai.configured && (
        <Section label="Assistant · Realtime models & voice">
          <div className="fields">
            <label>
              <span className="label">Gemini brain</span>
              <select value={s.geminiModel || 'gemini-3.5-flash-lite'} onChange={(e) => set('geminiModel', e.target.value)}>
                {(ai.geminiModels ?? ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.8-flash']).map((m) => (
                  <option key={m} value={m}>
                    {m === 'gemini-3.5-flash-lite'
                      ? 'gemini-3.5-flash-lite (Lowest tokens)'
                      : m === 'gemini-3.1-flash-lite'
                        ? 'gemini-3.1-flash-lite (Ultra light)'
                        : m}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span className="label">{ai.elevenHint ? 'ElevenLabs voice' : 'Gemini voice'}</span>
              {ai.elevenHint ? (
                <select value={s.elevenVoice || '21m00Tcm4TlvDq8ikWAM'} onChange={(e) => set('elevenVoice', e.target.value)}>
                  {voiceOptions.map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}
                    </option>
                  ))}
                </select>
              ) : (
                <select value={s.geminiVoice || 'Aoede'} onChange={(e) => set('geminiVoice', e.target.value)}>
                  {(ai.geminiVoices ?? [{ id: 'Aoede', name: 'Aoede (Warm, natural)' }]).map((v) => (
                    <option key={v.id} value={v.id}>
                      {v.name}
                    </option>
                  ))}
                </select>
              )}
            </label>
            {ai.elevenHint && (
              <label>
                <span className="label">Voice latency</span>
                <select value={s.elevenModel || 'eleven_flash_v2_5'} onChange={(e) => set('elevenModel', e.target.value)}>
                  <option value="eleven_flash_v2_5">Flash v2.5 (75ms realtime)</option>
                  <option value="eleven_turbo_v2_5">Turbo v2.5 (Rich expressive)</option>
                </select>
              </label>
            )}
          </div>
        </Section>
      )}
    </>
  );
}

function PhonesPage({ st, cmd }: { st: DeskState; cmd: (m: object) => void }) {
  return (
    <div className="page">
      <Header label="Phones" title="Paired phones.">
        Each phone has its own key. Removing one stops it immediately.
      </Header>
      <Section label={`${st.devices.length} paired`}>
        {st.devices.length === 0 ? (
          <p className="empty">No phones yet. Pair one from the Connect page.</p>
        ) : (
          <ul className="table">
            {st.devices.map((d) => {
              const live = st.sessions.find((s) => s.deviceId === d.id);
              return (
                <li key={d.id}>
                  <span className={`dot ${live ? 'on' : ''}`} />
                  <span className="cell-main">{d.name}</span>
                  <span className="cell">{live ? `Connected · ${live.ip}${live.streaming ? ' · viewing screen' : ''}` : `Last seen ${ago(d.lastSeen)}`}</span>
                  <span className="cell hint">Paired {ago(d.created)}</span>
                  <span className="actions">
                    {live && (
                      <button className="btn" onClick={() => cmd({ t: 'kick', id: live.id })}>
                        Disconnect
                      </button>
                    )}
                    <button className="btn quiet" onClick={() => confirm(`Remove ${d.name}? Its key stops working immediately.`) && cmd({ t: 'revoke', id: d.id })}>
                      Remove
                    </button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Section>
      <Section label="Other computers on this network">
        {st.peers.length === 0 ? (
          <p className="empty">Run DeCom on another computer on this Wi-Fi and your phone can control both.</p>
        ) : (
          <ul className="table">
            {st.peers.map((p) => (
              <li key={p.fp}>
                <span className="dot on" />
                <span className="cell-main">{p.name}</span>
                <span className="cell mono">{p.addrs[0]}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
    </div>
  );
}

function ActivityPage({ st, cmd }: { st: DeskState; cmd: (m: object) => void }) {
  return (
    <div className="page">
      <Header label="Activity" title="What happened.">
        Typed text is never recorded, only how many characters were sent.
      </Header>
      {st.received.length > 0 && (
        <Section
          label="Received files"
          aside={
            <button className="text-btn" onClick={() => cmd({ t: 'reveal', path: st.inbox })}>
              Open folder
            </button>
          }
        >
          <ul className="table">
            {st.received.slice(0, 8).map((f) => (
              <li key={f.path}>
                <span className="cell-main">{f.name}</span>
                <span className="cell">{bytes(f.size)}</span>
                <span className="cell hint">
                  {f.device} · {ago(f.at)}
                </span>
                <span className="actions">
                  <button className="btn" onClick={() => cmd({ t: 'reveal', path: f.path })}>
                    Show
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Section label="Assistant">
        {st.feed.length === 0 ? (
          <p className="empty">Requests from your phone, and every step taken, appear here.</p>
        ) : (
          <ul className="feed">
            {st.feed.slice(0, 16).map((f, i) => (
              <li key={`${f.at}-${i}`} className={f.kind}>
                <time className="mono">{clock(f.at)}</time>
                <span>{f.kind === 'heard' ? <>“{f.text}” <span className="hint">· {f.device}</span></> : f.text}</span>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section label="Log">
        <ul className="log">
          {st.logs.map((l, i) => (
            <li key={i} className={l.kind}>
              <time className="mono">{clock(l.at)}</time>
              <span>
                {l.device && <span className="hint">{l.device} · </span>}
                {l.msg}
              </span>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

function SettingsPage({ st, cmd }: { st: DeskState; cmd: (m: object) => void }) {
  const [name, setName] = useState(st.settings.pcName);
  return (
    <div className="page">
      <Header label="Settings" title="Settings." />
      <AssistantSettings st={st} cmd={cmd} />
      <Section label="This computer">
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            cmd({ t: 'settings', pcName: name });
          }}
        >
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} aria-label="Computer name" />
          <button className="btn" disabled={!name.trim() || name === st.settings.pcName}>
            Rename
          </button>
        </form>
        <p className="hint mono">ID {st.pc.fp}</p>
      </Section>
      <Section label="Security">
        <label className="setting">
          <span>
            Ask before a phone that scanned the code connects
            <small>When off, scanning is enough. The code is single use and only shown on this screen.</small>
          </span>
          <Switch checked={st.settings.approveQr} onChange={(v) => cmd({ t: 'settings', approveQr: v })} />
        </label>
        <label className="setting">
          <span>
            Allow pairing over the network
            <small>A phone already using DeCom can add this computer without scanning. You confirm a code here each time.</small>
          </span>
          <Switch checked={st.settings.allowCodePairing} onChange={(v) => cmd({ t: 'settings', allowCodePairing: v })} />
        </label>
      </Section>
    </div>
  );
}

/* ---------------------------------------------------------------- shell */

const NAV: { id: Page; label: string }[] = [
  { id: 'pair', label: 'Connect' },
  { id: 'phones', label: 'Phones' },
  { id: 'activity', label: 'Activity' },
  { id: 'settings', label: 'Settings' },
];

function Desk() {
  const [st, setSt] = useState<DeskState | null>(null);
  const [online, setOnline] = useState(false);
  const [page, setPage] = useState<Page>('pair');
  const [, tick] = useState(0);
  const ws = useRef<WebSocket | null>(null);
  const seenPending = useRef(new Set<string>());

  useEffect(() => {
    if (!inApp) return;
    let stop = false;
    const connect = () => {
      const s = new WebSocket(`ws://${location.host}/desk-ws?token=${encodeURIComponent(token)}`);
      ws.current = s;
      s.onopen = () => setOnline(true);
      s.onmessage = (e) => {
        const m = JSON.parse(e.data) as DeskState & { t: string };
        if (m.t !== 'state') return;
        setSt(m);
        for (const p of m.pending) {
          if (!seenPending.current.has(p.id)) {
            seenPending.current.add(p.id);
            chime();
          }
        }
      };
      s.onclose = () => {
        setOnline(false);
        if (!stop) setTimeout(connect, 1000);
      };
    };
    connect();
    const t = setInterval(() => tick((x) => x + 1), 1000);
    return () => {
      stop = true;
      clearInterval(t);
      ws.current?.close();
    };
  }, []);

  const cmd = (m: object) => ws.current?.send(JSON.stringify(m));

  if (!inApp) {
    return (
      <div className="boot">
        <img src="/logo.png" alt="DeCom" className="boot-logo" />
        <p className="hint">This page only works inside the DeCom app. Open DeCom from the Start menu.</p>
      </div>
    );
  }
  if (!st) {
    return (
      <div className="boot">
        <img src="/logo.png" alt="DeCom" className="boot-logo" />
        <p className="label">{online ? 'Loading' : 'Starting'}</p>
      </div>
    );
  }

  const pending = st.pending[0];
  const props = { st, cmd };

  return (
    <div className={`shell ${st.paused ? 'is-paused' : ''}`}>
      <div className="titlebar" />
      <aside className="sidebar">
        <div className="brand">
          <img src="/logo.png" alt="DeCom" className="logo" />
        </div>
        <nav>
          {NAV.map((n) => (
            <button key={n.id} className={page === n.id ? 'active' : ''} onClick={() => setPage(n.id)}>
              {n.label}
              {n.id === 'phones' && st.sessions.length > 0 && <span className="count mono">{st.sessions.length}</span>}
              {n.id === 'settings' && !st.ai.configured && <span className="mark" title="Assistant needs a key" />}
            </button>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div className="machine">
            <span className={`dot ${st.paused ? '' : 'on'}`} />
            <span className="grow">
              {st.pc.name}
              <small>{st.paused ? 'Paused' : st.pc.input === 'dry-run' ? 'Dry run' : 'Ready'}</small>
            </span>
          </div>
          <button className={`btn block ${st.paused ? 'primary' : ''}`} onClick={() => cmd({ t: 'pause', on: !st.paused })}>
            {st.paused ? 'Resume control' : 'Pause control'}
          </button>
        </div>
      </aside>

      <main className="main">
        {st.paused && <div className="notice">Remote control is paused. Phones stay paired but can't see or control this computer.</div>}
        {page === 'pair' && <PairPage {...props} />}
        {page === 'phones' && <PhonesPage {...props} />}
        {page === 'activity' && <ActivityPage {...props} />}
        {page === 'settings' && <SettingsPage {...props} />}
      </main>

      {pending && (
        <div className="modal-back">
          <div className="modal" role="alertdialog" aria-label="Pairing request">
            <p className="label">Pairing request</p>
            <h2>
              Allow <em>{pending.name}</em>?
            </h2>
            <p className="hint">
              {pending.viaQr ? 'It scanned your code' : 'It asked over the network without scanning'} from {pending.ip}. Allow it only if the phone shows
              the same number.
            </p>
            <div className="sas mono">
              {pending.sas.slice(0, 3)} {pending.sas.slice(3)}
            </div>
            <div className="modal-actions">
              <button className="btn" onClick={() => cmd({ t: 'deny', id: pending.id })}>
                Deny
              </button>
              <button className="btn primary" onClick={() => cmd({ t: 'approve', id: pending.id })}>
                Allow
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function chime() {
  try {
    const ctx = new AudioContext();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    o.frequency.value = 660;
    g.gain.setValueAtTime(0.06, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.4);
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.4);
  } catch {
    /* no audio */
  }
}

createRoot(document.getElementById('root')!).render(<Desk />);
