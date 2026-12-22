import { chmodSync, lchownSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { isSha, isValidFleetBranch, normalizeRepo } from '../../shared/git.ts';
import { isInsideRoots } from '../policy.ts';
import { withRepoLock } from './cache.ts';
import { assertCacheIntact, assertWorktreeAdmin } from './integrity.ts';
import { GitError, runGit, untrusted, type GitRunOptions } from './run.ts';

/**
 * O8b-4: one Git worktree per task attempt, made from the repo's bare cache (O8b-3):
 *   git worktree add -B fleet/<job>/<task> <workspace> <base_sha>
 * - the workspace is the assignment's (already inside a policy root); it must not exist yet, and
 *   no symlink may lead it outside the root;
 * - `-B`: a retry starts again from base_sha (O8a fencing) instead of the previous attempt's head;
 * - checkout runs with the safe runner: no hooks, and no filter/textconv drivers (none are defined).
 * The returned claim is what the agent reports to the Hub (`git` event, kind `workspace`).
 */

export type WorktreeErrorCode = 'bad_request' | 'workspace_invalid' | 'workspace_exists' | 'worktree_busy' | 'worktree_failed';

export class WorktreeError extends Error {
  readonly code: WorktreeErrorCode;
  constructor(code: WorktreeErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface CreateWorktreeOptions {
  home: string;
  /** The repo's bare cache (from `fetchBase`), which already has `baseSha`. */
  cache: string;
  repo: string;
  branch: string;
  baseSha: string;
  /** Absolute workspace path from the assignment. */
  workspace: string;
  /** The node policy's workspace roots. */
  roots: string[];
  timeoutMs?: number;
}

export interface Worktree {
  path: string;
  /** The bare cache it belongs to. */
  cache: string;
  /** Its admin dir in the cache (`<cache>/worktrees/<id>`), recorded at creation. */
  gitDir: string;
  branch: string;
  baseSha: string;
  /** The `workspace` claim for the Hub (no paths: the Hub never learns local layout). */
  claim: { kind: 'workspace'; repo: string; branch: string; baseSha: string };
}

export function createWorktree(o: CreateWorktreeOptions): Promise<Worktree> {
  const repo = normalizeRepo(o.repo);
  if (!repo || !isValidFleetBranch(o.branch) || !isSha(o.baseSha)) return Promise.reject(new WorktreeError('bad_request', 'invalid repo, branch or base_sha'));
  let ws: string;
  try {
    ws = confine(o.workspace, o.roots);
  } catch (err) {
    return Promise.reject(err);
  }
  return withRepoLock(o.cache, async () => {
    await assertCacheIntact(o.home, o.cache);
    const git = (args: string[]) => runGit({ home: o.home, gitDir: o.cache, timeoutMs: o.timeoutMs }, args);
    // Entries of worktrees whose directories are gone would block `-B` on their branch.
    await git(['worktree', 'prune']);
    try {
      await git(['worktree', 'add', '-q', '-B', untrusted(o.branch), untrusted(ws), untrusted(o.baseSha)]);
    } catch (err) {
      if (err instanceof GitError && /already (checked out|used by worktree)/i.test(err.stderr)) {
        throw new WorktreeError('worktree_busy', 'the task branch is checked out in another live worktree');
      }
      // Leave nothing half-made behind (the path did not exist before).
      rmSync(ws, { recursive: true, force: true });
      await git(['worktree', 'prune']).catch(() => undefined);
      throw new WorktreeError('worktree_failed', err instanceof GitError ? `worktree add failed (${err.code})` : 'worktree add failed');
    }
    // The admin dir is read once, right after Git made it (no AI has run here yet), then kept.
    let gitDir = '';
    try {
      const pointer = readFileSync(path.join(ws, '.git'), 'utf8').trim();
      gitDir = pointer.startsWith('gitdir: ') ? pointer.slice(8) : '';
      assertWorktreeAdmin(o.cache, gitDir, ws);
      const wt = (args: string[]) => runGit({ home: o.home, gitDir, workTree: ws, cwd: ws, timeoutMs: o.timeoutMs }, args);
      const head = (await wt(['rev-parse', 'HEAD'])).trim();
      const ref = (await wt(['symbolic-ref', '-q', 'HEAD'])).trim();
      if (head !== o.baseSha || ref !== `refs/heads/${o.branch}` || !lstatSync(path.join(ws, '.git')).isFile()) throw new Error('not at base');
    } catch {
      await removeWorktreeUnlocked(o.home, o.cache, ws).catch(() => undefined);
      throw new WorktreeError('worktree_failed', 'the new worktree is not at base_sha on the task branch');
    }
    return { path: ws, cache: o.cache, gitDir, branch: o.branch, baseSha: o.baseSha, claim: { kind: 'workspace', repo, branch: o.branch, baseSha: o.baseSha } };
  });
}

/**
 * Runs an agent Git command in a worktree after AI turns: checks the cache and the admin dir first,
 * and passes `--git-dir`/`--work-tree` explicitly (the `.git` file in the worktree is ignored).
 */
export async function worktreeGit(home: string, wt: Pick<Worktree, 'path' | 'cache' | 'gitDir'>, args: string[], opts: Pick<GitRunOptions, 'env' | 'config' | 'protocols' | 'timeoutMs' | 'maxOutput'> = {}): Promise<string> {
  await assertCacheIntact(home, wt.cache);
  assertWorktreeAdmin(wt.cache, wt.gitDir, wt.path);
  return runGit({ ...opts, home, gitDir: wt.gitDir, workTree: wt.path, cwd: wt.path }, args);
}

/** Removes the worktree directory and its registration in the cache (the branch stays for publishing). */
export function removeWorktree(home: string, cache: string, workspace: string): Promise<void> {
  return withRepoLock(cache, () => removeWorktreeUnlocked(home, cache, workspace));
}

async function removeWorktreeUnlocked(home: string, cache: string, workspace: string): Promise<void> {
  // Deleting the directory ourselves (instead of `worktree remove`) never trusts files inside it.
  rmSync(workspace, { recursive: true, force: true });
  // A tampered cache is reported (git_tampered); its stale registration stays until it is repaired.
  await assertCacheIntact(home, cache);
  await runGit({ home, gitDir: cache }, ['worktree', 'prune']);
}

/**
 * The workspace must be absolute, inside a policy root, and not exist yet. A missing root is created.
 * Every directory from the
 * root down to its parent must be a plain directory (no symlinks): missing ones are created (0700)
 * one at a time, so nothing is ever created through a link. A root that is itself a symlink is
 * refused too (its target could change under us). Returns the workspace under the root's real path.
 */
function confine(workspace: string, roots: string[]): string {
  if (typeof workspace !== 'string' || !isInsideRoots(workspace, roots)) throw new WorktreeError('workspace_invalid', 'workspace is outside the policy roots');
  const ws = path.resolve(workspace);
  const root = roots.map((r) => path.resolve(r)).filter((r) => ws.startsWith(r + path.sep)).sort((a, b) => b.length - a.length)[0];
  if (!root) throw new WorktreeError('workspace_invalid', 'the workspace must be below a policy root, not the root itself');
  // A root that does not exist yet is created (as drivers do); one that exists must be a plain directory.
  if (!exists(root)) mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!isPlainDir(root)) throw new WorktreeError('workspace_invalid', 'the workspace root must be a directory, not a symlink');
  const parts = path.relative(root, ws).split(path.sep);
  let cur = root;
  for (const part of parts.slice(0, -1)) {
    cur = path.join(cur, part);
    if (isPlainDir(cur)) continue;
    if (exists(cur)) throw new WorktreeError('workspace_invalid', 'a path component below the root is not a plain directory');
    mkdirSync(cur, { mode: 0o700 });
  }
  if (exists(ws)) throw new WorktreeError('workspace_exists', 'the workspace path already exists');
  return path.join(realpathSync(root), ...parts);
}

function isPlainDir(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** True for anything at `p`, including a dangling symlink. */
function exists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * O8b2-3: share a fresh worktree with the AI user through a common group: group `gid`, directories
 * 2770 (setgid, so new files keep the group), files 660 (770 if executable). Symlinks are not
 * followed or changed. The `.git` pointer file stays agent-owned (0640): the AI may read it but the
 * agent never trusts it anyway (O8b-4A).
 */
export function shareWorktree(root: string, gid: number): void {
  const uid = process.getuid?.() ?? -1;
  const walk = (p: string) => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return;
    lchownSync(p, uid, gid);
    if (st.isDirectory()) {
      chmodSync(p, 0o2770);
      for (const e of readdirSync(p)) walk(path.join(p, e));
    } else if (p === path.join(root, '.git')) {
      chmodSync(p, 0o640);
    } else {
      chmodSync(p, st.mode & 0o111 ? 0o770 : 0o660);
    }
  };
  walk(root);
}
