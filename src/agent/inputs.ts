import { createHash, randomBytes } from 'node:crypto';
import { link, lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { safeRelPath } from '../shared/paths.ts';
import { INPUT_LIMITS, type ResolvedInput } from '../shared/types.ts';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export class InputError extends Error {}

/**
 * O2b: stage dependency artifacts into the workspace before the driver starts.
 * - Limits are re-checked here (the node does not trust the Hub blindly).
 * - Writes stay inside the workspace: every existing path component is lstat-checked (no
 *   symlinks), files are created exclusively (never overwritten) with mode 0600.
 * - SHA-256 is verified on the downloaded bytes and again on the written file.
 * - Idempotent: a file already present with the same hash is skipped (crash recovery).
 */
export async function stageInputs(workspace: string, inputs: ResolvedInput[], fetchBytes: (artifactId: number) => Promise<Buffer>): Promise<number> {
  if (inputs.length > INPUT_LIMITS.files) throw new InputError(`input_rejected: more than ${INPUT_LIMITS.files} files`);
  if (inputs.reduce((n, i) => n + i.size, 0) > INPUT_LIMITS.taskBytes) throw new InputError('input_rejected: total size over the task limit');
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  const root = await realpath(workspace);
  let written = 0;
  for (const input of inputs) {
    if (!safeRelPath(input.path) || !/^[0-9a-f]{64}$/.test(input.sha256) || !Number.isInteger(input.size) || input.size < 0 || input.size > INPUT_LIMITS.fileBytes) {
      throw new InputError(`input_rejected: invalid input ${String(input.path).slice(0, 120)}`);
    }
    const dest = path.join(root, input.path);
    if (!dest.startsWith(root + path.sep)) throw new InputError(`input_rejected: ${input.path} escapes the workspace`);
    await ensureDirs(root, path.dirname(input.path));
    const existing = await lstat(dest).catch(() => null);
    if (existing) {
      if (!existing.isFile() || existing.isSymbolicLink()) throw new InputError(`input_rejected: ${input.path} exists and is not a regular file`);
      if (sha(await readFile(dest)) === input.sha256) continue;
      throw new InputError(`input_rejected: ${input.path} already exists with different content`);
    }
    const bytes = await fetchBytes(input.artifactId);
    if (bytes.length !== input.size || sha(bytes) !== input.sha256) throw new InputError(`input_integrity: ${input.path} does not match its SHA-256`);
    const tmp = `${dest}.fleet-partial-${randomBytes(6).toString('hex')}`;
    await writeFile(tmp, bytes, { flag: 'wx', mode: 0o600 });
    try {
      await link(tmp, dest); // atomic and never overwrites (EEXIST)
    } finally {
      await unlink(tmp).catch(() => {});
    }
    const st = await lstat(dest);
    if (!st.isFile() || st.isSymbolicLink() || sha(await readFile(dest)) !== input.sha256) {
      await unlink(dest).catch(() => {});
      throw new InputError(`input_integrity: ${input.path} changed while being written`);
    }
    written++;
  }
  return written;
}

/** Create the directories of `rel` under `root`; refuse symlinks or non-directories on the way. */
async function ensureDirs(root: string, rel: string): Promise<void> {
  if (rel === '.' || rel === '') return;
  let cur = root;
  for (const seg of rel.split('/')) {
    cur = path.join(cur, seg);
    const st = await lstat(cur).catch(() => null);
    if (!st) {
      await mkdir(cur, { mode: 0o700 });
      continue;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new InputError(`input_rejected: ${path.relative(root, cur)} is a symlink or not a directory`);
  }
}
