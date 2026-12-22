import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { isSha, isValidBaseRef, normalizeRepo } from '../../shared/git.ts';
import { assertCacheIntact } from './integrity.ts';
import { GitError, runGit, untrusted, type GitProtocol } from './run.ts';

/**
 * O8b-3: one bare cache per repo on the node, `<stateDir>/git/<owner>__<name>.git` (0700), from
 * which task worktrees are made (O8b-4). Fetches exactly the Hub-resolved `base_sha`.
 * - The remote URL is derived from the canonical repo id (decision A-3); a local policy override
 *   (tests, SSH deploy keys) is never reported to the Hub.
 * - The cache's object format follows `base_sha` (SHA-1 or SHA-256); a mismatch fails closed.
 * - Operations on one repo are serialized (one agent process owns its state dir).
 * - No credential: fetch runs with the safe runner's configuration and only the URL's protocol.
 */

export type CacheErrorCode = 'base_sha_not_found' | 'sha_algorithm_mismatch' | 'remote_invalid' | 'fetch_failed' | 'bad_request';

export class GitCacheError extends Error {
  readonly code: CacheErrorCode;
  constructor(code: CacheErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** `<stateDir>/git/<owner>__<name>.git` (owners never contain `_`, so the name is unambiguous). */
export function cachePath(stateDir: string, repo: string): string {
  const id = normalizeRepo(repo);
  if (!id) throw new GitCacheError('bad_request', 'invalid repo id');
  const [, owner, name] = id.split('/');
  return path.join(stateDir, 'git', `${owner}__${name}.git`);
}

/**
 * The URL to fetch from and the single protocol it needs. Default: `https://github.com/<owner>/<name>.git`.
 * An override may use https, http, git or ssh (`ssh://…` or `user@host:path`) — never a local path,
 * `file://` or `ext::`, and never credentials in the URL.
 */
export function remoteFor(repo: string, override?: string): { url: string; protocol: GitProtocol } {
  const id = normalizeRepo(repo);
  if (!id) throw new GitCacheError('bad_request', 'invalid repo id');
  if (override === undefined) return { url: `https://${id}.git`, protocol: 'https' };
  if (typeof override !== 'string' || override.length > 500 || !/^[\x21-\x7e]+$/.test(override) || override.startsWith('-')) {
    throw new GitCacheError('remote_invalid', 'invalid remote override');
  }
  // Nothing that ssh could read as an option (user, host or path starting with `-`).
  const scp = /^[a-z0-9_][a-z0-9._-]*@[a-z0-9][a-z0-9.-]*:(?!\/\/)(?!-)\S+$/i.exec(override);
  if (scp) return { url: override, protocol: 'ssh' };
  let u: URL;
  try {
    u = new URL(override);
  } catch {
    throw new GitCacheError('remote_invalid', 'remote override must be a URL or user@host:path');
  }
  const schemes: Record<string, GitProtocol> = { 'https:': 'https', 'http:': 'http', 'git:': 'git', 'ssh:': 'ssh' };
  const protocol = Object.hasOwn(schemes, u.protocol) ? schemes[u.protocol] : undefined;
  if (!protocol || !u.hostname) throw new GitCacheError('remote_invalid', 'remote override must use https, http, git or ssh');
  const dash = (v: string) => { try { return decodeURIComponent(v).startsWith('-'); } catch { return true; } };
  if (u.hostname.startsWith('-') || dash(u.username) || dash(u.pathname.slice(1))) throw new GitCacheError('remote_invalid', 'remote override could be read as an option');
  if (u.password || (u.username && protocol !== 'ssh')) throw new GitCacheError('remote_invalid', 'remote override must not carry credentials');
  return { url: override, protocol };
}

const locks = new Map<string, Promise<unknown>>();

/** Runs `fn` after every earlier call for the same key has settled. */
export function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(key, tail);
  void tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

export interface FetchBaseOptions {
  stateDir: string;
  /** The fleet Git home (`ensureGitHome`). */
  home: string;
  repo: string;
  baseSha: string;
  /** Local policy override of the remote URL (A-3). */
  remote?: string;
  /** Optional fallback when the server refuses fetch-by-SHA: fetch this branch, then require the SHA. */
  fallbackBranch?: string;
  timeoutMs?: number;
  /** Agent-owned `-c` overrides for the fetch subprocess only (O8c-2 credential helper). */
  config?: readonly string[];
  /** Agent-owned env for the fetch subprocess only (O8c-2b `GIT_SSH_COMMAND`). */
  env?: Record<string, string>;
}

/**
 * Makes sure `baseSha` is a commit in the repo's bare cache (fetching it if needed) and pins it
 * with `refs/fleet/base/<sha>`. Resolves with the cache path.
 */
export function fetchBase(o: FetchBaseOptions): Promise<string> {
  if (!isSha(o.baseSha)) return Promise.reject(new GitCacheError('bad_request', 'base_sha must be a full lowercase SHA'));
  if (o.fallbackBranch !== undefined && (!isValidBaseRef(o.fallbackBranch) || isSha(o.fallbackBranch))) {
    return Promise.reject(new GitCacheError('bad_request', 'invalid fallback branch'));
  }
  let dir: string;
  let remote: { url: string; protocol: GitProtocol };
  try {
    dir = cachePath(o.stateDir, o.repo);
    remote = remoteFor(o.repo, o.remote);
  } catch (err) {
    return Promise.reject(err);
  }
  return withRepoLock(dir, async () => {
    const format = o.baseSha.length === 64 ? 'sha256' : 'sha1';
    await ensureBare(o.home, dir, format);
    const git = (args: string[], protocols: GitProtocol[] = []) =>
      runGit({ home: o.home, gitDir: dir, protocols, timeoutMs: o.timeoutMs, ...(protocols.length && o.config ? { config: o.config } : {}), ...(protocols.length && o.env ? { env: o.env } : {}) }, args);
    const sha = untrusted(o.baseSha);
    const pin = `refs/fleet/base/${sha}`;
    if (!(await isCommit(git, sha))) {
      try {
        await git(['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', untrusted(remote.url), `+${sha}:${pin}`], [remote.protocol]);
      } catch (err) {
        if (!(err instanceof GitError)) throw err;
        if (!notFound(err)) throw new GitCacheError('fetch_failed', `fetch failed (${err.code})`);
        if (o.fallbackBranch === undefined) throw new GitCacheError('base_sha_not_found', 'the remote does not have base_sha');
        const branch = untrusted(o.fallbackBranch);
        try {
          await git(['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', untrusted(remote.url), `+refs/heads/${branch}:refs/fleet/fallback/${branch}`], [remote.protocol]);
        } catch (err2) {
          if (err2 instanceof GitError && notFound(err2)) throw new GitCacheError('base_sha_not_found', 'neither base_sha nor the fallback branch was found');
          throw err2 instanceof GitError ? new GitCacheError('fetch_failed', `fetch failed (${err2.code})`) : err2;
        }
        if (!(await isCommit(git, sha))) throw new GitCacheError('base_sha_not_found', 'base_sha is not on the fallback branch');
      }
      if (!(await isCommit(git, sha))) throw new GitCacheError('base_sha_not_found', 'base_sha is not a commit');
    }
    await git(['update-ref', pin, sha]);
    return dir;
  });
}

async function ensureBare(home: string, dir: string, format: 'sha1' | 'sha256'): Promise<void> {
  // Not recursive: the agent's state dir must exist (a stopped agent may have removed it).
  if (!existsSync(path.dirname(dir))) mkdirSync(path.dirname(dir), { mode: 0o700 });
  chmodSync(path.dirname(dir), 0o700);
  if (!existsSync(path.join(dir, 'HEAD'))) {
    if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
    await runGit({ home, gitDir: dir }, ['init', '-q', '--bare', `--object-format=${format}`]);
  }
  chmodSync(dir, 0o700);
  await assertCacheIntact(home, dir);
  const actual = (await runGit({ home, gitDir: dir }, ['rev-parse', '--show-object-format'])).trim();
  if (actual !== format) throw new GitCacheError('sha_algorithm_mismatch', `the cache uses ${actual}, base_sha is ${format}`);
}

async function isCommit(git: (args: string[]) => Promise<string>, sha: string): Promise<boolean> {
  try {
    return (await git(['cat-file', '-t', sha])).trim() === 'commit';
  } catch {
    return false;
  }
}

/** The remote answered, but it does not have the object or ref (vs. a transport failure). */
function notFound(err: GitError): boolean {
  return /not our ref|couldn't find remote ref|no such remote ref|unadvertised object/i.test(err.stderr);
}
