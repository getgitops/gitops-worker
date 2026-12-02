import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JobError, RepoTooLargeError } from '../src/errors.js';
import { createCloner, dirSize } from '../src/git.js';
import { SECRET_TOKEN, wait } from './helpers.js';

let root: string;
let workdir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'gw-git-'));
  workdir = join(root, 'work');
  await mkdir(workdir);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim();

/** Source repository with 3 commits on `main`; returns the shas, oldest first. */
async function makeSource(
  extra?: (dir: string) => Promise<void>,
): Promise<{ url: string; shas: string[] }> {
  const dir = join(root, 'source');
  await mkdir(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  git(dir, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  const shas: string[] = [];
  for (const n of [1, 2, 3]) {
    await writeFile(join(dir, `f${n}.txt`), `file ${n}`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', `c${n}`);
    shas.push(git(dir, 'rev-parse', 'HEAD'));
  }
  await extra?.(dir);
  return { url: `file://${dir}`, shas };
}

const cloner = () =>
  createCloner({ workdir, allowedProtocols: ['https', 'file'], sizeCheckIntervalMs: 20 });
const params = (url: string, over: Partial<Parameters<ReturnType<typeof cloner>>[0]> = {}) => ({
  cloneUrl: url,
  ref: 'main',
  sha: null,
  workspace: join(workdir, 'job1'),
  token: SECRET_TOKEN,
  signal: new AbortController().signal,
  maxBytes: 50 * 1024 * 1024,
  ...over,
});

describe('clone against a local repository', () => {
  it('shallow-clones the HEAD of the ref (--depth 1) and reports the commit', async () => {
    const { url, shas } = await makeSource();
    const r = await cloner()(params(url));
    expect(r.commit).toBe(shas[2]);
    expect(git(r.dir, 'rev-list', '--count', 'HEAD')).toBe('1');
    expect(existsSync(join(r.dir, 'f3.txt'))).toBe(true);
    expect(r.sizeBytes).toBeGreaterThan(0);
    expect(await readdir(workdir)).toEqual(['job1']); // askpass dir is gone
  });

  it('checks out an older sha with fetch --depth 1 + checkout --detach', async () => {
    const { url, shas } = await makeSource();
    const r = await cloner()(params(url, { sha: shas[0] as string }));
    expect(r.commit).toBe(shas[0]);
    expect(git(r.dir, 'rev-parse', 'HEAD')).toBe(shas[0]);
    expect(existsSync(join(r.dir, 'f1.txt'))).toBe(true);
    expect(existsSync(join(r.dir, 'f3.txt'))).toBe(false);
    expect(git(r.dir, 'rev-list', '--count', 'HEAD')).toBe('1');
  });

  it('does not fetch when the sha already is HEAD', async () => {
    const { url, shas } = await makeSource();
    const r = await cloner()(params(url, { sha: shas[2] as string }));
    expect(r.commit).toBe(shas[2]);
  });

  it('unknown branch: ref_not_found, not retryable', async () => {
    const { url } = await makeSource();
    await expect(cloner()(params(url, { ref: 'nope' }))).rejects.toMatchObject({
      code: 'ref_not_found',
      retryable: false,
    });
  });

  it('unknown sha: ref_not_found, not retryable', async () => {
    const { url } = await makeSource();
    await expect(cloner()(params(url, { sha: 'f'.repeat(40) }))).rejects.toMatchObject({
      code: 'ref_not_found',
      retryable: false,
    });
  });

  it('rejects refs that look like options', async () => {
    const { url } = await makeSource();
    await expect(cloner()(params(url, { ref: '--upload-pack=touch x' }))).rejects.toMatchObject({
      code: 'ref_not_found',
    });
  });

  it('unreachable remote: clone_failed', async () => {
    await expect(cloner()(params(`file://${root}/missing`))).rejects.toMatchObject({
      code: 'clone_failed',
    });
  });

  it('blocks the file protocol unless the test option allows it', async () => {
    const { url } = await makeSource();
    const strict = createCloner({ workdir });
    await expect(strict(params(url))).rejects.toBeInstanceOf(JobError);
  });

  it('repo_too_large: stops git and fails without filling the disk', async () => {
    const { url } = await makeSource(async (dir) => {
      await writeFile(join(dir, 'big.bin'), randomBytes(4 * 1024 * 1024));
      git(dir, 'add', '.');
      git(dir, 'commit', '-q', '-m', 'big');
    });
    const p = params(url, { maxBytes: 1024 * 1024 });
    await expect(cloner()(p)).rejects.toBeInstanceOf(RepoTooLargeError);
  });

  it('kills git while it is still writing (1 GB "repo", 3 MB limit)', async () => {
    const fake = join(root, 'greedy-git.sh');
    // writes 1 MB every 50 ms, up to ~1 GB, unless it gets killed first
    await writeFile(
      fake,
      `#!/bin/sh
case "$*" in
  *" clone "*)
    for last; do :; done
    mkdir -p "$last"
    i=0
    while [ $i -lt 1000 ]; do
      dd if=/dev/zero bs=1048576 count=1 2>/dev/null | tr '\\0' 'x' >> "$last/blob"
      i=$((i+1)); sleep 0.05
    done ;;
esac
`,
    );
    await chmod(fake, 0o755);
    const run = createCloner({ workdir, gitBin: fake, sizeCheckIntervalMs: 20 });
    const p = params('https://github.com/acme/api.git', { maxBytes: 3 * 1024 * 1024 });
    const started = Date.now();
    await expect(run(p)).rejects.toBeInstanceOf(RepoTooLargeError);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await dirSize(p.workspace)).toBeLessThan(40 * 1024 * 1024);
    await wait(300); // nothing keeps writing after the kill
    const after = await dirSize(p.workspace);
    await wait(300);
    expect(await dirSize(p.workspace)).toBe(after);
  });

  it('does not run hooks, submodules or LFS filters from the repo', async () => {
    const { url } = await makeSource(async (dir) => {
      await writeFile(
        join(dir, '.gitmodules'),
        '[submodule "x"]\n\tpath = x\n\turl = https://example.invalid/x\n',
      );
      await writeFile(join(dir, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
      git(dir, 'add', '.');
      git(dir, 'commit', '-q', '-m', 'meta');
    });
    const r = await cloner()(params(url));
    expect(existsSync(join(r.dir, 'x'))).toBe(false);
    expect(existsSync(join(r.dir, '.git', 'modules'))).toBe(false);
  });
});

describe('dirSize', () => {
  it('does not follow symlinks', async () => {
    const big = join(root, 'big');
    await mkdir(big);
    await writeFile(join(big, 'a'), randomBytes(1024 * 1024));
    const d = join(root, 'd');
    await mkdir(d);
    await symlink(big, join(d, 'link'));
    expect(await dirSize(d)).toBeLessThan(64 * 1024);
    expect(await dirSize(join(root, 'does-not-exist'))).toBe(0);
  });
});

describe('token handling', () => {
  it('goes through GIT_ASKPASS: never in argv, script outside the workspace, 0700, removed', async () => {
    const log = join(root, 'fake-git.log');
    const fake = join(root, 'fake-git.sh');
    await writeFile(
      fake,
      `#!/bin/sh
echo "ARGV: $*" >> "${log}"
echo "ASKPASS_PERMS: $(ls -ld "$GIT_ASKPASS" | cut -c1-10)" >> "${log}"
echo "ASKPASS_DIR_PERMS: $(ls -ld "$(dirname "$GIT_ASKPASS")" | cut -c1-10)" >> "${log}"
echo "ASKPASS_PATH: $GIT_ASKPASS" >> "${log}"
echo "ASKPASS_USER: $("$GIT_ASKPASS" "Username for 'https://github.com': ")" >> "${log}"
echo "ASKPASS_PASS: $("$GIT_ASKPASS" "Password for 'https://x-access-token@github.com': ")" >> "${log}"
echo "ASKPASS_BODY: $(cat "$GIT_ASKPASS" | tr '\\n' ' ')" >> "${log}"
echo "ENV_PROMPT: $GIT_TERMINAL_PROMPT LFS: $GIT_LFS_SKIP_SMUDGE" >> "${log}"
echo "ENV_LEAK: \${ANALYSIS_WORKER_TOKEN:-none}" >> "${log}"
case "$*" in
  *rev-parse*) echo 0123456789012345678901234567890123456789 ;;
  *" clone "*) for last; do :; done; mkdir -p "$last" ;;
esac
`,
    );
    await chmod(fake, 0o755);
    process.env.ANALYSIS_WORKER_TOKEN = 'should-not-leak';
    const workspace = join(workdir, 'job1');
    const run = createCloner({ workdir, gitBin: fake });
    const result = await run({
      cloneUrl: 'https://github.com/acme/api.git',
      ref: 'main',
      sha: null,
      workspace,
      token: SECRET_TOKEN,
      signal: new AbortController().signal,
      maxBytes: 1e9,
    });
    delete process.env.ANALYSIS_WORKER_TOKEN;
    expect(result.commit).toBe('0123456789012345678901234567890123456789');

    const out = readFileSync(log, 'utf8');
    const argvLines = out.split('\n').filter((l) => l.startsWith('ARGV:'));
    expect(argvLines.length).toBeGreaterThanOrEqual(2);
    for (const l of argvLines) expect(l).not.toContain(SECRET_TOKEN);
    const clone = argvLines[0] as string;
    for (const flag of [
      'clone',
      '--depth 1',
      '--single-branch',
      '--branch=main',
      '--no-tags',
      'core.hooksPath=/dev/null',
      'submodule.recurse=false',
      'protocol.file.allow=never',
      'core.symlinks=false',
      'https://github.com/acme/api.git',
    ]) {
      expect(clone).toContain(flag);
    }
    expect(out).toContain('ASKPASS_USER: x-access-token');
    expect(out).toContain(`ASKPASS_PASS: ${SECRET_TOKEN}`);
    expect(out).toContain('ASKPASS_PERMS: -rwx------');
    expect(out).toContain('ASKPASS_DIR_PERMS: drwx------');
    expect(out).toContain('ENV_PROMPT: 0 LFS: 1');
    expect(out).toContain('ENV_LEAK: none');
    expect(out.match(/ASKPASS_BODY: (.*)/)?.[1]).not.toContain(SECRET_TOKEN);
    const askpassPath = out.match(/ASKPASS_PATH: (.*)/)?.[1] as string;
    expect(askpassPath.startsWith(workspace)).toBe(false);
    expect(existsSync(askpassPath)).toBe(false); // removed in finally
    expect(await readdir(workdir)).toEqual(['job1']);
  });

  it('removes the askpass script when git fails', async () => {
    const fake = join(root, 'fail-git.sh');
    await writeFile(
      fake,
      '#!/bin/sh\necho "fatal: unable to access: Could not resolve host" >&2\nexit 128\n',
    );
    await chmod(fake, 0o755);
    const run = createCloner({ workdir, gitBin: fake });
    await expect(
      run({
        cloneUrl: 'https://github.com/acme/api.git',
        ref: 'main',
        sha: null,
        workspace: join(workdir, 'j'),
        token: SECRET_TOKEN,
        signal: new AbortController().signal,
        maxBytes: 1e9,
      }),
    ).rejects.toMatchObject({ code: 'clone_failed', retryable: true });
    expect(await readdir(workdir)).toEqual(['j']);
  });
});
