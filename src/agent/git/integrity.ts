import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { GitError, runGit } from './run.ts';

/**
 * O8b-4A: the agent's own Git commands never trust files an AI turn could have written.
 * Command-line overrides (run.ts) cover hooks, fsmonitor, protocols and credential helpers, but a
 * repo config can also define `url.*.insteadOf` (redirect a push), filter/diff/merge drivers,
 * `include.path`, `core.pager`… So before each agent command on a cache or worktree:
 * - the cache config may contain only the keys `git init --bare` writes, with sane values
 *   (an allowlist: restart-safe and independent of Git versions' formatting);
 * - the cache has no `objects/info/alternates` (objects borrowed from other repos);
 * - a worktree's admin dir still points at this cache and this worktree, and has no config.worktree;
 * - commands in a worktree use explicit `--git-dir`/`--work-tree`, never its (AI-writable) `.git` file.
 * This guards against a confused or prompt-injected turn; isolating the AI from the agent's files
 * entirely is O8b2.
 */

const BOOL = /^(true|false)$/;
const CACHE_CONFIG: Record<string, RegExp> = {
  'core.repositoryformatversion': /^[01]$/,
  'core.filemode': BOOL,
  'core.bare': /^true$/,
  'core.ignorecase': BOOL,
  'core.precomposeunicode': BOOL,
  'core.symlinks': BOOL,
  'core.logallrefupdates': BOOL,
  'extensions.objectformat': /^(sha1|sha256)$/,
};

const tampered = (what: string) => new GitError('git_tampered', `refusing to run Git: ${what}`);

function plainDir(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function present(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Throws `git_tampered` unless the bare cache's config and layout are exactly what the agent made. */
export async function assertCacheIntact(home: string, cache: string): Promise<void> {
  if (!plainDir(cache)) throw tampered('the cache is not a plain directory');
  const cfg = path.join(cache, 'config');
  try {
    if (!lstatSync(cfg).isFile()) throw new Error('not a file');
  } catch {
    throw tampered('the cache config is not a regular file');
  }
  if (present(path.join(cache, 'objects', 'info', 'alternates'))) throw tampered('the cache borrows objects from another repository');
  // Read with Git itself (exact syntax), from the fleet home, without following includes.
  const out = await runGit({ home, cwd: home }, ['config', '--file', cfg, '--no-includes', '--list', '-z']);
  for (const entry of out.split('\0')) {
    if (!entry) continue;
    const nl = entry.indexOf('\n');
    const key = nl < 0 ? entry : entry.slice(0, nl);
    const value = nl < 0 ? 'true' : entry.slice(nl + 1);
    const rule = Object.hasOwn(CACHE_CONFIG, key) ? CACHE_CONFIG[key] : undefined;
    if (!rule || !rule.test(value)) throw tampered('the cache config has a key the agent did not write');
  }
}

/** Throws `git_tampered` unless the worktree's admin dir still binds this cache to this worktree. */
export function assertWorktreeAdmin(cache: string, gitDir: string, worktree: string): void {
  const cacheReal = realpathSync(cache);
  if (!plainDir(gitDir) || path.dirname(gitDir) !== path.join(cacheReal, 'worktrees')) throw tampered('the worktree admin dir is not in the cache');
  const read = (f: string) => {
    try {
      if (!lstatSync(path.join(gitDir, f)).isFile()) return null;
      return readFileSync(path.join(gitDir, f), 'utf8').trim();
    } catch {
      return null;
    }
  };
  if (read('commondir') !== '../..') throw tampered('the worktree points at another repository');
  if (read('gitdir') !== path.join(worktree, '.git')) throw tampered('the worktree admin dir belongs to another path');
  if (present(path.join(gitDir, 'config.worktree'))) throw tampered('the worktree has its own config');
}
