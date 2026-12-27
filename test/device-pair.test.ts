/**
 * Connect a phone by QR (routes/device-pair-routes.ts): which addresses are offered, and the real
 * server path (make a code with the password, trade it once for a device token, use that token).
 *
 * Port: ephemeral (`new WebServer(0, …)`).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { QR_RATE_LIMIT_MAX, QR_RATE_LIMIT_WINDOW_MS } from '../src/config/tunnel-config.js';
import { TmuxManager } from '../src/tmux-manager.js';
import { TunnelManager } from '../src/tunnel-manager.js';
import { pairAddresses } from '../src/web/routes/device-pair-routes.js';
import { WebServer } from '../src/web/server.js';

vi.spyOn(TmuxManager, 'isTmuxAvailable').mockReturnValue(true);

const ipv4 = (address: string, internal = false) => ({
  address,
  internal,
  family: 'IPv4' as const,
  netmask: '255.255.255.0',
  mac: '00:00:00:00:00:00',
  cidr: `${address}/24`,
});
const base = {
  bindHost: '0.0.0.0',
  port: 3155,
  https: false,
  basePath: '',
  interfaces: { lo: [ipv4('127.0.0.1', true)], wlan0: [ipv4('192.168.1.5')], docker0: [ipv4('172.17.0.1')] },
};

describe('pairAddresses', () => {
  it('offers the Wi-Fi address, not loopback or container bridges', () => {
    expect(pairAddresses({ ...base, origin: 'http://localhost:3155' })).toEqual([
      { url: 'http://192.168.1.5:3155', kind: 'wifi' },
    ]);
  });

  it('names a Tailscale address as such', () => {
    const interfaces = { tailscale0: [ipv4('100.104.41.67')], eth0: [ipv4('100.20.0.1')] };
    expect(pairAddresses({ ...base, interfaces }).map((a) => a.kind)).toEqual(['tailscale', 'wifi']);
  });

  it('puts the open address first, without duplicates, and keeps the base path', () => {
    const list = pairAddresses({
      ...base,
      basePath: '/hub',
      origin: 'http://192.168.1.5:3155',
      publicUrl: 'https://ab12-relay.conclavehub.com',
    });
    expect(list.map((a) => a.url)).toEqual(['http://192.168.1.5:3155/hub', 'https://ab12-relay.conclavehub.com/hub']);
  });

  it('offers nothing when only this computer can open the server', () => {
    expect(pairAddresses({ ...base, bindHost: '127.0.0.1', origin: 'http://127.0.0.1:3155' })).toEqual([]);
    expect(pairAddresses({ ...base, bindHost: '127.0.0.1', origin: 'javascript:alert(1)' })).toEqual([]);
  });
});

it('the global code limit resets by itself when no tunnel runs', () => {
  vi.useFakeTimers();
  const tm = new TunnelManager();
  for (let i = 0; i < QR_RATE_LIMIT_MAX; i++) tm.consumeToken('BADBAD');
  expect(tm.consumeToken(tm.mintUserToken('admin'))).toBe(false);
  vi.advanceTimersByTime(QR_RATE_LIMIT_WINDOW_MS);
  expect(tm.consumeToken(tm.mintUserToken('admin'))).toBe(true);
  vi.useRealTimers();
});

describe('pairing over HTTP', () => {
  let server: WebServer;
  let url: string;
  const previous = process.env.CONCLAVEHUB_PASSWORD;
  const auth = 'Basic ' + Buffer.from('admin:pair-test-pass').toString('base64');
  const post = (path: string, body: unknown, authorization?: string) =>
    fetch(url + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(authorization && { authorization }) },
      body: JSON.stringify(body),
    });

  beforeAll(async () => {
    process.env.CONCLAVEHUB_PASSWORD = 'pair-test-pass';
    server = new WebServer(0, false, true);
    await server.start();
    url = `http://127.0.0.1:${server.boundPort}`;
  });
  afterAll(async () => {
    await server.stop();
    if (previous === undefined) delete process.env.CONCLAVEHUB_PASSWORD;
    else process.env.CONCLAVEHUB_PASSWORD = previous;
  });

  it('needs a sign-in to make a code', async () => {
    expect((await post('/api/auth/pair', {})).status).toBe(401);
  });

  it('trades a code once for a working token, and that token cannot make codes', async () => {
    const made = await post('/api/auth/pair', { origin: 'https://my-pc.example.ts.net' }, auth);
    expect(made.status).toBe(200);
    const { data } = await made.json();
    expect(data.addresses[0]).toMatchObject({ url: 'https://my-pc.example.ts.net', kind: 'here' });
    expect(data.addresses[0].svg).toContain('<svg');

    const code = server.tunnelManager.mintUserToken('admin');
    const claimed = await post('/api/auth/pair/claim', { code, label: 'android-test' });
    expect(claimed.status).toBe(200);
    const device = (await claimed.json()).data;
    expect(device).toMatchObject({ username: 'admin', label: 'android-test' });

    const bearer = `Bearer ${device.token}`;
    expect((await fetch(url + '/api/me', { headers: { authorization: bearer } })).status).toBe(200);
    expect((await post('/api/auth/pair', {}, bearer)).status).toBe(403);
    expect((await post('/api/auth/pair/claim', { code })).status).toBe(400);
  });

  it('stops guessing from one address', async () => {
    let last = 0;
    for (let i = 0; i < 12; i++) last = (await post('/api/auth/pair/claim', { code: 'AAAAAA' })).status;
    expect(last).toBe(429);
  });
});
