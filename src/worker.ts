import { ApiError, type ApiClient, type ClaimResponse } from './api.js';
import type { Config } from './config.js';
import type { JobOutcome } from './job.js';
import type { Logger } from './log.js';

export const MAX_BACKOFF_MS = 30_000;
/** After the grace period, how long we still wait for aborted jobs to report `worker_shutdown`. */
const FORCE_WAIT_MS = 15_000;

/**
 * Wait before asking again after `emptyCount` consecutive empty (or failed) claims: exponential
 * from the poll interval, with ±50% jitter, never more than 30 s.
 */
export function backoffDelay(
  emptyCount: number,
  baseMs: number,
  random: () => number = Math.random,
  maxMs = MAX_BACKOFF_MS,
): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, emptyCount - 1));
  return Math.min(maxMs, Math.round(exp * (0.5 + random())));
}

export type SleepFn = (ms: number, signal: AbortSignal) => Promise<void>;

const defaultSleep: SleepFn = (ms, signal) =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

export interface WorkerDeps {
  api: ApiClient;
  log: Logger;
  config: Pick<Config, 'concurrency' | 'pollIntervalMs' | 'shutdownGraceMs'>;
  /** Processes a claimed job; `shutdown` fires when the grace period is over. */
  run: (
    claim: ClaimResponse,
    shutdown: AbortSignal,
    extra: { slot: number; claimMs: number },
  ) => Promise<JobOutcome>;
  sleep?: SleepFn;
  random?: () => number;
}

export class Worker {
  private readonly stopController = new AbortController();
  private readonly forceController = new AbortController();
  private slots: Promise<void>[] = [];
  private started = false;
  private apiOk: boolean | undefined;
  private activeJobs = 0;
  private readonly sleep: SleepFn;
  private readonly random: () => number;

  constructor(private readonly deps: WorkerDeps) {
    this.sleep = deps.sleep ?? defaultSleep;
    this.random = deps.random ?? Math.random;
  }

  get stopping(): boolean {
    return this.stopController.signal.aborted;
  }

  get active(): number {
    return this.activeJobs;
  }

  /** The slot loops are running. */
  isAlive(): boolean {
    return this.started;
  }

  /** Accepting work and GitOps answers. */
  isReady(): boolean {
    return this.started && !this.stopping && this.apiOk !== false;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    for (let slot = 1; slot <= this.deps.config.concurrency; slot++) {
      this.slots.push(this.loop(slot));
    }
  }

  /**
   * Graceful stop: no more claims, running jobs get `shutdownGraceMs` to finish; the rest are
   * aborted and failed with `worker_shutdown` (retryable) so they go back to the queue.
   */
  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopController.abort();
    const { log, config } = this.deps;
    log.info('shutting down', { tools: { activeJobs: String(this.activeJobs) } });
    const all = Promise.all(this.slots).then(() => 'done' as const);
    const wait = (ms: number) =>
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), ms).unref());
    if ((await Promise.race([all, wait(config.shutdownGraceMs)])) === 'done') return;
    log.warn('grace period over, aborting running jobs', {
      tools: { activeJobs: String(this.activeJobs) },
    });
    this.forceController.abort();
    await Promise.race([all, wait(FORCE_WAIT_MS)]);
  }

  private async loop(slot: number): Promise<void> {
    const { api, log, config, run } = this.deps;
    let idle = 0;
    while (!this.stopping) {
      const t = Date.now();
      let claim: ClaimResponse | null;
      try {
        claim = await api.claim();
        this.apiOk = true;
      } catch (error) {
        this.apiOk = false;
        idle++;
        log.warn('claim failed', {
          slot,
          ...(error instanceof ApiError ? { apiStatus: error.status } : {}),
          error: error instanceof Error ? error.message.slice(0, 200) : 'unknown',
        });
        await this.sleep(
          backoffDelay(idle, config.pollIntervalMs, this.random),
          this.stopController.signal,
        );
        continue;
      }
      if (!claim) {
        idle++;
        await this.sleep(
          backoffDelay(idle, config.pollIntervalMs, this.random),
          this.stopController.signal,
        );
        continue;
      }
      idle = 0;
      this.activeJobs++;
      try {
        await run(claim, this.forceController.signal, { slot, claimMs: Date.now() - t });
      } catch (error) {
        // processJob never rejects; this is a bug guard so the slot survives
        log.error('unexpected error in job', {
          slot,
          jobId: claim.job.id,
          error: error instanceof Error ? error.message.slice(0, 200) : 'unknown',
        });
      } finally {
        this.activeJobs--;
      }
    }
  }
}
