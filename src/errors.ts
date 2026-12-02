import { ApiError, ApiNetworkError, LeaseLostError } from './api.js';

/** A failure we know how to report to GitOps with `fail`. */
export class JobError extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'JobError';
  }
}

export class RepoTooLargeError extends JobError {
  constructor(
    readonly sizeBytes: number,
    readonly limitBytes: number,
  ) {
    super('repo_too_large', false, `repository exceeds ${limitBytes} bytes`);
    this.name = 'RepoTooLargeError';
  }
}

export interface Classified {
  code: string;
  retryable: boolean;
  /** The lease is gone: GitOps already knows, do not call `fail`. */
  leaseLost?: boolean;
}

/** Maps any error thrown while processing a job to the `fail` payload. */
export function classifyError(error: unknown): Classified {
  if (error instanceof JobError) return { code: error.code, retryable: error.retryable };
  if (error instanceof LeaseLostError)
    return { code: 'lease_lost', retryable: false, leaseLost: true };
  if (error instanceof ApiNetworkError) return { code: 'network', retryable: true };
  if (error instanceof ApiError) {
    if (error.status === 409 && error.code === 'repository_unavailable') {
      return { code: 'repository_unavailable', retryable: false };
    }
    if (error.status === 422) return { code: 'provider_refused', retryable: false };
    if (error.status === 502) return { code: 'provider_unavailable', retryable: true };
    if (error.status >= 500) return { code: 'network', retryable: true };
  }
  return { code: 'worker_error', retryable: true };
}

/** Classifies the stderr of a failed `git clone`/`git fetch`. */
export function classifyGitFailure(stderr: string, phase: 'clone' | 'checkout'): JobError {
  const s = stderr.toLowerCase();
  const refMissing =
    (s.includes('remote branch') && s.includes('not found')) ||
    s.includes("couldn't find remote ref") ||
    s.includes('not our ref') ||
    s.includes('unadvertised object') ||
    s.includes('reference is not a tree') ||
    s.includes('invalid reference') ||
    s.includes('unknown revision') ||
    s.includes('did not match any') ||
    s.includes('bad object') ||
    s.includes('not a valid object');
  if (refMissing) return new JobError('ref_not_found', false);
  const code = phase === 'clone' ? 'clone_failed' : 'checkout_failed';
  const permanent =
    s.includes('repository not found') ||
    s.includes('authentication failed') ||
    s.includes('invalid username or password') ||
    s.includes('permission denied') ||
    s.includes('access denied') ||
    s.includes('error: 401') ||
    s.includes('error: 403') ||
    s.includes('error: 404');
  // Network and unknown failures are retried by GitOps (max 3 attempts); permanent ones are not.
  return new JobError(code, !permanent);
}
