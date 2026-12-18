import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { sanitizeConnect } from '../src/helper/sanitize';
import { ApiError, AppApi, apiBases, PanelApi } from '../src/main/api';
import { candidates } from '../src/main/candidates';
import { fragmentThrough, xrayConfig } from '../src/main/configs/xray';
import { Connector, retryDelays, type ConnectorDeps } from '../src/main/connector';
import { clockState, diagnose } from '../src/main/diagnose';
import { SessionLog } from '../src/main/log';
import { currentNetwork, NetworkWatcher } from '../src/main/network';
import { StatsQueue } from '../src/main/stats';
import { configHash, Store } from '../src/main/store';
import { checkUpdate, isNewer } from '../src/main/update';
import { connectError, Vpn, type Connection } from '../src/main/vpn';
import type { SystemKit } from '../src/main/os/kit';
import { errorInfo, planBlock } from '../src/shared/errors';
import { parseLog } from '../src/shared/logFormat';
import { defaultSettings, type AppProfile, type AttemptResult, type Status } from '../src/shared/types';

const account = { username: 'dana', enabled: true, expiryTime: 0, upload: 0, download: 0, total: 0, deviceLimit: 2, devices: 1 };
const vless = (name: string, locationId: number) => ({ protocol: 'vless', name, link: `vless://u@${name}.example.com:443`, locationId, outbound: { protocol: 'vless' } });
const profile: AppProfile = {
  account,
  locations: [{ id: 1, name: 'Germany', countryCode: 'DE', city: '', timezone: '', fragment: true }],
  configs: [vless('a', 1), vless('b', 1), { protocol: 'wireguard', name: 'wg', link: 'wireguard://k@wg.example.com:51820', locationId: 1, outbound: { protocol: 'wireguard' } }],
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the config that worked on this network', () => {
  it('goes first, but after nothing a stalled protocol is still tried last', () => {
    const names = (opts: { avoid?: string; preferred?: string }) => candidates(profile, 1, 'auto', undefined, opts.avoid, opts.preferred).map((c) => c.config.name);
    expect(names({})).toEqual(['a', 'b', 'wg']);
    expect(names({ preferred: profile.configs[2].link })).toEqual(['wg', 'a', 'b']);
    expect(names({ preferred: profile.configs[1].link, avoid: 'vless' })).toEqual(['wg', 'b', 'a']);
  });

  it('is stored as a hash per account, network and location, newest kept', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dt-store-')), 'state.json');
    const store = new Store(file, { encrypt: (t) => t, decrypt: (t) => t });
    const links = profile.configs.map((c) => c.link);
    store.saveKnownGood('acc', 'net1', 1, links[1]);
    expect(store.knownGood('acc', 'net1', 1, links)).toBe(links[1]);
    expect(store.knownGood('acc', 'net1', null, links)).toBeNull();
    expect(store.knownGood('acc', 'net2', 1, links)).toBeNull();
    expect(store.knownGood('other', 'net1', 1, links)).toBeNull();
    expect(fs.readFileSync(file, 'utf8')).not.toContain('vless://');
    expect(fs.readFileSync(file, 'utf8')).toContain(configHash(links[1]));
    for (let i = 0; i < 50; i++) store.saveKnownGood('acc', `n${i}`, 1, links[0], Date.now() + 1000 + i);
    expect(store.knownGood('acc', 'net1', 1, links)).toBeNull();
    expect(store.knownGood('acc', 'n49', 1, links)).toBe(links[0]);
  });
});

describe('errors', () => {
  it('names a refused login only when every config was refused', () => {
    expect(connectError(defaultSettings, ['auth_failed', 'auth_failed'])).toBe('auth_failed');
    expect(connectError(defaultSettings, ['auth_failed', 'no_traffic'])).toBe('all_failed');
    expect(connectError({ ...defaultSettings, protocol: 'openvpn' }, ['timeout'])).toBe('protocol_failed');
    expect(connectError(defaultSettings, [])).toBe('all_failed');
  });

  it('reads a plan that cannot connect from what is left of it', () => {
    const now = 1_800_000_000_000;
    expect(planBlock({ ...account, expiryTime: now - 1, enabled: false }, now)).toBe('plan_expired');
    expect(planBlock({ ...account, total: 100, upload: 40, download: 60, enabled: false }, now)).toBe('plan_traffic');
    expect(planBlock({ ...account, enabled: false }, now)).toBe('plan_disabled');
    expect(planBlock({ ...account, expiryTime: -86400000 }, now)).toBeNull();
    expect(planBlock({ ...account, expiryTime: now + 1, total: 100, upload: 1 }, now)).toBeNull();
  });

  it('gives every error a support number and what the user can do', () => {
    expect(errorInfo('plan_expired')).toEqual({ code: 'DT-101', actions: ['renew', 'refresh', 'support'] });
    expect(errorInfo('all_failed').actions).toContain('diagnose');
    expect(errorInfo('something new')).toEqual({ code: 'DT-900', actions: ['retry', 'report'] });
  });
});

