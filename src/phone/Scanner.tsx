import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import type { PairTarget } from './conn';
import { parsePairLink } from './native';
import { haptic, I } from './ui';

type Detector = { detect(src: CanvasImageSource): Promise<{ rawValue: string }[]> };

/** Full-screen camera QR scanner for the DeCom pairing code. */
export function Scanner({ onFound, onClose }: { onFound: (t: PairTarget) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [err, setErr] = useState('');
  const [wrong, setWrong] = useState(false);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let raf = 0;
    let done = false;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const BD = (window as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => Detector }).BarcodeDetector;
    const detector = BD ? new BD({ formats: ['qr_code'] }) : null;
    let busy = false;

    const handle = (text: string) => {
      const t = parsePairLink(text);
      if (!t) {
        setWrong(true);
        return;
      }
      done = true;
      haptic([10, 30, 10]);
      onFound(t);
    };

    const tick = async () => {
      if (done) return;
      const v = video.current;
      if (v && v.readyState >= 2 && !busy) {
        busy = true;
        try {
          if (detector) {
            const r = await detector.detect(v);
            if (r[0]) handle(r[0].rawValue);
          } else {
            const w = 640;
            const h = Math.round((v.videoHeight / v.videoWidth) * w) || 480;
            canvas.width = w;
            canvas.height = h;
            ctx.drawImage(v, 0, 0, w, h);
            const img = ctx.getImageData(0, 0, w, h);
            const r = jsQR(img.data, w, h, { inversionAttempts: 'dontInvert' });
            if (r?.data) handle(r.data);
          }
        } catch {
          /* keep scanning */
        }
        busy = false;
      }
      raf = requestAnimationFrame(() => void tick());
    };

    navigator.mediaDevices
      ?.getUserMedia({ video: { facingMode: 'environment', width: { ideal: 1280 } }, audio: false })
      .then((s) => {
        stream = s;
        if (video.current) {
          video.current.srcObject = s;
          void video.current.play();
        }
        raf = requestAnimationFrame(() => void tick());
      })
      .catch(() => setErr('Camera access was blocked. Allow the camera for DeCom in your phone settings.'));
    if (!navigator.mediaDevices) setErr('This browser cannot open the camera here. Use the DeCom app or your camera app.');

    return () => {
      done = true;
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [onFound]);

  return (
    <div className="scanner">
      <video ref={video} playsInline muted />
      <div className="scan-frame" />
      <div className="scan-top">
        <strong>Scan the QR code</strong>
        <button className="icon-btn" onClick={onClose} aria-label="Close">
          <I.x />
        </button>
      </div>
      <div className="scan-bottom">
        {err ? <p className="error-text">{err}</p> : <p>{wrong ? "That's not a DeCom code. Point at the QR in the DeCom window." : 'Point at the QR code in the DeCom window on your computer.'}</p>}
      </div>
    </div>
  );
}
