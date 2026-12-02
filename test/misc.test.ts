import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { createHealthServer } from '../src/health.js';
import { createLogger, scrub } from '../src/log.js';
import { VERSION } from '../src/version.js';
import { prepareWorkdir } from '../src/workdir.js';

describe('version', () => {
  it('matches package.json', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(VERSION).toBe(pkg.version);
  });
});

describe('prepareWorkdir', () => {
  it('removes only leftovers it created', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gw-wd-'));
    try {
      await mkdir(join(dir, '11111111-2222-3333-4444-555555555555-0123456789ab', 'repo'), {
        recursive: true,
      });
      await mkdir(join(dir, '.askpass-abc123'));
      await writeFile(join(dir, 'precious.txt'), 'keep');
      expect(await prepareWorkdir(dir)).toBe(2);
      expect(await readdir(dir)).toEqual(['precious.txt']);
      expect(await prepareWorkdir(join(dir, 'new'))).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('health server', () => {
  it('answers /healthz and /readyz from the worker state', async () => {
    const state = { alive: true, ready: false };
    const server = createHealthServer({ isAlive: () => state.alive, isReady: () => state.ready });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
      expect((await fetch(`${base}/readyz`)).status).toBe(503);
      state.ready = true;
      expect((await fetch(`${base}/readyz`)).status).toBe(200);
      state.alive = false;
      expect((await fetch(`${base}/healthz`)).status).toBe(503);
      expect((await fetch(`${base}/other`)).status).toBe(404);
    } finally {
      server.close();
    }
  });
});

describe('logger', () => {
  it('respects the level and scrubs credentials', () => {
    const lines: string[] = [];
    const log = createLogger('warn', (l) => lines.push(l));
    log.info('hidden');
    log.warn('shown', { code: 'x' });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      level: 'warn',
      msg: 'shown',
      code: 'x',
    });
    expect(scrub('see https://user:pw@host/x and ghs_abcdefghij1234', ['pw'])).not.toMatch(
      /pw|ghs_/,
    );
  });
});
