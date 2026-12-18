import { ApiError, type StatEvent } from './api';

// Connect results waiting to go to the panel: sent in batches every few minutes, kept (the newest
// maxKept) while the panel cannot be reached, dropped when it does not take them.
export class StatsQueue {
  private events: StatEvent[] = [];
  private sending = false;

  constructor(
    private readonly send: (batch: StatEvent[]) => Promise<void>,
    private readonly maxKept = 300,
    readonly batchSize = 100,
  ) {}

  get size(): number {
    return this.events.length;
  }

  add(event: StatEvent): void {
    this.events.push(event);
    if (this.events.length > this.maxKept) this.events.splice(0, this.events.length - this.maxKept);
  }

  clear(): void {
    this.events = [];
  }

  async flush(): Promise<void> {
    if (this.sending || this.events.length === 0) return;
    this.sending = true;
    const batch = this.events.splice(0, this.batchSize);
    try {
      await this.send(batch);
    } catch (err) {
      // A panel without the stats (or with them off) would refuse them again; anything else is retried.
      if (!(err instanceof ApiError && (err.code === 'stats_unsupported' || err.code === 'bad_request'))) {
        this.events = [...batch, ...this.events].slice(-this.maxKept);
      }
    } finally {
      this.sending = false;
    }
  }
}
