import dns from 'node:dns';

import type { DiagnosticResult, PingResult } from '../shared/types';
import type { AppApi } from './api';

export interface DiagnoseDeps {
  // Google's empty page through whatever route the system has now: ms, or null when it did not answer.
  internet(): Promise<number | null>;
  panelHost: string;
  resolve?: (host: string) => Promise<string[]>;
  // A profile fetch on each of the subscription's addresses, the main one first.
  addresses: AppApi[];
  fetchProfile(api: AppApi): Promise<void>;
  // Linux and macOS: whether the helper service answers; undefined on Windows.
  service?: () => Promise<boolean>;
  pings(): Promise<PingResult[]>;
  // While connected: whether the test page comes back through the tunnel.
  tunnel?: () => Promise<boolean>;
}

const resolveHost = (host: string) =>
  Promise.race([
    dns.promises.lookup(host, { all: true }).then((list) => list.map((a) => a.address)),
    new Promise<string[]>((_, reject) => setTimeout(() => reject(new Error('timeout')), 6000)),
  ]);

async function timed(run: () => Promise<void>): Promise<number | null> {
  const started = Date.now();
  try {
    await run();
    return Date.now() - started;
  } catch {
    return null;
  }
}

// VMess refuses a clock more than 90 s off, and TLS certificates look expired or not yet valid with a
// clock days off; a smaller gap is shown as a warning.
export function clockState(skewMs: number): DiagnosticResult['state'] {
  const off = Math.abs(skewMs);
  return off > 90_000 ? 'fail' : off > 30_000 ? 'warn' : 'ok';
}

// The network check of Settings → Support: each step on its own, so one that fails says where the trouble is.
export async function diagnose(deps: DiagnoseDeps): Promise<DiagnosticResult[]> {
  const out: DiagnosticResult[] = [];
  const web = await deps.internet();
  out.push({ id: 'internet', state: web === null ? 'fail' : 'ok', detail: web === null ? undefined : `${web} ms` });

  const ips = await (deps.resolve ?? resolveHost)(deps.panelHost).catch(() => null);
  out.push({ id: 'dns', state: ips && ips.length > 0 ? 'ok' : 'fail', detail: ips?.[0] });

  let skew: number | null = null;
  for (const [i, api] of deps.addresses.entries()) {
    const ms = await timed(() => deps.fetchProfile(api));
    skew ??= ms !== null ? api.clockSkewMs : null;
    const host = new URL(api.base).host;
    out.push({ id: i === 0 ? 'panel' : 'mirror', state: ms === null ? 'fail' : 'ok', detail: ms === null ? host : `${host} · ${ms} ms` });
  }
  if (skew !== null) out.push({ id: 'clock', state: clockState(skew), detail: `${Math.round(skew / 1000)} s` });

  if (deps.service) out.push({ id: 'service', state: (await deps.service()) ? 'ok' : 'fail' });

  const pings = await deps.pings().catch(() => []);
  const answered = pings.filter((p) => p.ms !== null).length;
  out.push({ id: 'servers', state: pings.length === 0 ? 'skip' : answered === 0 ? 'fail' : answered * 2 < pings.length ? 'warn' : 'ok', detail: `${answered}/${pings.length}` });

  if (deps.tunnel) out.push({ id: 'tunnel', state: (await deps.tunnel()) ? 'ok' : 'fail' });
  return out;
}
