import { chmod, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

// Only what this worker creates: `<jobId>-<hex>` workspaces and `.askpass-*` secret dirs.
const OWN_ENTRY = /^([0-9a-f-]{36}-[0-9a-f]{12}|\.askpass-.+)$/i;

/** Creates the workdir (0700) and removes leftovers of a previous run. Returns how many. */
export async function prepareWorkdir(workdir: string): Promise<number> {
  await mkdir(workdir, { recursive: true, mode: 0o700 });
  await chmod(workdir, 0o700).catch(() => {});
  let removed = 0;
  for (const name of await readdir(workdir)) {
    if (!OWN_ENTRY.test(name)) continue;
    await rm(join(workdir, name), { recursive: true, force: true });
    removed++;
  }
  return removed;
}