describe('the network the device is on', () => {
  const iface = (address: string, mac = 'aa:bb:cc:dd:ee:ff') => [{ address, netmask: '255.255.255.0', family: 'IPv4', mac, internal: false, cidr: `${address}/24` }] as os.NetworkInterfaceInfo[];

  it('ignores tunnels and loopback, and changes with the subnet', () => {
    const home = currentNetwork({ 'Wi-Fi': iface('192.168.1.20'), lo: iface('127.0.0.1'), 'DT Connect': iface('172.19.0.1', '00:00:00:00:00:00'), utun3: iface('10.0.0.2') });
    expect(home.kind).toBe('wifi');
    expect(currentNetwork({ 'Wi-Fi': iface('192.168.1.77') }).key).toBe(home.key);
    expect(currentNetwork({ 'Wi-Fi': iface('192.168.43.10') }).key).not.toBe(home.key);
    expect(currentNetwork({ Ethernet: iface('10.1.2.3') }).kind).toBe('ethernet');
    expect(currentNetwork({ lo: iface('127.0.0.1') })).toEqual({ key: '', kind: 'other' });
  });

  it('says when it changes, once', () => {
    let net = { key: 'a', kind: 'wifi' as const };
    const watcher = new NetworkWatcher(() => net, 1000);
    const seen: string[] = [];
    watcher.on('change', (now: { key: string }) => seen.push(now.key));
    watcher.check();
    net = { key: 'b', kind: 'wifi' };
    watcher.check();
    watcher.check();
    expect(seen).toEqual(['b']);
  });
});

function jsonResponse(status: number, body: unknown, date?: string): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...(date ? { Date: date } : {}) } });
}

describe('the backup addresses', () => {
  it('are the link on each address, once, unreadable ones skipped', () => {
    expect(apiBases('https://sub.example.com/sub/abc', ['https://b.example.com:2096/s/abc', 'nonsense', 'https://sub.example.com/sub/abc/'])).toEqual([
      'https://sub.example.com/sub/abc/app/v1',
      'https://b.example.com:2096/s/abc/app/v1',
    ]);
  });

  it('take over when the main address is blocked, and the one that answered goes first next time', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(new URL(url).host);
      if (url.includes('main.example.com')) return new Response('<html>blocked</html>', { status: 403 });
      return jsonResponse(200, { account, locations: [], configs: [] });
    }) as unknown as typeof fetch;
    const memory = new Map<string, string>();
    const bases = apiBases('https://main.example.com/sub/abc', ['https://backup.example.com/sub/abc']);
    const api = new PanelApi(bases, 'test', fetchImpl, memory);
    await api.use((a) => a.profile('t', 'd'));
    expect(calls).toEqual(['main.example.com', 'backup.example.com']);
    calls.length = 0;
    await new PanelApi(bases, 'test', fetchImpl, memory).use((a) => a.profile('t', 'd'));
    expect(calls).toEqual(['backup.example.com']);
  });

  it('are not tried for the panel\'s own answer', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(new URL(url).host);
      return jsonResponse(401, { error: 'bad_session' });
    }) as unknown as typeof fetch;
    const api = new PanelApi(apiBases('https://main.example.com/sub/abc', ['https://backup.example.com/sub/abc']), 'test', fetchImpl, new Map());
    await expect(api.use((a) => a.profile('t', 'd'))).rejects.toMatchObject({ code: 'bad_session' });
    expect(calls).toEqual(['main.example.com']);
  });
});

