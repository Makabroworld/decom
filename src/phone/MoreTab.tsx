import { useEffect, useRef, useState } from 'react';
import { FILE_CHUNK } from '../../shared/protocol';
import { newId, type PcConnection } from './conn';
import type { Send } from './Keyboard';
import { copyText, haptic, I, toast } from './ui';

interface Upload {
  id: string;
  name: string;
  size: number;
  sent: number;
  state: 'sending' | 'done' | 'error';
  msg?: string;
}

function fmt(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

export function MoreTab({ conn, send, onForget }: { conn: PcConnection; send: Send; onForget: () => void }) {
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [clip, setClip] = useState<string | null>(null);
  const [outgoing, setOutgoing] = useState('');
  const [confirmSleep, setConfirmSleep] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(
    () =>
      conn.on((h) => {
        if (h.t === 'clip') setClip(String(h.text ?? ''));
        if (h.t === 'file' && (h.op === 'done' || h.op === 'error')) {
          setUploads((u) => u.map((x) => (x.id === h.id ? { ...x, state: (h.op === 'done' ? 'done' : 'error') as Upload['state'], msg: String(h.name ?? h.msg ?? ''), sent: x.size } : x)));
          if (h.op === 'done') haptic(15);
        }
      }),
    [conn],
  );

  const sendFiles = async (files: FileList | null) => {
    if (!files) return;
    for (const f of Array.from(files)) {
      const id = newId();
      setUploads((u) => [{ id, name: f.name, size: f.size, sent: 0, state: 'sending' as const }, ...u].slice(0, 8));
      if (!conn.send({ t: 'file', op: 'start', id, name: f.name, size: f.size })) {
        setUploads((u) => u.map((x) => (x.id === id ? { ...x, state: 'error' as const, msg: 'Not connected' } : x)));
        continue;
      }
      let off = 0;
      let failed = false;
      while (off < f.size) {
        // flow control: don't queue more than ~2 MB in the socket
        while (conn.buffered > 2 * 1024 * 1024) await new Promise((r) => setTimeout(r, 30));
        const buf = new Uint8Array(await f.slice(off, off + FILE_CHUNK).arrayBuffer());
        if (!conn.send({ t: 'file', op: 'chunk', id }, buf)) {
          failed = true;
          break;
        }
        off += buf.length;
        const sent = off;
        setUploads((u) => u.map((x) => (x.id === id ? { ...x, sent } : x)));
      }
      if (failed) setUploads((u) => u.map((x) => (x.id === id ? { ...x, state: 'error' as const, msg: 'Connection lost' } : x)));
      else conn.send({ t: 'file', op: 'end', id });
    }
    if (fileRef.current) fileRef.current.value = '';
  };

  const media = (a: string) => {
    haptic(8);
    send({ t: 'media', a });
  };
  const key = (k: string, mods: string[] = []) => {
    haptic(8);
    send({ t: 'key', k, mods });
  };

  return (
    <div className="tab-body scroll">
      <section className="panel">
        <h3>Media</h3>
        <div className="media-row">
          <button className="round" onClick={() => media('prev')} aria-label="Previous track"><I.prev /></button>
          <button className="round big" onClick={() => media('playpause')} aria-label="Play or pause"><I.playpause /></button>
          <button className="round" onClick={() => media('next')} aria-label="Next track"><I.next /></button>
        </div>
        <div className="media-row">
          <button className="round" onClick={() => media('voldown')} aria-label="Volume down"><I.volDown /></button>
          <button className="round" onClick={() => media('volmute')} aria-label="Mute"><I.mute /></button>
          <button className="round" onClick={() => media('volup')} aria-label="Volume up"><I.volUp /></button>
        </div>
      </section>

      <section className="panel">
        <h3>Presenter</h3>
        <div className="presenter">
          <button className="pres big" onClick={() => key('left')}>‹ Back</button>
          <button className="pres big primary" onClick={() => key('right')}>Next ›</button>
        </div>
        <div className="chips">
          <button className="chip-btn" onClick={() => key('f5')}>Start slideshow</button>
          <button className="chip-btn" onClick={() => key('f5', ['shift'])}>From this slide</button>
          <button className="chip-btn" onClick={() => key('b')}>Black screen</button>
          <button className="chip-btn" onClick={() => key('esc')}>End</button>
        </div>
      </section>

      <section className="panel">
        <h3>Send files to the computer</h3>
        <input ref={fileRef} type="file" multiple hidden onChange={(e) => void sendFiles(e.target.files)} />
        <button className="btn primary block" onClick={() => fileRef.current?.click()}>
          <I.upload /> Choose photos or files
        </button>
        <p className="hint">Saved to Downloads › DeCom, end-to-end encrypted on the way.</p>
        {uploads.map((u) => (
          <div className="upload" key={u.id}>
            <div className="upload-top">
              <span className="ellipsis">{u.state === 'done' && u.msg ? u.msg : u.name}</span>
              <span className={`tag ${u.state}`}>{u.state === 'sending' ? `${Math.round((u.sent / Math.max(1, u.size)) * 100)}%` : u.state === 'done' ? 'Saved' : 'Failed'}</span>
            </div>
            <div className="bar">
              <span style={{ width: `${(u.sent / Math.max(1, u.size)) * 100}%` }} />
            </div>
            <small className="muted">{u.state === 'error' ? u.msg : fmt(u.size)}</small>
          </div>
        ))}
      </section>

      <section className="panel">
        <h3>Clipboard</h3>
        <div className="row">
          <button className="btn" onClick={() => conn.send({ t: 'clip', op: 'get' })}>
            <I.clipboard /> Get computer's clipboard
          </button>
        </div>
        {clip !== null && (
          <div className="clip-box">
            <pre>{clip || '(empty or not text)'}</pre>
            {clip && (
              <button className="btn sm" onClick={() => toast(copyText(clip) ? 'Copied to this phone' : 'Select the text and copy it')}>
                Copy to phone
              </button>
            )}
          </div>
        )}
        <textarea className="compose" rows={2} placeholder="Paste text here to put it on the computer's clipboard" value={outgoing} onChange={(e) => setOutgoing(e.target.value)} />
        <button
          className="btn"
          disabled={!outgoing}
          onClick={() => {
            send({ t: 'clip', op: 'set', text: outgoing });
            setOutgoing('');
          }}
        >
          Put on computer's clipboard
        </button>
      </section>

      <section className="panel">
        <h3>Computer</h3>
        <div className="sys-grid">
          <button className="sys" onClick={() => send({ t: 'sys', a: 'lock' })}><I.lock /> Lock</button>
          <button className="sys" onClick={() => send({ t: 'sys', a: 'displayoff' })}><I.displayOff /> Screen off</button>
          {confirmSleep ? (
            <button className="sys danger" onClick={() => (send({ t: 'sys', a: 'sleep' }), setConfirmSleep(false))}><I.moon /> Tap to sleep</button>
          ) : (
            <button className="sys" onClick={() => setConfirmSleep(true)}><I.moon /> Sleep</button>
          )}
        </div>
        <p className="hint">Locking and sleeping work, but waking a sleeping computer needs its keyboard or power button.</p>
      </section>

      <section className="panel">
        <h3>This connection</h3>
        <dl className="kv">
          <dt>Computer</dt>
          <dd>{conn.welcome?.pc.name}</dd>
          <dt>System</dt>
          <dd>{conn.welcome?.pc.os}</dd>
          <dt>Identity</dt>
          <dd className="mono">{conn.welcome?.pc.fp}</dd>
          <dt>Encryption</dt>
          <dd>X25519 + ChaCha20-Poly1305, new keys each connection</dd>
          <dt>Latency</dt>
          <dd>{conn.rtt ?? '—'} ms</dd>
        </dl>
        <button className="btn danger" onClick={onForget}>
          <I.trash /> Forget this computer
        </button>
      </section>
    </div>
  );
}
