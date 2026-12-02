import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ApiClient, ClaimResponse, ClaimedJob, FailBody, ResultBody } from '../src/api.js';
import type { CloneFn } from '../src/git.js';
import { createLogger, type Logger } from '../src/log.js';
import type { ScanFn, ScanToolResult } from '../src/scanner.js';

export const SECRET_TOKEN = 'ghs_SuperSecretInstallationToken123456';
export const WORKER_TOKEN = 'worker-shared-secret-xyz';
export const SHA = 'a'.repeat(40);

export type Call =
  | { op: 'token' }
  | { op: 'heartbeat' }
  | { op: 'result'; body: ResultBody }
  | { op: 'complete' }
  | { op: 'fail'; body: FailBody };

/** In-memory GitOps: records calls, each method can be replaced to inject failures. */
export class FakeApi implements ApiClient {
  calls: Call[] = [];
  claims: Array<ClaimResponse | null | Error> = [];
  claimCount = 0;
  onToken: () => Promise<string> = async () => SECRET_TOKEN;
  onHeartbeat: () => Promise<void> = async () => {};
  onResult: (body: ResultBody) => Promise<void> = async () => {};
  onComplete: () => Promise<void> = async () => {};
  onFail: (body: FailBody) => Promise<void> = async () => {};

  async claim(): Promise<ClaimResponse | null> {
    this.claimCount++;
    const next = this.claims.shift();
    if (next instanceof Error) throw next;
    return next ?? null;
  }
  async heartbeat(): Promise<void> {
    this.calls.push({ op: 'heartbeat' });
    await this.onHeartbeat();
  }
  async token(): Promise<string> {
    this.calls.push({ op: 'token' });
    return this.onToken();
  }
  async result(_id: string, body: ResultBody): Promise<void> {
    this.calls.push({ op: 'result', body });
    await this.onResult(body);
  }
  async complete(): Promise<void> {
    this.calls.push({ op: 'complete' });
    await this.onComplete();
  }
  async fail(_id: string, body: FailBody): Promise<void> {
    this.calls.push({ op: 'fail', body });
    await this.onFail(body);
  }
  ops(): string[] {
    return this.calls.filter((c) => c.op !== 'heartbeat').map((c) => c.op);
  }
  results(): ResultBody[] {
    return this.calls.flatMap((c) => (c.op === 'result' ? [c.body] : []));
  }
  fails(): FailBody[] {
    return this.calls.flatMap((c) => (c.op === 'fail' ? [c.body] : []));
  }
}

export function makeClaim(job: Partial<ClaimedJob> = {}, heartbeatSeconds = 30): ClaimResponse {
  return {
    job: {
      id: '11111111-2222-3333-4444-555555555555',
      provider: 'github',
      ref: 'main',
      sha: SHA,
      tools: ['trivy', 'syft', 'gitleaks'],
      trigger: 'push',
      attempt: 1,
      analysisIds: { trivy: 'a1', syft: 'a2', gitleaks: 'a3' },
      repository: {
        fullName: 'acme/api',
        cloneUrl: 'https://github.com/acme/api.git',
        defaultBranch: 'main',
      },
      ...job,
    },
    leaseSeconds: 120,
    heartbeatSeconds,
  };
}

export function captureLogger(): { log: Logger; lines: string[] } {
  const lines: string[] = [];
  return { log: createLogger('debug', (l) => lines.push(l)), lines };
}

export interface CloneCalls {
  params: Parameters<CloneFn>[0][];
}

/** A clone that just writes a file in the workspace. */
export function fakeClone(
  calls: CloneCalls = { params: [] },
  commit = SHA,
  sizeBytes = 1234,
): CloneFn {
  return async (params) => {
    calls.params.push(params);
    const dir = join(params.workspace, 'repo');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), '{}');
    return { dir, commit, sizeBytes };
  };
}

export function completedScan(): ScanFn {
  return async (req) =>
    req.tools.map((tool): ScanToolResult => ({
      tool,
      status: 'completed',
      result:
        tool === 'trivy'
          ? { Results: [{ Vulnerabilities: [{}, {}] }, { Vulnerabilities: [{}] }] }
          : tool === 'syft'
            ? { components: [{}, {}, {}, {}] }
            : [{ RuleID: 'x' }],
      durationMs: 5,
    }));
}

/** Scan that never ends until aborted, then fails like the real scanner does. */
export function hangingScan(started?: () => void): ScanFn {
  return (req) =>
    new Promise((resolve) => {
      started?.();
      req.signal.addEventListener(
        'abort',
        () =>
          resolve(
            req.tools.map((tool) => ({ tool, status: 'failed', error: 'aborted', durationMs: 1 })),
          ),
        { once: true },
      );
    });
}

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out');
    await wait(5);
  }
}
