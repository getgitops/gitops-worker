import { spawn } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { JobError, RepoTooLargeError, classifyGitFailure } from './errors.js';

/**
 * Disk usage of a directory tree. Never follows symlinks (they are counted as the link itself).
 * Missing paths count as 0.
 */
export async function dirSize(path: string): Promise<number> {
  let total = 0;
  const stack = [path];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    await Promise.all(
      entries.map(async (entry) => {
        const full = join(current, entry.name);
        try {
          const st = await lstat(full);
          total += st.blocks ? st.blocks * 512 : st.size;
          if (entry.isDirectory() && !entry.isSymbolicLink()) stack.push(full);
        } catch {
          // vanished while walking
        }
      }),
    );
  }
  return total;
}

export interface CloneParams {
  cloneUrl: string;
  ref: string;
  /** Exact commit wanted, or null for the HEAD of `ref`. */
  sha: string | null;
  /** Job workspace; the repository goes to `<workspace>/repo`. */
  workspace: string;
  token: string;
  signal: AbortSignal;
  maxBytes: number;
}

export interface CloneResult {
  dir: string;
  /** The commit that is checked out. */
  commit: string;
  sizeBytes: number;
}

export type CloneFn = (params: CloneParams) => Promise<CloneResult>;

export interface ClonerOptions {
  /** Worker workdir: the temporary askpass script lives here, outside the job workspace. */
  workdir: string;
  gitBin?: string;
  /** Transport protocols git may use. Only tests add `file`. */
  allowedProtocols?: string[];
  sizeCheckIntervalMs?: number;
}

