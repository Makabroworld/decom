import { describe, expect, test } from 'vitest';
import { b64u, fromB64u } from '../shared/b64';
import { clientFinish, clientHello, newKeyPair, parseClientHello, randomBytes, serverRespond } from '../shared/secure';

function handshake(secretC: Uint8Array, secretS: Uint8Array, opts: { expect?: string; serverKey?: ReturnType<typeof newKeyPair> } = {}) {
  const identity = opts.serverKey ?? newKeyPair();
  const { eph, text } = clientHello('pair', { tok: true });
  const srv = serverRespond(identity, 'PC', text, parseClientHello(text), secretS);
  const cli = clientFinish(eph, text, srv.text, secretC, opts.expect ?? b64u(identity.pub));
  return { srv, cli, identity };
}

describe('base64url', () => {
  test('round trips every length', () => {
    for (let n = 0; n < 70; n++) {
      const b = randomBytes(n);
      expect(fromB64u(b64u(b))).toEqual(b);
    }
  });
  test('rejects junk', () => {
    expect(() => fromB64u('ab$d')).toThrow();
  });
});

describe('handshake + channel', () => {
  test('both sides derive the same keys and confirmation code', () => {
    const tok = randomBytes(24);
    const { srv, cli } = handshake(tok, tok);
    expect(cli.sas).toBe(srv.sas);
    expect(cli.sas).toMatch(/^\d{6}$/);
    const f = cli.channel.seal({ t: 'text', s: 'héllo 👋' }, new Uint8Array([1, 2, 3]));
    const m = srv.channel.open(f);
    expect(m.header).toEqual({ t: 'text', s: 'héllo 👋' });
    expect([...m.body]).toEqual([1, 2, 3]);
    const back = srv.channel.seal({ t: 'pong' });
    expect(cli.channel.open(back).header.t).toBe('pong');
  });

  test('wrong token: first frame fails to decrypt', () => {
    const { srv, cli } = handshake(randomBytes(24), randomBytes(24));
    expect(() => srv.channel.open(cli.channel.seal({ t: 'auth' }))).toThrow();
  });

  test('impostor PC (wrong identity key) is refused by the phone', () => {
    expect(() => handshake(new Uint8Array(), new Uint8Array(), { expect: b64u(newKeyPair().pub) })).toThrow('identity-mismatch');
  });

  test('replayed, reordered or altered frames are rejected', () => {
    const { srv, cli } = handshake(new Uint8Array(), new Uint8Array());
    const a = cli.channel.seal({ t: 'm', x: 1, y: 1 });
    const b = cli.channel.seal({ t: 'm', x: 2, y: 2 });
    const c = cli.channel.seal({ t: 'm', x: 3, y: 3 });
    srv.channel.open(a);
    expect(() => srv.channel.open(a)).toThrow(); // replay
    // after a failure the server drops the connection; a fresh session is needed
    const s2 = handshake(new Uint8Array(), new Uint8Array());
    const x = s2.cli.channel.seal({ t: 'x' });
    const y = s2.cli.channel.seal({ t: 'y' });
    expect(() => s2.srv.channel.open(y)).toThrow(); // reordered
    const s3 = handshake(new Uint8Array(), new Uint8Array());
    const z = s3.cli.channel.seal({ t: 'click' });
    z[z.length - 20] ^= 1;
    expect(() => s3.srv.channel.open(z)).toThrow(); // altered
    void b;
    void c;
    void x;
  });

  test('each connection gets fresh keys (recorded traffic is useless later)', () => {
    const key = newKeyPair();
    const s1 = handshake(new Uint8Array(), new Uint8Array(), { serverKey: key });
    const s2 = handshake(new Uint8Array(), new Uint8Array(), { serverKey: key });
    const f = s1.cli.channel.seal({ t: 'auth' });
    expect(() => s2.srv.channel.open(f)).toThrow();
  });

  test('hello validation', () => {
    expect(() => parseClientHello('{"v":2,"mode":"pair","e":"x"}')).toThrow();
    expect(() => parseClientHello('{"v":1,"mode":"root","e":"x"}')).toThrow();
    expect(() => parseClientHello('x'.repeat(600))).toThrow();
  });
});
