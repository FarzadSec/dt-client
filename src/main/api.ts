import { gzipSync } from 'node:zlib';

import type { AppProfile } from '../shared/types';
import { appApiBase } from './link';

export interface DeviceInfo {
  deviceId: string;
  deviceName: string;
  os: string;
  osVersion: string;
  appVersion: string;
}

// code is the panel's error code (bad_login, device_limit, ...) or network / bad_response.
export class ApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
  ) {
    super(code);
    this.name = 'ApiError';
  }
}

type Fetch = typeof fetch;

const timeoutMs = 15_000;

// What a support report carries besides the session: the user's words and the app's log.
export interface ReportBody {
  message: string;
  log: string;
  deviceId: string;
  deviceName: string;
  os: string;
  osVersion: string;
  appVersion: string;
}

async function call(fetchImpl: Fetch, url: string, init: RequestInit, timeout = timeoutMs, seen?: (res: Response) => void): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeout) });
  } catch {
    throw new ApiError('network', 0);
  }
  seen?.(res);
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const code = (body as { error?: unknown } | null)?.error;
    throw new ApiError(typeof code === 'string' ? code : res.status === 404 ? 'not_found' : 'bad_response', res.status);
  }
  return body;
}

// No cache between the app and the panel may answer for it: a profile is always fetched anew.
const fresh = { 'Cache-Control': 'no-cache', Pragma: 'no-cache' };

// The accounts a subscription link belongs to, from its information page (<link>?format=info, Manifold),
// so a customer signs in with the link alone. The first one is the subscription's own.
export async function subscriptionAccounts(subLink: string, userAgent: string, fetchImpl: Fetch = fetch): Promise<string[]> {
  let url: URL;
  try {
    url = new URL(subLink.trim());
  } catch {
    throw new ApiError('bad_link', 0);
  }
  url.hash = '';
  url.searchParams.set('format', 'info');
  const body = await call(fetchImpl, url.toString(), { method: 'GET', headers: { 'User-Agent': userAgent, Accept: 'application/json', ...fresh } });
  const emails = (body as { emails?: unknown } | null)?.emails;
  const names = Array.isArray(emails) ? emails.filter((e): e is string => typeof e === 'string' && e.trim() !== '').map((e) => e.trim()) : [];
  if (names.length === 0) throw new ApiError(body && typeof body === 'object' ? 'no_account' : 'bad_response', 200);
  return [...new Set(names)];
}

// One connect attempt as the panel's connection stats take it (Manifold 0.27+), without the account.
export interface StatEvent {
  at: number;
  protocol: string;
  locationId: number | null;
  ok: boolean;
  ms: number;
  error?: string;
  network: string;
  carrier?: string;
  os: string;
  appVersion: string;
}

export class AppApi {
  // The panel's clock (its Date header) at the last answer, against this device's: a big gap breaks
  // VMess and TLS, so the network check reports it.
  clockSkewMs: number | null = null;

  constructor(
    readonly base: string,
    private readonly userAgent: string,
    private readonly fetchImpl: Fetch = fetch,
  ) {}

  private seen = (res: Response) => {
    const date = Date.parse(res.headers.get('date') ?? '');
    if (Number.isFinite(date)) this.clockSkewMs = Date.now() - date;
  };

