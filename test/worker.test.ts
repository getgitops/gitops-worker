import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiNetworkError } from '../src/api.js';
import { processJob, type JobDeps } from '../src/job.js';
import { MAX_BACKOFF_MS, Worker, backoffDelay, type SleepFn } from '../src/worker.js';
import {
  FakeApi,
  WORKER_TOKEN,
  captureLogger,
  completedScan,
  fakeClone,
  hangingScan,
  makeClaim,
  wait,
  waitFor,
} from './helpers.js';

describe('backoffDelay', () => {
  it('grows exponentially with jitter and never exceeds 30 s', () => {
    expect(backoffDelay(1, 5000, () => 0.5)).toBe(5000);
    expect(backoffDelay(2, 5000, () => 0.5)).toBe(10000);
    expect(backoffDelay(3, 5000, () => 0.5)).toBe(20000);
    expect(backoffDelay(4, 5000, () => 0.5)).toBe(MAX_BACKOFF_MS);
    expect(backoffDelay(50, 5000, () => 0.99)).toBe(MAX_BACKOFF_MS);
    expect(backoffDelay(1, 5000, () => 0)).toBe(2500);
    expect(backoffDelay(1, 5000, () => 1)).toBe(7500);
  });
});

let workdir: string;
beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), 'gw-worker-'));
});
afterEach(() => rm(workdir, { recursive: true, force: true }));

function setup(over: { grace?: number; concurrency?: number; scan?: JobDeps['scan'] } = {}) {
  const api = new FakeApi();
  const { log, lines } = captureLogger();
  const sleeps: number[] = [];
  const sleep: SleepFn = async (ms, signal) => {
    sleeps.push(ms);
    if (signal.aborted) return;
    await Promise.race([
      wait(2),
      new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true })),
    ]);
  };
  const deps: JobDeps = {
    api,
    log,
    clone: fakeClone(),
    scan: over.scan ?? completedScan(),
    config: {
      maxRepoBytes: 1e9,
      jobTimeoutMs: 10_000,
      toolTimeoutMs: 1000,
      workdir,
      workerToken: WORKER_TOKEN,
    },
  };
  const worker = new Worker({
    api,
    log,
    sleep,
    random: () => 0.5,
    config: {
      concurrency: over.concurrency ?? 1,
      pollIntervalMs: 1000,
      shutdownGraceMs: over.grace ?? 1000,
    },
    run: (claim, shutdown, extra) => processJob(deps, claim, shutdown, extra),
  });
  return { api, worker, sleeps, lines };
}

describe('Worker', () => {
  it('backs off with growing delays on 204 and resets after a job', async () => {
    const { api, worker, sleeps } = setup();
    api.claims = [null, null, null, makeClaim()];
    worker.start();
    await waitFor(() => api.calls.some((c) => c.op === 'complete'));
    await waitFor(() => sleeps.length >= 4);
    await worker.stop();
    expect(sleeps.slice(0, 3)).toEqual([1000, 2000, 4000]);
    expect(sleeps[3]).toBe(1000); // reset after the job
  });

  it('keeps going (with backoff) when claim fails', async () => {
    const { api, worker, sleeps, lines } = setup();
    api.claims = [new ApiNetworkError(new Error('down')), makeClaim()];
    worker.start();
    await waitFor(() => api.calls.some((c) => c.op === 'complete'));
    await worker.stop();
    expect(sleeps[0]).toBe(1000);
    expect(lines.some((l) => l.includes('claim failed'))).toBe(true);
  });

  it('readiness follows the API and stopping', async () => {
    const { api, worker } = setup();
    expect(worker.isAlive()).toBe(false);
    api.claims = [new ApiNetworkError(new Error('down'))];
    worker.start();
    await waitFor(() => api.claimCount >= 2);
    expect(worker.isAlive()).toBe(true);
    expect(worker.isReady()).toBe(true); // second claim answered 204
    await worker.stop();
    expect(worker.isReady()).toBe(false);
  });

  it('runs up to `concurrency` jobs at once', async () => {
    let running = 0;
    let peak = 0;
    const { api, worker } = setup({
      concurrency: 3,
      scan: async (req) => {
        running++;
        peak = Math.max(peak, running);
        await wait(40);
        running--;
        return completedScan()(req);
      },
    });
    api.claims = [
      makeClaim({ id: '00000000-0000-0000-0000-000000000001' }),
      makeClaim({ id: '00000000-0000-0000-0000-000000000002' }),
      makeClaim({ id: '00000000-0000-0000-0000-000000000003' }),
    ];
    worker.start();
    await waitFor(() => api.calls.filter((c) => c.op === 'complete').length === 3);
    await worker.stop();
    expect(peak).toBe(3);
  });

  it('graceful shutdown: waits for a job that finishes within the grace period', async () => {
    const { api, worker } = setup({
      grace: 2000,
      scan: async (req) => {
        await wait(60);
        return completedScan()(req);
      },
    });
    api.claims = [makeClaim()];
    worker.start();
    await waitFor(() => worker.active === 1);
    await worker.stop();
    expect(api.ops().at(-1)).toBe('complete');
    expect(api.fails()).toEqual([]);
    expect(api.claimCount).toBeLessThanOrEqual(2); // stopped asking
  });

  it('shutdown past the grace period fails the job with worker_shutdown (retryable)', async () => {
    let started = false;
    const { api, worker } = setup({ grace: 30, scan: hangingScan(() => (started = true)) });
    api.claims = [makeClaim()];
    worker.start();
    await waitFor(() => started);
    await worker.stop();
    expect(api.fails()).toEqual([{ code: 'worker_shutdown', retryable: true }]);
    expect(worker.active).toBe(0);
    expect(await readdir(workdir)).toEqual([]);
  });
});