describe('the panel API', () => {
  it('reads the panel clock from its answer', async () => {
    const date = new Date(Date.now() - 120_000).toUTCString();
    const api = new AppApi('https://p.example.com/sub/abc/app/v1', 'test', (async () => jsonResponse(200, { account, locations: [], configs: [] }, date)) as unknown as typeof fetch);
    await api.profile('t', 'd');
    expect(api.clockSkewMs).toBeGreaterThan(115_000);
    expect(clockState(api.clockSkewMs ?? 0)).toBe('fail');
    expect(clockState(40_000)).toBe('warn');
    expect(clockState(-5_000)).toBe('ok');
  });

  it('sends connect results and hears a panel without them as stats_unsupported', async () => {
    let body: unknown = null;
    const ok = new AppApi('https://p.example.com/a/app/v1', 'test', (async (_u: string, init: RequestInit) => {
      body = JSON.parse(String(init.body));
      return jsonResponse(200, { ok: true, stored: 1 });
    }) as unknown as typeof fetch);
    const event = { at: 1, protocol: 'vless', locationId: 1, ok: true, ms: 900, network: 'wifi', os: 'windows', appVersion: '2.0.0' };
    expect(await ok.stats('t', 'd', [event])).toBe(1);
    expect(body).toEqual({ events: [event] });
    for (const answer of [jsonResponse(404, {}), jsonResponse(403, { error: 'stats_off' })]) {
      const off = new AppApi('https://p.example.com/a/app/v1', 'test', (async () => answer) as unknown as typeof fetch);
      await expect(off.stats('t', 'd', [event])).rejects.toMatchObject({ code: 'stats_unsupported' });
    }
  });
});

describe('the stats queue', () => {
  const event = (n: number) => ({ at: n, protocol: 'vless', locationId: 1, ok: true, ms: n, network: 'wifi', os: 'windows', appVersion: '2.0.0' });

  it('keeps a batch the panel could not be reached for, and drops one it does not take', async () => {
    let answer: Error | null = new ApiError('network', 0);
    const sent: number[][] = [];
    const queue = new StatsQueue(async (batch) => {
      if (answer) throw answer;
      sent.push(batch.map((e) => e.at));
    }, 5, 2);
    for (let i = 1; i <= 7; i++) queue.add(event(i));
    expect(queue.size).toBe(5);
    await queue.flush();
    expect(queue.size).toBe(5);
    answer = null;
    await queue.flush();
    expect(sent).toEqual([[3, 4]]);
    answer = new ApiError('stats_unsupported', 404);
    await queue.flush();
    expect(queue.size).toBe(1);
  });
});

describe('the update check', () => {
  it('compares versions by number', () => {
    expect(isNewer('2.0.1', '2.0.0')).toBe(true);
    expect(isNewer('v2.10.0', '2.9.9')).toBe(true);
    expect(isNewer('2.0.0', '2.0.0')).toBe(false);
    expect(isNewer('1.9.0', '2.0.0')).toBe(false);
  });

  it('offers the newest release and leaves drafts and older ones', async () => {
    const answer = (tag: string, extra = {}) => (async () => jsonResponse(200, { tag_name: tag, ...extra })) as unknown as typeof fetch;
    expect(await checkUpdate('2.0.0', 'windows', 'ua', answer('v2.1.0'))).toEqual({ version: '2.1.0', url: 'https://github.com/DataCraft-Team/DT-Connect/releases/latest/download/DT-Connect-Setup.exe' });
    expect(await checkUpdate('2.0.0', 'macos', 'ua', answer('v2.1.0'))).toEqual({ version: '2.1.0', url: 'https://github.com/DataCraft-Team/DT-Connect' });
    expect(await checkUpdate('2.0.0', 'windows', 'ua', answer('v2.0.0'))).toBeNull();
    expect(await checkUpdate('2.0.0', 'windows', 'ua', answer('v3.0.0', { prerelease: true }))).toBeNull();
  });
});

describe('the network check', () => {
  it('reports each step on its own', async () => {
    const main = new AppApi('https://main.example.com/s/a/app/v1', 'ua');
    const backup = new AppApi('https://backup.example.com/s/a/app/v1', 'ua');
    const results = await diagnose({
      internet: async () => 120,
      panelHost: 'main.example.com',
      resolve: async () => ['203.0.113.7'],
      addresses: [main, backup],
      fetchProfile: async (api) => {
        if (api === main) throw new ApiError('network', 0);
        api.clockSkewMs = 200_000;
      },
      service: async () => true,
      pings: async () => [{ link: 'a', ms: 80 }, { link: 'b', ms: null }, { link: 'c', ms: null }],
    });
    expect(results.map((r) => [r.id, r.state])).toEqual([
      ['internet', 'ok'],
      ['dns', 'ok'],
      ['panel', 'fail'],
      ['mirror', 'ok'],
      ['clock', 'fail'],
      ['service', 'ok'],
      ['servers', 'warn'],
    ]);
    expect(results[2].detail).toBe('main.example.com');
  });
});

