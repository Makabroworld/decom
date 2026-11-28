// Runs in a hidden Electron window: captures a screen and streams it to each
// phone over WebRTC. Signaling goes through the agent's encrypted channel, so
// the DTLS fingerprints are authenticated end to end.
const token = new URLSearchParams(location.search).get('token') ?? '';

interface Peer {
  pc: RTCPeerConnection;
  stream: MediaStream | null;
}
const peers = new Map<string, Peer>();
let ws: WebSocket;

function send(m: object) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}

function stop(sid: string) {
  const p = peers.get(sid);
  if (!p) return;
  peers.delete(sid);
  p.stream?.getTracks().forEach((t) => t.stop());
  p.pc.close();
}

async function start(sid: string, sourceId: string, maxW: number, fps: number) {
  stop(sid);
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.cloudflare.com:3478' }] });
  const peer: Peer = { pc, stream: null };
  peers.set(sid, peer);
  try {
    const constraints = {
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: sourceId,
          maxWidth: maxW,
          maxHeight: maxW,
          maxFrameRate: fps,
        },
      },
    } as unknown as MediaStreamConstraints;
    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    if (peers.get(sid) !== peer) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    peer.stream = stream;
    for (const track of stream.getVideoTracks()) {
      track.contentHint = 'detail'; // keep text sharp
      pc.addTrack(track, stream);
    }
    pc.onicecandidate = (e) => e.candidate && send({ t: 'ice', sid, cand: e.candidate.toJSON() });
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') stop(sid);
    };
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    send({ t: 'offer', sid, sdp: offer.sdp });
    for (const sender of pc.getSenders()) {
      const params = sender.getParameters();
      params.encodings = params.encodings?.length ? params.encodings : [{}];
      params.encodings[0].maxBitrate = 8_000_000;
      params.degradationPreference = 'maintain-resolution';
      await sender.setParameters(params).catch(() => {});
    }
  } catch (e) {
    send({ t: 'error', sid, msg: (e as Error).message });
    stop(sid);
  }
}

function connect() {
  ws = new WebSocket(`ws://${location.host}/streamer-ws?token=${encodeURIComponent(token)}`);
  ws.onmessage = async (ev) => {
    const m = JSON.parse(ev.data);
    if (m.t === 'start') void start(m.sid, m.sourceId, m.maxW, m.fps);
    else if (m.t === 'stop') stop(m.sid);
    else if (m.t === 'answer') await peers.get(m.sid)?.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }).catch(() => {});
    else if (m.t === 'ice' && m.cand) await peers.get(m.sid)?.pc.addIceCandidate(m.cand).catch(() => {});
  };
  ws.onclose = () => {
    for (const sid of [...peers.keys()]) stop(sid);
    setTimeout(connect, 1000);
  };
}
connect();
document.title = 'DeCom streamer';