  async login(username: string, device: DeviceInfo): Promise<string> {
    const body = await call(this.fetchImpl, `${this.base}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': this.userAgent },
      body: JSON.stringify({ username, ...device }),
    });
    const token = (body as { token?: unknown } | null)?.token;
    if (typeof token !== 'string' || token === '') throw new ApiError('bad_response', 200);
    return token;
  }

  async profile(token: string, deviceId: string): Promise<AppProfile> {
    const body = await call(
      this.fetchImpl,
      `${this.base}/profile?t=${Date.now()}`,
      { method: 'GET', headers: { Authorization: `Bearer ${token}`, 'X-HWID': deviceId, 'User-Agent': this.userAgent, ...fresh } },
      timeoutMs,
      this.seen,
    );
    if (!isProfile(body)) throw new ApiError('bad_response', 200);
    return body;
  }

  // POST /report (Manifold 0.20+): the panel files it under the session's account and answers its number.
  // The JSON is sent gzipped, since a log is large and compresses well.
  async report(token: string, body: ReportBody): Promise<string | null> {
    let answer: unknown;
    try {
      answer = await call(
        this.fetchImpl,
        `${this.base}/report`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'X-HWID': body.deviceId, 'User-Agent': this.userAgent, 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' },
          body: new Uint8Array(gzipSync(Buffer.from(JSON.stringify(body)))),
        },
        90_000,
      );
    } catch (err) {
      // A panel without the endpoint answers 404 or 405.
      if (err instanceof ApiError && (err.status === 404 || err.status === 405 || err.status === 501)) throw new ApiError('report_unsupported', err.status);
      throw err;
    }
    const id = (answer as { id?: unknown } | null)?.id;
    if (typeof answer !== 'object' || answer === null || !('id' in answer || 'ok' in answer)) throw new ApiError('report_unsupported', 200);
    return typeof id === 'number' || typeof id === 'string' ? String(id) : null;
  }

  // POST /disconnected: this device has left the protocol it used at that location. WireGuard tells
  // the server nothing when a peer goes, so without this the panel holds the account's seat until the
  // peer has been quiet for a while. OpenVPN's goodbye takes the server five seconds, so its tunnel
  // address goes along: it names the session among an account's several, for the panel to close it.
  // A panel without the endpoint answers 404 or 405, which is fine: it then waits as before.
  async disconnected(token: string, deviceId: string, left: { protocol: string; locationId: number | null; address?: string }): Promise<void> {
    try {
      await call(
        this.fetchImpl,
        `${this.base}/disconnected`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'X-HWID': deviceId, 'User-Agent': this.userAgent, 'Content-Type': 'application/json' },
          body: JSON.stringify({ protocol: left.protocol, locationId: left.locationId, ...(left.address ? { address: left.address } : {}) }),
        },
        5000,
      );
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 405 || err.status === 501)) return;
      throw err;
    }
  }

  // POST /stats: a batch of connect results. A panel without the endpoint (404, 405, 501) or with the
  // stats turned off (stats_off) takes none, which the caller hears as stats_unsupported.
  async stats(token: string, deviceId: string, events: StatEvent[]): Promise<number> {
    let answer: unknown;
    try {
      answer = await call(
        this.fetchImpl,
        `${this.base}/stats`,
        { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-HWID': deviceId, 'User-Agent': this.userAgent, 'Content-Type': 'application/json' }, body: JSON.stringify({ events }) },
        20_000,
      );
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 405 || err.status === 501 || err.code === 'stats_off')) throw new ApiError('stats_unsupported', err.status);
      throw err;
    }
    const stored = (answer as { stored?: unknown } | null)?.stored;
    return typeof stored === 'number' ? stored : 0;
  }

  async logout(token: string, deviceId: string): Promise<void> {
    await call(this.fetchImpl, `${this.base}/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'X-HWID': deviceId, 'User-Agent': this.userAgent },
    });
  }
}

function isProfile(v: unknown): v is AppProfile {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as Partial<AppProfile>;
  return typeof p.account === 'object' && p.account !== null && Array.isArray(p.locations) && Array.isArray(p.configs);
}

// The subscription's app API on its own address, then on the panel's backup addresses (the profile's
// apiMirrors), at most six.
export function apiBases(subLink: string, mirrors: readonly string[] = []): string[] {
  const out = [appApiBase(subLink)];
  for (const mirror of mirrors) {
    try {
      const base = appApiBase(mirror);
      if (!out.includes(base)) out.push(base);
    } catch {
      // A backup address the app cannot read is skipped.
    }
  }
  return out.slice(0, 6);
}

// A block page, a dead address or a server error: the same request may still get through elsewhere.
// The panel's own answers (bad_session, device_limit…) are the same on every address.
export function triesElsewhere(err: unknown): boolean {
  return err instanceof ApiError && (err.code === 'network' || err.code === 'bad_response' || err.code === 'not_found' || err.status >= 500);
}

// The address that last answered for each subscription, tried first the next time.
const lastAnswered = new Map<string, string>();

// The app API over the subscription's addresses: the one that answered last first, then the others in
// order; the first answer that is the panel's own (success or not) ends it.
export class PanelApi {
  // The address that gave the last answer, for the network check.
  used: AppApi | null = null;

  constructor(
    private readonly bases: string[],
    private readonly userAgent: string,
    private readonly fetchImpl: Fetch = fetch,
    private readonly memory: Map<string, string> = lastAnswered,
  ) {}

  order(): string[] {
    const last = this.memory.get(this.bases[0]);
    return last && this.bases.includes(last) ? [last, ...this.bases.filter((b) => b !== last)] : this.bases;
  }

  async use<T>(fn: (api: AppApi) => Promise<T>): Promise<T> {
    let failure: unknown = new ApiError('network', 0);
    for (const base of this.order()) {
      const api = new AppApi(base, this.userAgent, this.fetchImpl);
      try {
        const answer = await fn(api);
        this.used = api;
        this.memory.set(this.bases[0], base);
        return answer;
      } catch (err) {
        failure = err;
        if (!triesElsewhere(err)) {
          this.used = api;
          throw err;
        }
      }
    }
    throw failure;
  }
}
