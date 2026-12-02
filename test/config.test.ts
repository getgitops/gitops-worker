import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WORKER_ID_PATTERN, ConfigError, defaultWorkerId, loadConfig } from '../src/config.js';

const base = { GITOPS_API_URL: 'https://cloud.dev.getgitops.com/', ANALYSIS_WORKER_TOKEN: 'tok' };

describe('loadConfig', () => {
  it('applies defaults', () => {
    const c = loadConfig(base);
    expect(c).toMatchObject({
      apiUrl: 'https://cloud.dev.getgitops.com',
      workerToken: 'tok',
      concurrency: 2,
      maxRepoBytes: 500 * 1024 * 1024,
      jobTimeoutMs: 900_000,
      toolTimeoutMs: 600_000,
      shutdownGraceMs: 60_000,
      logLevel: 'info',
      workdir: join(tmpdir(), 'gitops-worker'),
    });
    expect(c.workerId).toMatch(WORKER_ID_PATTERN);
  });

  it('reads overrides and treats empty strings as unset', () => {
    const c = loadConfig({
      ...base,
      WORKER_CONCURRENCY: '4',
      WORKER_MAX_REPO_MB: '10',
      WORKER_ID: 'w-1',
      LOG_LEVEL: 'DEBUG',
      PORT: '',
    });
    expect(c).toMatchObject({
      concurrency: 4,
      maxRepoBytes: 10 * 1024 * 1024,
      workerId: 'w-1',
      logLevel: 'debug',
      port: 3000,
    });
  });

  it('fails with a clear message when required vars are missing', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    try {
      loadConfig({});
    } catch (e) {
      const msg = (e as Error).message;
      expect(msg).toContain('GITOPS_API_URL');
      expect(msg).toContain('ANALYSIS_WORKER_TOKEN');
    }
  });

  it.each([
    { WORKER_CONCURRENCY: '0' },
    { WORKER_CONCURRENCY: 'abc' },
    { WORKER_POLL_INTERVAL_SECONDS: '60' },
    { WORKER_ID: 'bad id!' },
    { LOG_LEVEL: 'loud' },
    { GITOPS_API_URL: 'ftp://x' },
  ])('rejects %j', (extra) => {
    expect(() => loadConfig({ ...base, ...extra })).toThrow(ConfigError);
  });

  it('default worker id respects the contract pattern', () => {
    expect(defaultWorkerId('my host/é', 42)).toMatch(WORKER_ID_PATTERN);
    expect(defaultWorkerId('h'.repeat(100), 1)).toHaveLength(64);
  });
});