describe('TLS fragment', () => {
  const tls = (extra: Record<string, unknown> = {}) => ({ protocol: 'vless', settings: { address: 'x.example.com', port: 443 }, streamSettings: { network: 'tcp', security: 'tls', ...extra } });

  it('sends a TLS connection through a fragmenting freedom outbound', () => {
    const cfg = xrayConfig(tls(), { socksPort: 1, httpPort: 2, iranDirect: false, fragment: true }) as { outbounds: { tag: string; settings?: { fragment?: unknown }; streamSettings?: { sockopt?: { dialerProxy?: string } } }[] };
    const proxy = cfg.outbounds.find((o) => o.tag === 'proxy');
    const fragment = cfg.outbounds.find((o) => o.tag === 'proxy-fragment');
    expect(proxy?.streamSettings?.sockopt?.dialerProxy).toBe('proxy-fragment');
    expect(fragment?.settings?.fragment).toEqual({ packets: 'tlshello', length: '100-200', interval: '10-20' });
    const off = xrayConfig(tls(), { socksPort: 1, httpPort: 2, iranDirect: false }) as { outbounds: { tag: string }[] };
    expect(off.outbounds.some((o) => o.tag === 'proxy-fragment')).toBe(false);
  });

  it('leaves UDP transports, plain connections and an already carried one alone', () => {
    for (const proxy of [
      { protocol: 'hysteria', streamSettings: { security: 'tls' } },
      tls({ tlsSettings: { alpn: ['h3'] } }),
      tls({ security: 'none' }),
      tls({ sockopt: { dialerProxy: 'carrier' } }),
    ]) {
      const extra: Record<string, unknown>[] = [];
      expect(fragmentThrough(structuredClone(proxy) as Record<string, unknown>, extra, 'f')).toBe(false);
      expect(extra).toEqual([]);
    }
  });

  it('reaches the helper with the location', () => {
    const req = sanitizeConnect({ profile, settings: defaultSettings, locationId: 1, latency: [], preferred: profile.configs[1].link });
    expect(req.profile.locations[0].fragment).toBe(true);
    expect(req.preferred).toBe(profile.configs[1].link);
  });
});

describe('the log', () => {
  it('marks each line with its level and the connection it belongs to', () => {
    const log = new SessionLog();
    log.write('app', 'signed in');
    log.tag = 'a1b2c3';
    log.write('vpn', 'did not connect (3000 ms)');
    log.write('openvpn', 'AUTH_FAILED: the server refused');
    log.tag = '';
    const entries = parseLog(log.text());
    expect(entries.map((e) => [e.level, e.source, e.session, e.text])).toEqual([
      ['I', 'app', '', 'signed in'],
      ['W', 'vpn', 'a1b2c3', 'did not connect (3000 ms)'],
      ['E', 'openvpn', 'a1b2c3', 'AUTH_FAILED: the server refused'],
    ]);
  });
});

class FakeVpn extends EventEmitter {
  current: Status = { state: 'disconnected' };
  calls: { locationId: number | null; preferred?: string }[] = [];
  status() {
    return this.current;
  }
  async connect(_p: AppProfile, _s: unknown, locationId: number | null, opts: { preferred?: string } = {}) {
    this.calls.push({ locationId, preferred: opts.preferred });
    return this.set({ state: 'connected', locationId, since: 1 });
  }
  async disconnect() {
    return this.set({ state: 'disconnected' });
  }
  set(s: Status) {
    this.current = s;
    this.emit('status', s);
    return s;
  }
}

function connector(overrides: Partial<ConnectorDeps> = {}) {
  const vpn = new FakeVpn();
  const saved: string[] = [];
  const recorded: AttemptResult[] = [];
  const deps: ConnectorDeps = {
    vpn,
    profile: async () => profile,
    settings: () => defaultSettings,
    saveLocation: () => undefined,
    latency: async () => new Map(),
    network: () => ({ key: 'home', kind: 'wifi' }),
    knownGood: (network, locationId, links) => (network === 'home' && locationId === 1 ? links[1] : null),
    saveKnownGood: (network, locationId, link) => void saved.push(`${network} ${locationId} ${link}`),
    tunnelWorks: async () => true,
    record: (a) => void recorded.push(a),
    log: () => undefined,
    wait: async () => undefined,
    ...overrides,
  };
  const c = new Connector(deps);
  const published: Status[] = [];
  c.on('status', (s: Status) => published.push(s));
  return { c, vpn, saved, recorded, published };
}

