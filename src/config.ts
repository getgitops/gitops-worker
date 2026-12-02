import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export const WORKER_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,64}$/;

export interface Config {
  apiUrl: string;
  workerToken: string;
  workerId: string;
  concurrency: number;
  maxRepoBytes: number;
  jobTimeoutMs: number;
  toolTimeoutMs: number;
  workdir: string;
  pollIntervalMs: number;
  shutdownGraceMs: number;
  port: number;
  logLevel: LogLevel;
}

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`Invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

const positiveInt = z.coerce.number().int().positive();

const schema = z.object({
  GITOPS_API_URL: z
    .string({ error: 'is required' })
    .refine((v) => {
      try {
        const u = new URL(v);
        return u.protocol === 'http:' || u.protocol === 'https:';
      } catch {
        return false;
      }
    }, 'must be a valid http(s) URL')
    .transform((v) => v.replace(/\/+$/, '')),
  ANALYSIS_WORKER_TOKEN: z.string({ error: 'is required' }).min(1, 'is required'),
  WORKER_ID: z.string().regex(WORKER_ID_PATTERN, 'must match ^[a-zA-Z0-9._:-]{1,64}$').optional(),
  WORKER_CONCURRENCY: positiveInt.max(64).default(2),
  WORKER_MAX_REPO_MB: positiveInt.default(500),
  WORKER_JOB_TIMEOUT_SECONDS: positiveInt.default(900),
  WORKER_TOOL_TIMEOUT_SECONDS: positiveInt.default(600),
  WORKER_WORKDIR: z.string().min(1).optional(),
  WORKER_POLL_INTERVAL_SECONDS: positiveInt.max(30).default(5),
  WORKER_SHUTDOWN_GRACE_SECONDS: positiveInt.default(60),
  PORT: positiveInt.max(65535).default(3000),
  LOG_LEVEL: z
    .string()
    .transform((v) => v.toLowerCase())
    .pipe(z.enum(['debug', 'info', 'warn', 'error', 'silent']))
    .default('info'),
});

/** `hostname-pid`, coerced to the worker id pattern. */
export function defaultWorkerId(host = hostname(), pid = process.pid): string {
  const clean = `${host}-${pid}`.replace(/[^a-zA-Z0-9._:-]/g, '-');
  return clean.slice(-64);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Empty strings count as "not set".
  const input: Record<string, string> = {};
  for (const key of Object.keys(schema.shape)) {
    const value = env[key]?.trim();
    if (value) input[key] = value;
  }
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((i) => `${String(i.path[0] ?? '?')}: ${i.message}`),
    );
  }
  const v = parsed.data;
  return {
    apiUrl: v.GITOPS_API_URL,
    workerToken: v.ANALYSIS_WORKER_TOKEN,
    workerId: v.WORKER_ID ?? defaultWorkerId(),
    concurrency: v.WORKER_CONCURRENCY,
    maxRepoBytes: v.WORKER_MAX_REPO_MB * 1024 * 1024,
    jobTimeoutMs: v.WORKER_JOB_TIMEOUT_SECONDS * 1000,
    toolTimeoutMs: v.WORKER_TOOL_TIMEOUT_SECONDS * 1000,
    workdir: v.WORKER_WORKDIR ?? join(tmpdir(), 'gitops-worker'),
    pollIntervalMs: v.WORKER_POLL_INTERVAL_SECONDS * 1000,
    shutdownGraceMs: v.WORKER_SHUTDOWN_GRACE_SECONDS * 1000,
    port: v.PORT,
    logLevel: v.LOG_LEVEL,
  };
}
