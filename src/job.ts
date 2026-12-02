import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ApiError,
  LeaseLostError,
  type ApiClient,
  type ClaimResponse,
  type ResultBody,
} from './api.js';
import type { Config } from './config.js';
import { classifyError } from './errors.js';
import type { CloneFn } from './git.js';
import { scrub, type Logger, type PhaseDurations } from './log.js';
import type { ScanFn, ScanToolResult } from './scanner.js';

export type AbortReason = 'lease_lost' | 'job_timeout' | 'worker_shutdown';

export interface JobDeps {
  api: ApiClient;
  clone: CloneFn;
  scan: ScanFn;
  log: Logger;
  config: Pick<
    Config,
    'maxRepoBytes' | 'jobTimeoutMs' | 'toolTimeoutMs' | 'workdir' | 'workerToken'
  >;
}

export interface JobOutcome {
  status: 'completed' | 'failed' | 'lease_lost';
  code?: string;
}

class AbortedError extends Error {
  constructor(readonly reason: AbortReason) {
    super(reason);
    this.name = 'AbortedError';
  }
}

const ERROR_MAX = 200;

/** Number of findings in the raw output of a tool, when it is cheap to tell. */
export function countFindings(tool: string, result: unknown): number | undefined {
  try {
    if (tool === 'trivy') {
      const results =
        (result as { Results?: Array<{ Vulnerabilities?: unknown[] }> }).Results ?? [];
      return results.reduce((n, r) => n + (r.Vulnerabilities?.length ?? 0), 0);
    }
    if (tool === 'syft') return (result as { components?: unknown[] }).components?.length ?? 0;
    if (tool === 'gitleaks') {
      if (Array.isArray(result)) return result.length;
      const findings = (result as { Findings?: unknown[] }).Findings;
      return Array.isArray(findings) ? findings.length : undefined;
    }
  } catch {
    // unexpected shape: no count
  }
  return undefined;
}

/**
 * Runs one claimed job from token to complete/fail. Always cleans its workspace. Resolves with the
 * outcome; never rejects.
 *
 * @param shutdown fires when the shutdown grace period is over: the job is aborted and failed
 *   with `worker_shutdown` (retryable).
 */
