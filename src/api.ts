import { VERSION } from './version.js';

export type ScanToolName = 'trivy' | 'syft' | 'gitleaks';

export interface ClaimedJob {
  id: string;
  provider: string;
  ref: string;
  sha: string | null;
  tools: ScanToolName[];
  trigger: string;
  attempt: number;
  analysisIds: Record<string, string>;
  repository: { fullName: string; cloneUrl: string; defaultBranch: string };
}

export interface ClaimResponse {
  job: ClaimedJob;
  leaseSeconds: number;
  heartbeatSeconds: number;
}

export type ResultBody =
  | { tool: string; status: 'completed'; result: unknown; commit?: string }
  | { tool: string; status: 'failed'; error: string; commit?: string };

export interface FailBody {
  code: string;
  retryable: boolean;
}

/** What the worker needs from GitOps. Implemented over HTTP and faked in tests. */
export interface ApiClient {
  claim(): Promise<ClaimResponse | null>;
  heartbeat(jobId: string): Promise<void>;
  token(jobId: string): Promise<string>;
  result(jobId: string, body: ResultBody): Promise<void>;
  complete(jobId: string): Promise<void>;
  fail(jobId: string, body: FailBody): Promise<void>;
}

/** The API answered with an error status. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** `error` field of the body, if any. */
    readonly code?: string,
    readonly detail?: string,
  ) {
    super(`GitOps API answered ${status}${code ? ` ${code}` : ''}${detail ? ` (${detail})` : ''}`);
    this.name = 'ApiError';
  }
}

/** The request never got an answer (DNS, connection, timeout). */
export class ApiNetworkError extends Error {
  constructor(cause: unknown) {
    super(`GitOps API unreachable: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'ApiNetworkError';
  }
}

/** 409 lease_lost: the job is not ours any more. */
export class LeaseLostError extends Error {
  constructor() {
    super('lease_lost');
    this.name = 'LeaseLostError';
  }
}

export interface HttpApiOptions {
  baseUrl: string;
  workerToken: string;
  workerId: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Total attempts for calls that are retried on network errors and 5xx. */
  attempts?: number;
  retryBaseMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const BASE = '/api/internal/analysis-jobs';

export function isTransient(error: unknown): boolean {
  return error instanceof ApiNetworkError || (error instanceof ApiError && error.status >= 500);
}

export class HttpApiClient implements ApiClient {
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly attempts: number;
  private readonly retryBaseMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: HttpApiOptions) {
    this.fetchFn = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.attempts = opts.attempts ?? 3;
    this.retryBaseMs = opts.retryBaseMs ?? 500;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async claim(): Promise<ClaimResponse | null> {
    const res = await this.once(`${BASE}/claim`, {});
    if (res.status === 204) return null;
    return (await res.json()) as ClaimResponse;
  }

  async heartbeat(jobId: string): Promise<void> {
    await this.once(`${BASE}/${jobId}/heartbeat`);
  }

  async token(jobId: string): Promise<string> {
    const res = await this.retrying(`${BASE}/${jobId}/token`);
    const body = (await res.json()) as { token?: unknown };
    if (typeof body.token !== 'string' || !body.token)
      throw new ApiError(502, 'invalid_token_response');
    return body.token;
  }

  async result(jobId: string, body: ResultBody): Promise<void> {
    await this.retrying(`${BASE}/${jobId}/result`, body);
  }

  async complete(jobId: string): Promise<void> {
    await this.retrying(`${BASE}/${jobId}/complete`);
  }

  async fail(jobId: string, body: FailBody): Promise<void> {
    await this.retrying(`${BASE}/${jobId}/fail`, body);
  }

  private async retrying(path: string, body?: unknown): Promise<Response> {
    let last: unknown;
    for (let attempt = 1; attempt <= this.attempts; attempt++) {
      try {
        return await this.once(path, body);
      } catch (error) {
        last = error;
        if (!isTransient(error) || attempt === this.attempts) break;
        const delay = this.retryBaseMs * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5);
        await this.sleep(delay);
      }
    }
    throw last;
  }

  private async once(path: string, body?: unknown): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchFn(this.opts.baseUrl + path, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.opts.workerToken}`,
          'X-Worker-Id': this.opts.workerId,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': `gitops-worker/${VERSION}`,
        },
        body: body === undefined ? '{}' : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (error) {
      throw new ApiNetworkError(error);
    }
    if (res.ok) return res;
    let code: string | undefined;
    let detail: string | undefined;
    try {
      const data = (await res.json()) as { error?: unknown; detail?: unknown };
      if (typeof data.error === 'string') code = data.error;
      if (typeof data.detail === 'string') detail = data.detail;
    } catch {
      // body is not JSON; the status is enough
    }
    if (res.status === 409 && code === 'lease_lost') throw new LeaseLostError();
    throw new ApiError(res.status, code, detail);
  }
}
