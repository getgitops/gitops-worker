import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ApiError, ApiNetworkError, LeaseLostError } from '../src/api.js';
import { RepoTooLargeError } from '../src/errors.js';
import { processJob, type JobDeps } from '../src/job.js';
import {
  FakeApi,
  SECRET_TOKEN,
  SHA,
  WORKER_TOKEN,
  captureLogger,
  completedScan,
  fakeClone,
  hangingScan,
  makeClaim,
  waitFor,
  type CloneCalls,
} from './helpers.js';

let workdir: string;
let api: FakeApi;
let logs: ReturnType<typeof captureLogger>;
let cloneCalls: CloneCalls;
const never = new AbortController().signal;

function deps(over: Partial<JobDeps> = {}): JobDeps {
  return {
    api,
    log: logs.log,
    clone: fakeClone(cloneCalls),
    scan: completedScan(),
    config: {
      maxRepoBytes: 500 * 1024 * 1024,
      jobTimeoutMs: 5000,
      toolTimeoutMs: 1000,
      workdir,
      workerToken: WORKER_TOKEN,
    },
    ...over,
  };
}

beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), 'gw-test-'));
  api = new FakeApi();
  logs = captureLogger();
  cloneCalls = { params: [] };
});
afterEach(() => rm(workdir, { recursive: true, force: true }));

const lastJobLog = () =>
  JSON.parse(logs.lines.filter((l) => l.includes('"job finished"')).at(-1) as string);

