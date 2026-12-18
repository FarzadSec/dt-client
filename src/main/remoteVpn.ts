import { EventEmitter } from 'node:events';
import net from 'node:net';

import { lineSplitter, type HelperMessage, type HelperMethod } from '../shared/helperProtocol';
import type { AppProfile, Settings, Status } from '../shared/types';
import type { ConnectOptions } from './vpn';

// An error the helper answered with, as opposed to a helper that could not be reached.
class HelperReply extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

// The helper's side of the Vpn class, for Linux and macOS: the same calls and status events.
export class RemoteVpn extends EventEmitter {
  private socket: net.Socket | null = null;
  private connecting: Promise<net.Socket> | null = null;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private nextId = 1;
  private current: Status = { state: 'disconnected' };

  // unreachable: the error code when the helper is not running (its text tells how to start it on that system).
  // key: this user's key to the helper, read again when the helper says it does not know it.
  constructor(
    private readonly socketPath: string,
    private readonly unreachable = 'helper_unreachable',
    private readonly key: () => string = () => '',
  ) {
    super();
  }

  status(): Status {
    return this.current;
  }

  private set(status: Status): Status {
    this.current = status;
    this.emit('status', status);
    return status;
  }

  private open(): Promise<net.Socket> {
    if (this.socket && !this.socket.destroyed) return Promise.resolve(this.socket);
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const socket = net.connect(this.socketPath);
      socket.once('connect', () => {
        this.introduce(socket).then(
          () => {
            this.socket = socket;
            this.connecting = null;
            resolve(socket);
          },
          (err: unknown) => {
            this.connecting = null;
            socket.destroy();
            reject(err);
          },
        );
      });
      socket.once('error', (err) => {
        this.connecting = null;
        reject(err);
      });
      socket.on('data', lineSplitter((line) => this.onMessage(JSON.parse(line) as HelperMessage), () => socket.destroy()));
      socket.on('close', () => {
        this.socket = null;
        for (const p of this.pending.values()) p.reject(new Error('helper_unreachable'));
        this.pending.clear();
      });
    });
    return this.connecting;
  }

  private onMessage(message: HelperMessage): void {
    if ('event' in message) {
      if (message.event === 'live') this.emit('live', message.value);
      else if (message.event === 'attempt') this.emit('attempt', message.value);
      else this.set(message.value);
      return;
    }
    const waiting = this.pending.get(message.id);
    this.pending.delete(message.id);
    if (message.ok) waiting?.resolve(message.value);
    else waiting?.reject(new HelperReply(message.code));
  }

  private send(socket: net.Socket, method: HelperMethod, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  // The helper answers a client only after its key: the second try follows the helper making the key
  // of a user who signed in after it started. A helper that does not ask (older) is used as it is.
  private async introduce(socket: net.Socket): Promise<void> {
    for (let i = 0; i < 2; i++) {
      try {
        await this.send(socket, 'hello', { key: this.key() });
        return;
      } catch (err) {
        if (!(err instanceof HelperReply)) throw err;
        if (err.code !== 'unauthorized') return;
        if (i === 1) throw new HelperReply('helper_unauthorized');
      }
    }
  }

  private async call(method: HelperMethod, params?: unknown): Promise<unknown> {
    return this.send(await this.open(), method, params);
  }

  // Reads the helper's state, so a tunnel left up before the app started shows as connected.
  async sync(): Promise<void> {
    try {
      this.set((await this.call('status')) as Status);
    } catch {
      // The helper is not running; connect will say so.
    }
  }

  async connect(profile: AppProfile, settings: Settings, locationId: number | null, opts: ConnectOptions = {}): Promise<Status> {
    try {
      const params = { profile, settings, locationId, latency: opts.latency ? [...opts.latency] : [], preferred: opts.preferred };
      return this.set((await this.call('connect', params)) as Status);
    } catch (err) {
      // A running helper that refused or failed says why; anything else means it is not there.
      return this.set({ state: 'disconnected', locationId, error: err instanceof HelperReply ? err.code : this.unreachable });
    }
  }

  // Whether the helper answers, for the network check.
  async reachable(): Promise<boolean> {
    try {
      await Promise.race([this.call('hello'), new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000))]);
      return true;
    } catch {
      return false;
    }
  }

  // The helper's log; empty when it cannot be reached (or is older than this request).
  async logs(): Promise<string> {
    try {
      const text = await Promise.race([this.call('logs'), new Promise((r) => setTimeout(() => r(''), 5000))]);
      return typeof text === 'string' ? text : '';
    } catch {
      return '';
    }
  }

  // The locked sites in the hosts file (root's to write); false when the helper could not do it.
  async lockSites(sites: string[], address: string): Promise<boolean> {
    try {
      return (await this.call('lockSites', { sites, address })) === true;
    } catch {
      return false;
    }
  }

  async disconnect(): Promise<Status> {
    try {
      return this.set((await this.call('disconnect')) as Status);
    } catch {
      return this.set({ state: 'disconnected' });
    }
  }
}
