import dgram from 'node:dgram';
import { DISCOVERY_PORT, type PeerInfo } from '../shared/protocol';
import { broadcastAddresses, lanAddresses } from './net';

/**
 * Finds other DeCom computers on the local network (UDP broadcast). The
 * announcement is public info only: name, port and the PC's public identity
 * key. Pairing with a discovered PC still needs approval on that PC.
 */
export class Discovery {
  private sock: dgram.Socket | null = null;
  private timer: NodeJS.Timeout | null = null;
  readonly peers = new Map<string, PeerInfo & { lastSeen: number }>();

  constructor(
    private self: () => { fp: string; pub: string; name: string; port: number },
    private onChange: () => void = () => {},
  ) {}

  start() {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.sock = sock;
    sock.on('error', () => this.stop());
    sock.on('message', (msg, rinfo) => {
      try {
        const m = JSON.parse(msg.toString('utf8'));
        const me = this.self();
        if (m?.pd !== 1 || typeof m.fp !== 'string' || m.fp === me.fp) return;
        if (typeof m.pub !== 'string' || typeof m.name !== 'string' || !Number.isInteger(m.port)) return;
        const addrs = [rinfo.address, ...(Array.isArray(m.addrs) ? m.addrs.filter((a: unknown) => typeof a === 'string') : [])];
        const isNew = !this.peers.has(m.fp);
        this.peers.set(m.fp, {
          fp: m.fp,
          pub: m.pub,
          name: String(m.name).slice(0, 60),
          addrs: [...new Set(addrs)].slice(0, 6),
          port: m.port,
          lastSeen: Date.now(),
        });
        if (isNew) this.onChange();
      } catch {
        /* ignore junk */
      }
    });
    sock.bind(DISCOVERY_PORT, () => {
      try {
        sock.setBroadcast(true);
      } catch {
        /* ignore */
      }
      this.announce();
      this.timer = setInterval(() => this.announce(), 4000);
    });
  }

  private announce() {
    if (!this.sock) return;
    const me = this.self();
    const msg = Buffer.from(JSON.stringify({ pd: 1, ...me, addrs: lanAddresses().slice(0, 4) }));
    for (const b of broadcastAddresses()) this.sock.send(msg, DISCOVERY_PORT, b, () => {});
    let changed = false;
    for (const [fp, p] of this.peers) {
      if (Date.now() - p.lastSeen > 15000) {
        this.peers.delete(fp);
        changed = true;
      }
    }
    if (changed) this.onChange();
  }

  list(): PeerInfo[] {
    return [...this.peers.values()].map(({ lastSeen: _ls, ...p }) => p);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    try {
      this.sock?.close();
    } catch {
      /* ignore */
    }
    this.sock = null;
  }
}
