import { useEffect, useRef, useState } from 'react';
import type { PcConnection } from './conn';
import { haptic, I, useConnState } from './ui';

type Phase = 'idle' | 'listening' | 'transcribing' | 'thinking' | 'acting' | 'speaking';
type Item =
  | { id: number; kind: 'you'; text: string }
  | { id: number; kind: 'step'; text: string }
  | { id: number; kind: 'ai'; text: string }
  | { id: number; kind: 'err'; text: string };

const SUGGESTIONS = [
  'Open Spotify and play some music',
  'Open YouTube and search for lo-fi beats',
  'What is on my screen right now?',
  'Open Notepad and jot down a quick todo list',
];

let nextId = 1;

function pickMime() {
  const opts = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  for (const m of opts) if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported?.(m)) return m;
  return '';
}

interface MicCapture {
  stream: MediaStream;
  ctx: AudioContext;
  an: AnalyserNode;
  mime: string;
}

/**
 * DeCom's realtime back-and-forth voice assistant on the phone:
 *  - Releases mic hardware during AI speech so Android plays out of the loud media speakers
 *    (instead of the quiet call earpiece) and never hears its own echo.
 *  - Plays streamed Gemini WAV / ElevenLabs MP3 audio via WebAudio AudioContext so Android
 *    WebView and mobile browsers play every reply reliably without autoplay blocks.
 *  - Automatically re-opens listening right after speaking so you talk back and forth hands-free!
 */
