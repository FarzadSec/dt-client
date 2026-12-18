import { EventEmitter } from 'node:events';

import { planBlock } from '../shared/errors';
import type { AppProfile, AttemptResult, Settings, Status } from '../shared/types';
import type { LogFn } from './log';
import type { NetworkInfo } from './network';
import type { ConnectOptions } from './vpn';

// The engines' side, run here (Windows) or by the helper (Linux, macOS).
export interface VpnLike extends EventEmitter {
  status(): Status;
  connect(profile: AppProfile, settings: Settings, locationId: number | null, opts?: ConnectOptions): Promise<Status>;
  disconnect(): Promise<Status>;
}

export interface ConnectorDeps {
  vpn: VpnLike;
  // The profile to connect with: fetched now when the panel answers, the last one kept otherwise.
  profile(): Promise<AppProfile | null>;
  settings(): Settings;
  saveLocation(locationId: number | null): void;
  // Each link's ping for the fastest location: the last test when it is recent, a new one otherwise.
  latency(): Promise<Map<string, number | null>>;
  network(): NetworkInfo;
  knownGood(network: string, locationId: number | null, links: string[]): string | null;
  saveKnownGood(network: string, locationId: number | null, link: string): void;
  // Whether traffic still passes through the tunnel up now (after the network changed under it).
  tunnelWorks(): Promise<boolean>;
  record(attempt: AttemptResult, network: NetworkInfo): void;
  log: LogFn;
  wait?: (ms: number) => Promise<void>;
}

// A dropped connection comes back by itself this many times, these many seconds apart.
export const retryDelays = [2, 5, 10, 20, 40];

// What a connect is for, from the user's press to their disconnect: the location asked, the retries after
// a drop, the network it was made on. It emits 'status' for what the engines do not say themselves:
// the preparing before they start, and a plan that cannot connect at all.
export class Connector extends EventEmitter {
  private wanted: { locationId: number | null } | null = null;
  private retries = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  // Set from a drop until a connect holds again: a failed retry is followed by the next one.
  private recovering = false;
  // Each connect and disconnect ends what an earlier one was still preparing.
  private turn = 0;
  private networkAtConnect: NetworkInfo = { key: '', kind: 'other' };

  constructor(private readonly deps: ConnectorDeps) {
    super();
    deps.vpn.on('status', (status: Status) => this.onStatus(status));
    deps.vpn.on('attempt', (attempt: AttemptResult) => this.onAttempt(attempt));
  }

  private wait(ms: number): Promise<void> {
    return this.deps.wait ? this.deps.wait(ms) : new Promise((resolve) => setTimeout(resolve, ms));
  }

  isWanted(): boolean {
    return this.wanted !== null;
  }

  async connect(locationId: number | null, why: 'user' | 'retry' | 'network' = 'user'): Promise<Status> {
    const turn = ++this.turn;
    this.clearRetry();
    if (why === 'user') {
      this.retries = 0;
      this.recovering = false;
    }
    this.wanted = { locationId };
    this.emit('status', { state: 'connecting', locationId, stage: 'preparing' } satisfies Status);
    const profile = await this.deps.profile();
    if (turn !== this.turn) return this.deps.vpn.status();
    if (!profile) return this.publish({ state: 'disconnected', locationId, error: 'offline' });
    const blocked = planBlock(profile.account);
    if (blocked) {
      this.wanted = null;
      this.deps.log('app', `not connecting: ${blocked}`);
      return this.publish({ state: 'disconnected', locationId, error: blocked });
    }
    this.deps.saveLocation(locationId);
    const latency = locationId === null ? await this.deps.latency() : undefined;
    if (turn !== this.turn) return this.deps.vpn.status();
    const network = this.deps.network();
    this.networkAtConnect = network;
    const preferred = this.deps.knownGood(network.key, locationId, profile.configs.map((c) => c.link)) ?? undefined;
    if (why !== 'user') this.deps.log('app', why === 'retry' ? `connecting again (try ${this.retries} of ${retryDelays.length})` : 'connecting again on the new network');
    return this.deps.vpn.connect(profile, this.deps.settings(), locationId, { latency, preferred });
  }

  async disconnect(): Promise<Status> {
    this.turn++;
    this.wanted = null;
    this.clearRetry();
    return this.deps.vpn.disconnect();
  }

  private publish(status: Status): Status {
    this.emit('status', status);
    this.onStatus(status);
    return status;
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private onStatus(status: Status): void {
    if (status.state === 'connected') {
      this.retries = 0;
      this.recovering = false;
    }
    if (status.state !== 'disconnected' || !status.error) return;
    if (status.error === 'connection_lost') this.recovering = true;
    if (!this.recovering || !this.wanted || !this.deps.settings().autoReconnect || this.retries >= retryDelays.length) return;
    const delay = retryDelays[this.retries++];
    const { locationId } = this.wanted;
    this.deps.log('app', `${status.error === 'connection_lost' ? 'the connection dropped' : 'connecting again did not work'}; trying again in ${delay} s`);
    this.clearRetry();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.wanted) void this.connect(locationId, 'retry');
    }, delay * 1000);
  }

  private onAttempt(attempt: AttemptResult): void {
    const network = this.networkAtConnect;
    if (attempt.ok && this.wanted) this.deps.saveKnownGood(network.key, this.wanted.locationId, attempt.link);
    this.deps.record(attempt, network);
  }

  // A new network under a connection: a retry waiting for one goes at once, and a connection still up
  // is checked a moment later (routes settle) and made again if nothing passes through it any more.
  async onNetworkChange(now: NetworkInfo): Promise<void> {
    if (!this.wanted || now.key === '') return;
    const { locationId } = this.wanted;
    this.deps.log('app', `the network changed (${now.kind})`);
    if (this.retryTimer || (this.recovering && this.deps.vpn.status().state === 'disconnected')) {
      this.clearRetry();
      // A new network is a new chance: the retries count from the start on it.
      this.retries = 0;
      void this.connect(locationId, 'network');
      return;
    }
    if (this.deps.vpn.status().state !== 'connected') return;
    const turn = this.turn;
    await this.wait(3000);
    if (turn !== this.turn || !this.wanted || this.deps.vpn.status().state !== 'connected') return;
    if (await this.deps.tunnelWorks()) {
      this.deps.log('app', 'traffic still passes after the network changed');
      return;
    }
    if (turn === this.turn && this.wanted) await this.connect(locationId, 'network');
  }
}