const TOKEN_ENV = 'GOPS_GIT_TOKEN';
const PASSTHROUGH_ENV = [
  'PATH',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
];
const MAX_STDERR = 16 * 1024;
// eslint-disable-next-line no-control-regex
const REF_PATTERN = /^[^\s\x00-\x1f\x7f~^:?*[\\-][^\s\x00-\x1f\x7f~^:?*[\\]*$/;
const SHA_PATTERN = /^[0-9a-fA-F]{7,64}$/;

export function createCloner(options: ClonerOptions): CloneFn {
  const gitBin = options.gitBin ?? 'git';
  const protocols = options.allowedProtocols ?? ['https'];
  const checkEvery = options.sizeCheckIntervalMs ?? 2000;

  const hardening = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.symlinks=false',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'submodule.recurse=false',
    '-c',
    'credential.helper=',
    '-c',
    'filter.lfs.process=',
    '-c',
    'filter.lfs.smudge=',
    '-c',
    'filter.lfs.required=false',
    '-c',
    'advice.detachedHead=false',
    '-c',
    'protocol.allow=never',
    '-c',
    `protocol.file.allow=${protocols.includes('file') ? 'always' : 'never'}`,
    ...protocols.filter((p) => p !== 'file').flatMap((p) => ['-c', `protocol.${p}.allow=always`]),
  ];

  return async (params) => {
    if (!REF_PATTERN.test(params.ref)) throw new JobError('ref_not_found', false, 'invalid ref');
    if (params.sha !== null && !SHA_PATTERN.test(params.sha)) {
      throw new JobError('ref_not_found', false, 'invalid sha');
    }
    await mkdir(params.workspace, { recursive: true, mode: 0o700 });
    const dir = join(params.workspace, 'repo');
    // Outside the workspace, 0700: askpass script and an empty HOME for git.
    const secretDir = await mkdtemp(join(options.workdir, '.askpass-'));
    try {
      await chmod(secretDir, 0o700);
      const askpass = join(secretDir, 'askpass.sh');
      await writeFile(
        askpass,
        `#!/bin/sh\ncase "$1" in\n  Username*) printf '%s\\n' x-access-token ;;\n  *) printf '%s\\n' "$${TOKEN_ENV}" ;;\nesac\n`,
        { mode: 0o700 },
      );
      const env: Record<string, string> = {};
      for (const key of PASSTHROUGH_ENV) {
        const value = process.env[key];
        if (value !== undefined) env[key] = value;
      }
      Object.assign(env, {
        HOME: secretDir,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        GIT_LFS_SKIP_SMUDGE: '1',
        GIT_ASKPASS: askpass,
        [TOKEN_ENV]: params.token,
      });

      const git = (args: string[], cwd?: string) =>
        runGit(gitBin, [...hardening, ...args], {
          env,
          cwd,
          signal: params.signal,
          watchDir: params.workspace,
          maxBytes: params.maxBytes,
          checkEvery,
        });

      const cloned = await git([
        'clone',
        '--depth',
        '1',
        '--single-branch',
        `--branch=${params.ref}`,
        '--no-tags',
        '--no-recurse-submodules',
        '--',
        params.cloneUrl,
        dir,
      ]);
      if (cloned.exitCode !== 0) throw classifyGitFailure(cloned.stderr, 'clone');

      let commit = await revParse(git, dir);
      if (params.sha !== null && !commit.startsWith(params.sha.toLowerCase())) {
        const fetched = await git(
          ['fetch', '--depth', '1', '--no-tags', 'origin', params.sha],
          dir,
        );
        if (fetched.exitCode !== 0) throw classifyGitFailure(fetched.stderr, 'checkout');
        const checkout = await git(['checkout', '--detach', '--force', params.sha, '--'], dir);
        if (checkout.exitCode !== 0) throw classifyGitFailure(checkout.stderr, 'checkout');
        commit = await revParse(git, dir);
        if (!commit.startsWith(params.sha.toLowerCase())) {
          throw new JobError('checkout_failed', false, 'checked out commit differs from sha');
        }
      }

      const sizeBytes = await dirSize(params.workspace);
      if (sizeBytes > params.maxBytes) throw new RepoTooLargeError(sizeBytes, params.maxBytes);
      return { dir, commit, sizeBytes };
    } finally {
      await rm(secretDir, { recursive: true, force: true });
    }
  };
}

type GitRunner = (args: string[], cwd?: string) => Promise<GitOutput>;

async function revParse(git: GitRunner, cwd: string): Promise<string> {
  const out = await git(['rev-parse', 'HEAD'], cwd);
  const commit = out.stdout.trim().toLowerCase();
  if (out.exitCode !== 0 || !/^[0-9a-f]{40,64}$/.test(commit)) {
    throw new JobError('checkout_failed', false, 'cannot resolve HEAD');
  }
  return commit;
}

interface GitOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface RunGitOptions {
  env: Record<string, string>;
  cwd?: string;
  signal: AbortSignal;
  watchDir: string;
  maxBytes: number;
  checkEvery: number;
}

/** Runs git, killing its whole process group on abort or when the workspace outgrows the limit. */
function runGit(bin: string, args: string[], opts: RunGitOptions): Promise<GitOutput> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) {
      reject(new Error('aborted'));
      return;
    }
    const child = spawn(bin, args, {
      env: opts.env,
      cwd: opts.cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let tooLarge: number | undefined;
    let aborted = false;
    let measuring = false;

    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };
    opts.signal.addEventListener('abort', onAbort, { once: true });

    const timer = setInterval(() => {
      if (measuring) return;
      measuring = true;
      dirSize(opts.watchDir)
        .then((size) => {
          if (size > opts.maxBytes && tooLarge === undefined) {
            tooLarge = size;
            kill();
          }
        })
        .finally(() => {
          measuring = false;
        });
    }, opts.checkEvery);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_STDERR) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR) stderr += chunk.toString('utf8');
    });
    const done = () => {
      clearInterval(timer);
      opts.signal.removeEventListener('abort', onAbort);
    };
    child.on('error', (error) => {
      done();
      reject(new JobError('clone_failed', false, `cannot run git: ${error.message}`));
    });
    child.on('close', (code) => {
      done();
      if (tooLarge !== undefined) reject(new RepoTooLargeError(tooLarge, opts.maxBytes));
      else if (aborted) reject(new Error('aborted'));
      else resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}