describe('processJob', () => {
  it('happy path: token, one result per tool, complete; workspace removed', async () => {
    const out = await processJob(deps(), makeClaim(), never, { slot: 1, claimMs: 7 });
    expect(out.status).toBe('completed');
    expect(api.ops()).toEqual(['token', 'result', 'result', 'result', 'complete']);
    expect(api.results().map((r) => [r.tool, r.status])).toEqual([
      ['trivy', 'completed'],
      ['syft', 'completed'],
      ['gitleaks', 'completed'],
    ]);
    // clone got the token and the job's ref/sha
    expect(cloneCalls.params[0]).toMatchObject({
      cloneUrl: 'https://github.com/acme/api.git',
      ref: 'main',
      sha: SHA,
      token: SECRET_TOKEN,
    });
    expect(await readdir(workdir)).toEqual([]);
    const line = lastJobLog();
    expect(line).toMatchObject({
      outcome: 'completed',
      jobId: makeClaim().job.id,
      repository: 'acme/api',
      repoSizeBytes: 1234,
      findings: { trivy: 3, syft: 4, gitleaks: 1 },
    });
    expect(Object.keys(line.phases).sort()).toEqual(
      ['claimMs', 'cloneMs', 'scanMs', 'tokenMs', 'uploadMs'].sort(),
    );
  });

  it('runs the scan with redact, the tool timeout and the job signal', async () => {
    let seen: Parameters<JobDeps['scan']>[0] | undefined;
    await processJob(
      deps({
        scan: async (req) => {
          seen = req;
          return completedScan()(req);
        },
      }),
      makeClaim(),
      never,
    );
    expect(seen).toMatchObject({
      redact: true,
      timeoutMs: 1000,
      tools: ['trivy', 'syft', 'gitleaks'],
    });
    expect(seen?.path.endsWith('/repo')).toBe(true);
  });

  it('sha null: the resolved HEAD goes out as commit in the first result', async () => {
    const head = 'b'.repeat(40);
    await processJob(deps({ clone: fakeClone(cloneCalls, head) }), makeClaim({ sha: null }), never);
    expect(cloneCalls.params[0]?.sha).toBeNull();
    const [first, second] = api.results();
    expect(first).toMatchObject({ commit: head });
    expect(second).not.toHaveProperty('commit');
    expect(lastJobLog().commit).toBe(head);
  });

  it('sends failed tools as failed with a short error and still completes', async () => {
    const long = `boom ${'x'.repeat(500)}`;
    await processJob(
      deps({
        scan: async () => [
          { tool: 'trivy', status: 'failed', error: long, durationMs: 1 },
          { tool: 'syft', status: 'completed', result: { components: [] }, durationMs: 1 },
        ],
      }),
      makeClaim({ tools: ['trivy', 'syft'] }),
      never,
    );
    const [trivy] = api.results();
    expect(trivy).toMatchObject({ tool: 'trivy', status: 'failed' });
    expect((trivy as { error: string }).error.length).toBe(200);
    expect(api.ops().at(-1)).toBe('complete');
    expect(lastJobLog().tools).toEqual({ trivy: 'failed', syft: 'completed' });
  });

  it('ignores already_reported on a retried result', async () => {
    let n = 0;
    api.onResult = async () => {
      if (n++ === 0) throw new ApiError(409, 'already_reported');
    };
    const out = await processJob(deps(), makeClaim(), never);
    expect(out.status).toBe('completed');
    expect(api.ops().at(-1)).toBe('complete');
  });

  it('lease_lost on heartbeat aborts the job and sends nothing else', async () => {
    let started = false;
    api.onHeartbeat = async () => {
      throw new LeaseLostError();
    };
    const out = await processJob(
      deps({ scan: hangingScan(() => (started = true)) }),
      makeClaim({}, 0.02),
      never,
    );
    expect(started).toBe(true);
    expect(out).toEqual({ status: 'lease_lost', code: 'lease_lost' });
    expect(api.ops()).toEqual(['token']); // no result, complete or fail
    expect(await readdir(workdir)).toEqual([]);
    expect(lastJobLog().outcome).toBe('lease_lost');
  });

  it('lease_lost on a result stops the remaining uploads', async () => {
    api.onResult = async () => {
      throw new LeaseLostError();
    };
    const out = await processJob(deps(), makeClaim(), never);
    expect(out.status).toBe('lease_lost');
    expect(api.ops()).toEqual(['token', 'result']);
  });

  it('repo_too_large fails without retry and cleans up', async () => {
    const out = await processJob(
      deps({
        clone: async () => {
          throw new RepoTooLargeError(2_000_000_000, 500 * 1024 * 1024);
        },
      }),
      makeClaim(),
      never,
    );
    expect(out).toEqual({ status: 'failed', code: 'repo_too_large' });
    expect(api.fails()).toEqual([{ code: 'repo_too_large', retryable: false }]);
    expect(api.ops()).toEqual(['token', 'fail']);
    expect(await readdir(workdir)).toEqual([]);
  });

  it('removes the workspace when the scan blows up', async () => {
    const created: string[] = [];
    const out = await processJob(
      deps({
        scan: async (req) => {
          created.push(req.path);
          throw new Error('kaboom');
        },
      }),
      makeClaim(),
      never,
    );
    expect(out).toEqual({ status: 'failed', code: 'worker_error' });
    expect(api.fails()).toEqual([{ code: 'worker_error', retryable: true }]);
    expect(existsSync(created[0] as string)).toBe(false);
    expect(await readdir(workdir)).toEqual([]);
  });

  it('job timeout: job_timeout, not retryable', async () => {
    const out = await processJob(
      deps({
        scan: hangingScan(),
        config: { ...deps().config, jobTimeoutMs: 40 },
      }),
      makeClaim(),
      never,
    );
    expect(out.code).toBe('job_timeout');
    expect(api.fails()).toEqual([{ code: 'job_timeout', retryable: false }]);
  });

  it('shutdown abort: worker_shutdown, retryable', async () => {
    const shutdown = new AbortController();
    const p = processJob(
      deps({ scan: hangingScan(() => setTimeout(() => shutdown.abort(), 10)) }),
      makeClaim(),
      shutdown.signal,
    );
    const out = await p;
    expect(out.code).toBe('worker_shutdown');
    expect(api.fails()).toEqual([{ code: 'worker_shutdown', retryable: true }]);
    expect(await readdir(workdir)).toEqual([]);
  });

  it('token 502 is retryable, 409 repository_unavailable and 422 are not', async () => {
    const cases: Array<[ApiError | ApiNetworkError, string, boolean]> = [
      [new ApiError(502, 'provider_unavailable', 'rate_limited'), 'provider_unavailable', true],
      [new ApiError(409, 'repository_unavailable'), 'repository_unavailable', false],
      [new ApiError(422, 'provider_refused'), 'provider_refused', false],
      [new ApiNetworkError(new Error('down')), 'network', true],
    ];
    for (const [error, code, retryable] of cases) {
      api = new FakeApi();
      api.onToken = async () => {
        throw error;
      };
      await processJob(deps(), makeClaim(), never);
      expect(api.fails()).toEqual([{ code, retryable }]);
    }
  });

  it('keeps heartbeating while the job runs', async () => {
    await processJob(
      deps({
        scan: async (req) => {
          await new Promise((r) => setTimeout(r, 80));
          return completedScan()(req);
        },
      }),
      makeClaim({}, 0.02),
      never,
    );
    await waitFor(() => api.calls.filter((c) => c.op === 'heartbeat').length >= 2);
  });

  it('never logs tokens, even when errors carry them', async () => {
    await processJob(
      deps({
        scan: async () => {
          throw new Error(
            `failed https://x-access-token:${SECRET_TOKEN}@github.com/a/b ${WORKER_TOKEN}`,
          );
        },
      }),
      makeClaim(),
      never,
    );
    await processJob(
      deps({
        scan: async (req) => [
          {
            tool: req.tools[0] as string,
            status: 'failed',
            error: `leaked ${SECRET_TOKEN}`,
            durationMs: 1,
          },
        ],
      }),
      makeClaim({ tools: ['trivy'] }),
      never,
    );
    const all = logs.lines.join('\n');
    expect(all).not.toContain(SECRET_TOKEN);
    expect(all).not.toContain(WORKER_TOKEN);
    expect(JSON.stringify(api.results())).not.toContain(SECRET_TOKEN);
    expect(all).toContain('job finished');
  });
});