export function AssistTab({ conn }: { conn: PcConnection }) {
  useConnState(conn);
  const enabled = !!conn.welcome?.features.assistant;
  const [phase, setPhase] = useState<Phase>('idle');
  const [handsFree, setHandsFree] = useState(true);
  const [inCall, setInCall] = useState(false);
  const [items, setItems] = useState<Item[]>([]);
  const [text, setText] = useState('');
  const [level, setLevel] = useState(0);
  const [speakingNow, setSpeakingNow] = useState(false);
  const [blocked, setBlocked] = useState<string | null>(null);
  const [switchingHttps, setSwitchingHttps] = useState(false);

  const micCapture = useRef<MicCapture | null>(null);
  const turnRec = useRef<{ mr: MediaRecorder; cancel: () => void; raf: number } | null>(null);
  const playCtx = useRef<AudioContext | null>(null);
  const activeSource = useRef<AudioBufferSourceNode | null>(null);
  const fallbackAudio = useRef<HTMLAudioElement | null>(null);
  const speechQueue = useRef<{ bytes?: Uint8Array; mime: string; text: string; isFinal: boolean }[]>([]);
  const playingSpeech = useRef(false);
  const agentDone = useRef(true);
  const inCallRef = useRef(false);
  const handsFreeRef = useRef(true);
  const log = useRef<HTMLDivElement>(null);

  const canMic = typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof MediaRecorder !== 'undefined';

  useEffect(() => {
    handsFreeRef.current = handsFree;
  }, [handsFree]);

  const push = (kind: Item['kind'], t: string) => setItems((l) => [...l.slice(-50), { id: nextId++, kind, text: t } as Item]);

  function ensurePlayCtx(): AudioContext | null {
    try {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AC) return null;
      const ctx = playCtx.current ?? (playCtx.current = new AC());
      if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
      return ctx;
    } catch {
      return null;
    }
  }

  /** Unlock both WebAudio and HTMLAudioElement inside user tap gesture. */
  function unlockAudio() {
    const ctx = ensurePlayCtx();
    if (ctx) {
      try {
        const b = ctx.createBuffer(1, 1, 22050);
        const s = ctx.createBufferSource();
        s.buffer = b;
        s.connect(ctx.destination);
        s.start(0);
      } catch {
        /* ignore */
      }
    }
    const el = fallbackAudio.current ?? (fallbackAudio.current = new Audio());
    el.muted = true;
    el.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
    el.play()
      .catch(() => {})
      .finally(() => (el.muted = false));
  }

  function releaseMicCapture() {
    const r = turnRec.current;
    if (r) {
      turnRec.current = null;
      cancelAnimationFrame(r.raf);
      r.cancel();
      if (r.mr.state !== 'inactive') {
        try {
          r.mr.stop();
        } catch {
          /* ignore */
        }
      }
    }
    setLevel(0);
    setSpeakingNow(false);
    const m = micCapture.current;
    micCapture.current = null;
    if (m) {
      m.stream.getTracks().forEach((t) => t.stop());
      void m.ctx.close().catch(() => {});
    }
  }

  function stopAllAudio() {
    speechQueue.current = [];
    playingSpeech.current = false;
    if (activeSource.current) {
      try {
        activeSource.current.onended = null;
        activeSource.current.stop();
      } catch {
        /* ignore */
      }
      activeSource.current = null;
    }
    if (fallbackAudio.current) {
      fallbackAudio.current.onended = null;
      fallbackAudio.current.onerror = null;
      fallbackAudio.current.pause();
    }
    if (typeof speechSynthesis !== 'undefined') {
      try {
        speechSynthesis.cancel();
      } catch {
        /* ignore */
      }
    }
  }

  // Resume listening automatically once the assistant finishes speaking in hands-free call mode
  function maybeResumeListening() {
    if (playingSpeech.current || !agentDone.current) return;
    if (inCallRef.current && handsFreeRef.current && canMic) {
      setTimeout(() => {
        if (inCallRef.current && handsFreeRef.current && !playingSpeech.current && agentDone.current) {
          void beginUtterance();
        }
      }, 180);
    } else {
      setPhase('idle');
    }
  }

  async function playBytesViaWebAudio(bytes: Uint8Array, mime: string, onDone: () => void) {
    // Make sure mic tracks are stopped so Android uses loud STREAM_MUSIC speakers instead of call earpiece!
    releaseMicCapture();
    const ctx = ensurePlayCtx();
    if (ctx) {
      try {
        if (ctx.state === 'suspended') await ctx.resume();
        const copy = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(copy).set(bytes);
        const audioBuf = await ctx.decodeAudioData(copy);
        const src = ctx.createBufferSource();
        src.buffer = audioBuf;
        const gain = ctx.createGain();
        gain.gain.value = 1.25;
        src.connect(gain).connect(ctx.destination);
        activeSource.current = src;
        src.onended = () => {
          if (activeSource.current === src) activeSource.current = null;
          onDone();
        };
        src.start(0);
        return;
      } catch {
        /* fall back to HTMLAudioElement below */
      }
    }
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
    const el = fallbackAudio.current ?? (fallbackAudio.current = new Audio());
    el.pause();
    el.src = url;
    el.onended = () => {
      URL.revokeObjectURL(url);
      onDone();
    };
    el.onerror = () => {
      URL.revokeObjectURL(url);
      onDone();
    };
    el.play().catch(() => {
      URL.revokeObjectURL(url);
      onDone();
    });
  }

  function drainSpeechQueue() {
    if (playingSpeech.current) return;
    const next = speechQueue.current.shift();
    if (!next) {
      maybeResumeListening();
      return;
    }
    playingSpeech.current = true;
    setPhase('speaking');

    const finishClip = () => {
      playingSpeech.current = false;
      if (speechQueue.current.length > 0) {
        drainSpeechQueue();
      } else if (next.isFinal || agentDone.current) {
        maybeResumeListening();
      } else {
        setPhase('acting');
      }
    };

    if (next.bytes && next.bytes.length > 0) {
      void playBytesViaWebAudio(next.bytes, next.mime, finishClip);
      return;
    }

    if (typeof speechSynthesis !== 'undefined' && next.text) {
      try {
        const u = new SpeechSynthesisUtterance(next.text);
        u.rate = 1.04;
        u.onend = finishClip;
        u.onerror = finishClip;
        speechSynthesis.speak(u);
        return;
      } catch {
        /* ignore */
      }
    }
    finishClip();
  }

  function enqueueSpeech(item: { bytes?: Uint8Array; mime: string; text: string; isFinal: boolean }) {
    speechQueue.current.push(item);
    drainSpeechQueue();
  }

  useEffect(
    () =>
      conn.on((h, body) => {
        if (h.t === 'https-ready' && typeof h.url === 'string') {
          window.location.href = h.url;
          return;
        }
        if (h.t === 'https-error') {
          setSwitchingHttps(false);
          setBlocked(String(h.msg || 'Could not enable HTTPS'));
          return;
        }
        if (h.t !== 'agent') return;
        switch (h.op) {
          case 'state': {
            const s = h.state as Phase;
            if (s === 'idle') {
              agentDone.current = true;
              if (!playingSpeech.current) maybeResumeListening();
            } else {
              agentDone.current = false;
              if (!playingSpeech.current) setPhase((p) => (p === 'listening' ? p : s));
            }
            break;
          }
          case 'heard':
            push('you', String(h.text));
            break;
          case 'step':
            push('step', String(h.text));
            break;
          case 'say':
            enqueueSpeech({
              bytes: body.length ? body : undefined,
              mime: String(h.mime || 'audio/wav'),
              text: String(h.text || ''),
              isFinal: false,
            });
            break;
          case 'silent':
            agentDone.current = true;
            maybeResumeListening();
            break;
          case 'error':
            agentDone.current = true;
            push('err', String(h.msg));
            haptic([20, 40, 20]);
            maybeResumeListening();
            break;
          case 'reply':
            push('ai', String(h.text));
            enqueueSpeech({
              bytes: body.length ? body : undefined,
              mime: String(h.mime || 'audio/wav'),
              text: String(h.text || ''),
              isFinal: true,
            });
            break;
        }
      }),
    [conn],
  );

  useEffect(() => {
    log.current?.scrollTo({ top: log.current.scrollHeight, behavior: 'smooth' });
  }, [items]);

  useEffect(
    () => () => {
      endCall();
      void playCtx.current?.close().catch(() => {});
      playCtx.current = null;
    },
    [],
  );

  async function openMicCapture(): Promise<MicCapture | null> {
    if (micCapture.current) return micCapture.current;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (e) {
      const name = (e as DOMException)?.name || '';
      if (name === 'NotFoundError') {
        setBlocked('No microphone was found on this device.');
      } else {
        setBlocked('Microphone permission was denied. Allow Microphone for DeCom in Android Settings → Apps → DeCom → Permissions.');
      }
      inCallRef.current = false;
      setInCall(false);
      return null;
    }
    const ctx = new AudioContext();
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    ctx.createMediaStreamSource(stream).connect(an);
    const m: MicCapture = { stream, ctx, an, mime: pickMime() };
    micCapture.current = m;
    return m;
  }

  function finishCurrentUtterance() {
    const r = turnRec.current;
    if (!r) return;
    turnRec.current = null;
    cancelAnimationFrame(r.raf);
    setLevel(0);
    setSpeakingNow(false);
    if (r.mr.state !== 'inactive') {
      try {
        r.mr.stop();
      } catch {
        /* ignore */
      }
    }
  }

  function endCall() {
    inCallRef.current = false;
    setInCall(false);
    releaseMicCapture();
    stopAllAudio();
    setPhase('idle');
  }

  async function beginUtterance() {
    const s = await openMicCapture();
    if (!s) {
      setPhase('idle');
      return;
    }

    const mr = new MediaRecorder(s.stream, s.mime ? { mimeType: s.mime } : undefined);
    const chunks: Blob[] = [];
    let cancelled = false;
    mr.ondataavailable = (e) => e.data.size && chunks.push(e.data);

    const buf = new Uint8Array(s.an.fftSize);
    let noiseFloor = 0.015;
    let speechFrames = 0;
    let spoke = false;
    let quietSince = 0;
    const started = performance.now();

    const tick = () => {
      if (!micCapture.current) return;
      s.an.getByteTimeDomainData(buf);
      let sum = 0;
      for (const v of buf) sum += (v - 128) ** 2;
      const rms = Math.sqrt(sum / buf.length) / 128;
      setLevel(Math.min(1, rms * 4.5));

      const now = performance.now();
      const threshold = Math.max(0.036, noiseFloor * 2.5);

      if (rms > threshold) {
        speechFrames++;
        quietSince = 0;
        if (speechFrames >= 4 && !spoke) {
          spoke = true;
          setSpeakingNow(true);
          haptic(8);
        }
      } else {
        if (!spoke) {
          noiseFloor = noiseFloor * 0.96 + rms * 0.04;
          speechFrames = Math.max(0, speechFrames - 1);
        } else {
          quietSince ||= now;
          // Auto-send after ~900ms of silence once user finishes speaking
          if (now - quietSince > 900) {
            finishCurrentUtterance();
            return;
          }
        }
      }

      if (!spoke && handsFreeRef.current && inCallRef.current && now - started > 25000) {
        cancelled = true;
        finishCurrentUtterance();
        void beginUtterance();
        return;
      }
      if (spoke && now - started > 40000) {
        finishCurrentUtterance();
        return;
      }

      if (turnRec.current) turnRec.current.raf = requestAnimationFrame(tick);
    };

    mr.onstop = async () => {
      setLevel(0);
      setSpeakingNow(false);
      if (cancelled) return;
      const mimeType = mr.mimeType || s.mime || 'audio/webm';
      const blob = new Blob(chunks, { type: mimeType });

      // Release mic hardware BEFORE AI thinks & speaks so phone plays through loud stereo speakers!
      const m = micCapture.current;
      micCapture.current = null;
      if (m) {
        m.stream.getTracks().forEach((t) => t.stop());
        void m.ctx.close().catch(() => {});
      }

      if (!spoke || blob.size < 1000) {
        if (inCallRef.current && handsFreeRef.current) void beginUtterance();
        else setPhase('idle');
        return;
      }

      if (!handsFreeRef.current) {
        inCallRef.current = false;
        setInCall(false);
      }
      agentDone.current = false;
      setPhase('thinking');
      conn.send({ t: 'voice', mime: blob.type }, new Uint8Array(await blob.arrayBuffer()));
    };

    const holder = {
      mr,
      cancel: () => {
        cancelled = true;
      },
      raf: 0,
    };
    turnRec.current = holder;
    mr.start(200);
    holder.raf = requestAnimationFrame(tick);
    setPhase('listening');
  }

  async function startVoiceSession() {
    setBlocked(null);
    unlockAudio();
    stopAllAudio();
    inCallRef.current = true;
    setInCall(true);
    haptic(18);
    await beginUtterance();
  }

  function orbTap() {
    if (!enabled) return;
    unlockAudio();
    if (!canMic) {
      setBlocked('Voice needs the DeCom app or HTTPS (browsers block microphone access on plain local HTTP).');
      return;
    }

    if (phase === 'listening') {
      if (speakingNow) {
        finishCurrentUtterance();
        haptic(10);
      } else {
        endCall();
        haptic(10);
      }
      return;
    }

    // Barge-in! Interrupt speech or PC actions immediately and listen to the user!
    if (phase !== 'idle') {
      stopAllAudio();
      conn.send({ t: 'ask-stop' });
      agentDone.current = true;
      haptic(15);
      void startVoiceSession();
      return;
    }

    void startVoiceSession();
  }

  function ask(t: string) {
    const q = t.trim();
    if (!q || !enabled) return;
    unlockAudio();
    releaseMicCapture();
    stopAllAudio();
    if (handsFreeRef.current && canMic) {
      inCallRef.current = true;
      setInCall(true);
    }
    agentDone.current = false;
    conn.send({ t: 'ask', text: q });
    setPhase('thinking');
    setText('');
  }

  const busy = phase !== 'idle' && phase !== 'listening';
  const statusLabel = !enabled
    ? 'Assistant is off'
    : phase === 'listening'
      ? speakingNow
        ? 'Hearing you… tap to send now'
        : inCall && handsFree
          ? 'Live · talk anytime (tap to end)'
          : 'Listening… tap when done'
      : phase === 'speaking'
        ? inCall && handsFree
          ? 'Speaking · tap to interrupt'
          : 'Speaking · tap to stop'
        : phase === 'acting'
          ? 'Operating your PC · tap to interrupt'
          : phase === 'thinking' || phase === 'transcribing'
            ? 'Thinking · tap to cancel'
            : handsFree
              ? 'Tap to start live voice'
              : 'Tap to talk';

  return (
    <div className="assist">
      <div className="assist-top-row">
        <button
          type="button"
          className={`mode-pill ${handsFree ? 'on' : ''}`}
          onClick={() => {
            unlockAudio();
            const next = !handsFree;
            setHandsFree(next);
            if (!next && inCall && phase === 'listening' && !speakingNow) endCall();
          }}
        >
          <span className={`live-dot ${inCall && handsFree ? 'pulse' : ''}`} />
          {handsFree ? 'Live back-and-forth' : 'Push to talk'}
        </button>
        {inCall && (
          <button type="button" className="mode-pill end" onClick={endCall}>
            End voice
          </button>
        )}
      </div>

      <div className="assist-log" ref={log}>
        {items.length === 0 ? (
          <div className="assist-hello">
            <p className="eyebrow">{conn.name}</p>
            <h2 className="display">
              Talk to your <em>computer.</em>
            </h2>
            {enabled ? (
              <div className="suggest">
                {SUGGESTIONS.map((s) => (
                  <button key={s} className="suggest-chip" onClick={() => ask(s)}>
                    {s}
                  </button>
                ))}
              </div>
            ) : (
              <div className="glass notice">
                <I.sparkle width={18} />
                <p>
                  Add your <b>Gemini</b> API key in the DeCom window on <b>{conn.name}</b> (Settings → Assistant) to turn on realtime voice
                  control. Keys never leave your computer.
                </p>
              </div>
            )}
          </div>
        ) : (
          items.map((it) =>
            it.kind === 'step' ? (
              <div key={it.id} className="step-line">
                <span className="step-dot" /> {it.text}
              </div>
            ) : (
              <div key={it.id} className={`bubble ${it.kind}`}>
                {it.text}
              </div>
            ),
          )
        )}
      </div>

      <div className="orb-zone">
        {enabled && !canMic && (
          <div className="mic-unlock-card glass">
            <p>
              <b>Unlock microphone on your phone:</b> mobile browsers block mic access over plain <code>http://</code> Wi-Fi links.
            </p>
            <div className="mic-unlock-actions">
              <button
                type="button"
                className="btn primary sm"
                disabled={switchingHttps}
                onClick={() => {
                  unlockAudio();
                  setSwitchingHttps(true);
                  setBlocked(null);
                  conn.send({ t: 'enable-https' });
                }}
              >
                {switchingHttps ? 'Opening HTTPS…' : 'Switch to HTTPS (Browser Mic)'}
              </button>
              <a className="btn sm" href="/decom.apk" download>
                Get Android App
              </a>
            </div>
          </div>
        )}
        <button
          className={`orb ${phase} ${speakingNow ? 'hearing' : ''} ${enabled ? '' : 'off'}`}
          style={{ ['--lvl' as string]: level.toFixed(3) }}
          onClick={orbTap}
          aria-label={statusLabel}
        >
          <span className="orb-glow" />
          <span className="orb-core" />
          <span className="orb-ring" />
          <span className="orb-icon">{phase === 'listening' ? (speakingNow ? <I.send /> : <I.mic />) : busy ? <I.stop /> : <I.mic />}</span>
        </button>
        <p className={`orb-label ${busy ? 'shimmer' : ''}`}>{statusLabel}</p>
        {blocked && <p className="hint center">{blocked}</p>}
      </div>

      <form
        className="ask-bar"
        onSubmit={(e) => {
          e.preventDefault();
          ask(text);
        }}
      >
        <input
          className="input"
          placeholder={enabled ? 'Or type a request…' : 'Assistant is off'}
          value={text}
          disabled={!enabled}
          onChange={(e) => setText(e.target.value)}
          enterKeyHint="send"
        />
        <button className="btn primary icon" disabled={!enabled || !text.trim()} aria-label="Send">
          <I.send />
        </button>
        {items.length > 0 && (
          <button
            type="button"
            className="btn ghost icon"
            aria-label="New conversation"
            onClick={() => {
              conn.send({ t: 'ask-reset' });
              setItems([]);
            }}
          >
            <I.refresh />
          </button>
        )}
      </form>
    </div>
  );
}