describe('the connector', () => {
  it('does not connect a plan that has ended, and says why', async () => {
    const { c, vpn, published } = connector({ profile: async () => ({ ...profile, account: { ...account, enabled: false, expiryTime: 1 } }) });
    const status = await c.connect(1);
    expect(status).toEqual({ state: 'disconnected', locationId: 1, error: 'plan_expired' });
    expect(vpn.calls).toEqual([]);
    expect(published.map((s) => s.stage ?? s.error)).toEqual(['preparing', 'plan_expired']);
  });

  it('asks for the config that worked on this network, and remembers the one that connects', async () => {
    const { c, vpn, saved, recorded } = connector();
    await c.connect(1);
    expect(vpn.calls).toEqual([{ locationId: 1, preferred: profile.configs[1].link }]);
    const attempt: AttemptResult = { at: 1, protocol: 'vless', link: profile.configs[0].link, locationId: 1, ok: true, ms: 900 };
    vpn.emit('attempt', attempt);
    expect(saved).toEqual([`home 1 ${profile.configs[0].link}`]);
    expect(recorded).toEqual([attempt]);
  });

  it('connects again after a drop, a while later each time, and stops when the user disconnects', async () => {
    vi.useFakeTimers();
    const { c, vpn } = connector();
    await c.connect(1);
    vpn.set({ state: 'disconnected', locationId: 1, error: 'connection_lost' });
    await vi.advanceTimersByTimeAsync(retryDelays[0] * 1000 - 1);
    expect(vpn.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(vpn.calls).toHaveLength(2);
    vpn.set({ state: 'disconnected', locationId: 1, error: 'connection_lost' });
    await c.disconnect();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(vpn.calls).toHaveLength(2);
  });

  it('makes the connection again when the network changed and nothing passes', async () => {
    let works = true;
    const { c, vpn } = connector({ tunnelWorks: async () => works });
    await c.connect(1);
    await c.onNetworkChange({ key: 'cafe', kind: 'wifi' });
    expect(vpn.calls).toHaveLength(1);
    works = false;
    await c.onNetworkChange({ key: 'phone', kind: 'cellular' });
    expect(vpn.calls).toHaveLength(2);
  });
});

describe('a connect, attempt by attempt', () => {
  it('reports each config tried with its error, and the stages on the way', async () => {
    const kit = {
      os: 'linux',
      exe: (n: string) => n,
      openvpnBinary: () => null,
      protectWebrtc: async () => ({}),
      restoreWebrtc: async () => undefined,
      applyZone: async () => null,
      restoreZone: async () => undefined,
    } as unknown as SystemKit;
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-vpn-'));
    const vpn = new Vpn({ bin: path.join(work, 'bin'), work }, kit, undefined, { checkTraffic: async () => true, live: false });
    let n = 0;
    (vpn as unknown as { connectionFor: () => Connection }).connectionFor = () => {
      const ok = n++ > 0;
      return { engine: 'xray', failure: ok ? undefined : 'no_answer', start: async () => ok, stop: async () => undefined, onLost: () => undefined };
    };
    const attempts: AttemptResult[] = [];
    const stages: string[] = [];
    vpn.on('attempt', (a: AttemptResult) => attempts.push(a));
    vpn.on('status', (s: Status) => stages.push(`${s.state}${s.stage ? ` ${s.stage}` : ''}${s.attempt ? ` ${s.attempt}/${s.attempts}` : ''}`));
    const status = await vpn.connect({ ...profile, configs: profile.configs.slice(0, 2) }, defaultSettings, 1);
    expect(status.state).toBe('connected');
    expect(attempts.map((a) => [a.link, a.ok, a.error])).toEqual([
      [profile.configs[0].link, false, 'no_answer'],
      [profile.configs[1].link, true, undefined],
    ]);
    expect(stages).toEqual(['connecting preparing', 'connecting starting 1/2', 'connecting starting 2/2', 'connecting testing 2/2', 'connecting securing 2/2', 'connected']);
    expect(status.session).toMatch(/^[0-9a-f]{6}$/);
    await vpn.disconnect();
  });
});