export async function processJob(
  deps: JobDeps,
  claim: ClaimResponse,
  shutdown: AbortSignal,
  extra: { slot?: number; claimMs?: number } = {},
): Promise<JobOutcome> {
  const { api, log, config } = deps;
  const { job } = claim;
  const started = Date.now();
  const phases: PhaseDurations = {};
  if (extra.claimMs !== undefined) phases.claimMs = extra.claimMs;
  const secrets: string[] = [config.workerToken];
  const workspace = join(config.workdir, `${job.id}-${randomBytes(6).toString('hex')}`);

  const controller = new AbortController();
  let reason: AbortReason | undefined;
  const abort = (r: AbortReason) => {
    if (reason) return;
    reason = r;
    controller.abort();
  };
  const checkActive = () => {
    if (reason) throw new AbortedError(reason);
  };

  const timeout = setTimeout(() => abort('job_timeout'), config.jobTimeoutMs);
  const onShutdown = () => abort('worker_shutdown');
  if (shutdown.aborted) onShutdown();
  else shutdown.addEventListener('abort', onShutdown, { once: true });

  let beating = false;
  const heartbeat = setInterval(
    () => {
      if (beating || reason) return;
      beating = true;
      api
        .heartbeat(job.id)
        .catch((error: unknown) => {
          if (error instanceof LeaseLostError) abort('lease_lost');
          else log.warn('heartbeat failed', { jobId: job.id, error: shortError(error, secrets) });
        })
        .finally(() => {
          beating = false;
        });
    },
    Math.max(10, claim.heartbeatSeconds * 1000),
  );

  const fields: {
    commit?: string;
    repoSizeBytes?: number;
    findings: Record<string, number>;
    tools: Record<string, string>;
  } = { findings: {}, tools: {} };
  let outcome: JobOutcome = { status: 'completed' };
  let errorText: string | undefined;
  let retryable: boolean | undefined;

  try {
    // token
    let t = Date.now();
    const token = await api.token(job.id);
    secrets.push(token);
    phases.tokenMs = Date.now() - t;
    checkActive();

    // clone
    t = Date.now();
    const cloned = await deps.clone({
      cloneUrl: job.repository.cloneUrl,
      ref: job.ref,
      sha: job.sha,
      workspace,
      token,
      signal: controller.signal,
      maxBytes: config.maxRepoBytes,
    });
    phases.cloneMs = Date.now() - t;
    fields.commit = cloned.commit;
    fields.repoSizeBytes = cloned.sizeBytes;
    checkActive();

    // scan
    t = Date.now();
    const results = await deps.scan({
      path: cloned.dir,
      tools: job.tools,
      timeoutMs: config.toolTimeoutMs,
      signal: controller.signal,
      redact: true,
      logger: {
        info: (msg) => log.debug(scrub(msg, secrets), { jobId: job.id }),
        error: (msg) => log.debug(scrub(msg, secrets), { jobId: job.id }),
      },
    });
    phases.scanMs = Date.now() - t;
    checkActive();

    // upload
    t = Date.now();
    let first = true;
    for (const r of results) {
      checkActive();
      const body = toResultBody(r, first ? cloned.commit : undefined, workspace, secrets);
      first = false;
      try {
        await api.result(job.id, body);
      } catch (error) {
        // a retry after a lost response finds the result already stored
        if (!(
          error instanceof ApiError &&
          error.status === 409 &&
          error.code === 'already_reported'
        )) {
          throw error;
        }
      }
      fields.tools[r.tool] = r.status;
      if (r.status === 'completed') {
        const n = countFindings(r.tool, r.result);
        if (n !== undefined) fields.findings[r.tool] = n;
      }
    }
    checkActive();
    await api.complete(job.id);
    phases.uploadMs = Date.now() - t;
  } catch (error) {
    const classified = reason
      ? {
          code: reason,
          retryable: reason === 'worker_shutdown',
          leaseLost: reason === 'lease_lost',
        }
      : classifyError(error);
    if (classified.leaseLost) {
      outcome = { status: 'lease_lost', code: 'lease_lost' };
    } else {
      outcome = { status: 'failed', code: classified.code };
      retryable = classified.retryable;
      if (classified.code === 'worker_error') errorText = shortError(error, secrets);
      try {
        await api.fail(job.id, { code: classified.code, retryable: classified.retryable });
      } catch (failError) {
        if (!(failError instanceof LeaseLostError)) {
          log.error('could not report failure', {
            jobId: job.id,
            code: classified.code,
            error: shortError(failError, secrets),
          });
        }
      }
    }
  } finally {
    clearTimeout(timeout);
    clearInterval(heartbeat);
    shutdown.removeEventListener('abort', onShutdown);
    await rm(workspace, { recursive: true, force: true }).catch((error: unknown) => {
      log.warn('could not remove workspace', { jobId: job.id, error: shortError(error, secrets) });
    });
  }

  const level = outcome.status === 'completed' ? 'info' : 'warn';
  log[level]('job finished', {
    jobId: job.id,
    ...(extra.slot !== undefined ? { slot: extra.slot } : {}),
    repository: job.repository.fullName,
    ref: job.ref,
    ...(fields.commit ? { commit: fields.commit } : {}),
    attempt: job.attempt,
    trigger: job.trigger,
    outcome: outcome.status,
    ...(outcome.code ? { code: outcome.code } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
    durationMs: Date.now() - started,
    phases,
    ...(fields.repoSizeBytes !== undefined ? { repoSizeBytes: fields.repoSizeBytes } : {}),
    findings: fields.findings,
    tools: fields.tools,
    ...(errorText ? { error: errorText } : {}),
  });
  return outcome;
}

function toResultBody(
  r: ScanToolResult,
  commit: string | undefined,
  workspace: string,
  secrets: string[],
): ResultBody {
  const withCommit = commit ? { commit } : {};
  if (r.status === 'completed') {
    return { tool: r.tool, status: 'completed', result: r.result, ...withCommit };
  }
  const error = scrub(r.error.split(workspace).join('<workspace>'), secrets)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, ERROR_MAX);
  return { tool: r.tool, status: 'failed', error: error || 'failed', ...withCommit };
}

function shortError(error: unknown, secrets: string[]): string {
  const message = error instanceof Error ? error.message : String(error);
  return scrub(message, secrets).slice(0, ERROR_MAX);
}
