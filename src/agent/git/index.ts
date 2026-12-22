import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SessionGit } from '../../shared/types.ts';
import { gitRepos, repoRemote, type LocalPolicy } from '../policy.ts';
import { normalizeRepo } from '../../shared/git.ts';
import { fetchBase, GitCacheError } from './cache.ts';
import { commitTurn, fleetIdentity, type TurnClaim } from './commit.ts';
import { ensureGitHome, GitError, runGit } from './run.ts';
import { createWorktree, removeWorktree, shareWorktree, WorktreeError } from './worktree.ts';
import { publishBranch, type PushClaim } from './push.ts';
import { CredentialError, credentialHelper, sshFetchEnv, type CredentialHelper } from './credential.ts';
import { remoteFor } from './cache.ts';

/**
 * O8b-7: the node's Git engine for sessions. On the first launch of a Git assignment it fetches
 * `base_sha` into the repo cache and makes the attempt's worktree; after each completed turn it
 * commits (O8b-6). Per-session state lives in `<stateDir>/git/sessions/<id>.json` (0600) so a
 * restarted agent reuses the worktree instead of making a second one.
 * Every claim it returns is for the Hub (`git` events): codes and SHAs only, never paths or content.
 */

export interface GitSessionRecord {
  path: string;
  cache: string;
  gitDir: string;
  branch: string;
  /** The last head the agent committed (base_sha before the first commit). */
  head: string;
}

export type GitStage = 'fetch' | 'worktree' | 'integrity' | 'commit' | 'secret_scan' | 'checks' | 'publish';

export type FailedClaim = { kind: 'failed'; repo: string; branch: string; stage: GitStage; reason: string; files?: number };

export class GitEngineError extends Error {
  readonly claim: FailedClaim;
  constructor(claim: FailedClaim) {
    super(`git_${claim.stage}_failed: ${claim.reason}`);
    this.claim = claim;
  }
}

const SESSION_ID = /^[A-Za-z0-9_-]{1,80}$/;

export class GitEngine {
  readonly stateDir: string;
  readonly home: string;
  private readonly policy: LocalPolicy;
  private readonly nodeName: string;

  constructor(opts: { stateDir: string; policy: LocalPolicy; nodeName: string }) {
    this.stateDir = opts.stateDir;
    this.policy = opts.policy;
    this.nodeName = opts.nodeName;
    this.home = ensureGitHome(opts.stateDir);
  }

  private recordDir(create = false): string {
    // Not recursive: never re-create a state dir that a stopped agent removed.
    const d = path.join(this.stateDir, 'git', 'sessions');
    if (create) {
      if (!existsSync(path.dirname(d))) mkdirSync(path.dirname(d), { mode: 0o700 });
      if (!existsSync(d)) mkdirSync(d, { mode: 0o700 });
      chmodSync(d, 0o700);
    }
    return d;
  }

  private recordFile(sessionId: string, create = false): string {
    if (!SESSION_ID.test(sessionId)) throw new Error('invalid session id');
    return path.join(this.recordDir(create), `${sessionId}.json`);
  }

  load(sessionId: string): GitSessionRecord | null {
    try {
      const r = JSON.parse(readFileSync(this.recordFile(sessionId), 'utf8')) as GitSessionRecord;
      return r && typeof r.path === 'string' && typeof r.head === 'string' ? r : null;
    } catch {
      return null;
    }
  }

  private save(sessionId: string, r: GitSessionRecord): void {
    const f = this.recordFile(sessionId, true);
    const tmp = `${f}.tmp`;
    writeFileSync(tmp, JSON.stringify(r), { mode: 0o600 });
    renameSync(tmp, f);
  }

  /** O8c-2: a one-command credential helper when the node has a credential and the remote is http(s). */
  private credential(repo: string): CredentialHelper | null {
    const file = this.policy.git?.credentialFile;
    if (!file) return null;
    const { url, protocol } = remoteFor(repo, repoRemote(this.policy, repo));
    if (protocol !== 'https' && protocol !== 'http') return null;
    const root = path.join(this.stateDir, 'git');
    if (!existsSync(root)) mkdirSync(root, { mode: 0o700 });
    return credentialHelper(file, url, root);
  }

  /** O8c-2b: the deploy-key env for a fetch over ssh (never passed to push). */
  private sshEnv(repo: string): Record<string, string> | undefined {
    const g = this.policy.git;
    if (!g?.sshKeyFile || !g.knownHostsFile) return undefined;
    if (remoteFor(repo, repoRemote(this.policy, repo)).protocol !== 'ssh') return undefined;
    return sshFetchEnv(g.sshKeyFile, g.knownHostsFile);
  }

  /** Forget a finished session's record (its worktree stays for inspection and publishing). */
  forget(sessionId: string): void {
    try {
      rmSync(this.recordFile(sessionId), { force: true });
    } catch { /* invalid id or state dir gone: nothing to forget */ }
  }

  /**
   * Makes (or, after a restart, reuses) the attempt's worktree. Returns the record and, when it was
   * just made, the `workspace` claim. Throws GitEngineError with a `failed` claim.
   */
  async prepare(sessionId: string, git: SessionGit, workspace: string): Promise<{ record: GitSessionRecord; claim: Record<string, unknown> | null }> {
    const existing = this.load(sessionId);
    if (existing) return { record: existing, claim: null };
    const fail = (stage: GitStage, reason: string) => new GitEngineError({ kind: 'failed', repo: git.repo, branch: git.branch, stage, reason });
    let cache: string;
    try {
      const cred = this.credential(git.repo);
      try {
        cache = await fetchBase({ stateDir: this.stateDir, home: this.home, repo: git.repo, baseSha: git.baseSha, remote: repoRemote(this.policy, git.repo), config: cred?.config, env: this.sshEnv(git.repo) });
      } finally {
        cred?.dispose();
      }
    } catch (err) {
      throw fail(stageOf(err, 'fetch'), codeOf(err));
    }
    try {
      await this.clearStaleAttempt(sessionId, cache, git.branch, workspace);
      const wt = await createWorktree({ home: this.home, cache, repo: git.repo, branch: git.branch, baseSha: git.baseSha, workspace, roots: this.policy.workspaceRoots });
      if (this.policy.git?.worktreeGid !== undefined) shareWorktree(wt.path, this.policy.git.worktreeGid);
      const record: GitSessionRecord = { path: wt.path, cache, gitDir: wt.gitDir, branch: git.branch, head: git.baseSha };
      this.save(sessionId, record);
      return { record, claim: wt.claim };
    } catch (err) {
      throw fail(stageOf(err, 'worktree'), codeOf(err));
    }
  }

  /**
   * A retry on this node gets the same workspace path as its earlier attempt. If that path is a
   * worktree of this cache on the same task branch that no other live session here owns, the old
   * attempt is over (the Hub fenced it): remove it so the new attempt starts from base_sha.
   */
  private async clearStaleAttempt(sessionId: string, cache: string, branch: string, workspace: string): Promise<void> {
    if (!existsSync(workspace)) return;
    const list = await runGit({ home: this.home, gitDir: cache }, ['worktree', 'list', '--porcelain', '-z']);
    const target = path.resolve(workspace);
    const entries = list.split('\0\0').map((block) => Object.fromEntries(block.split('\0').filter(Boolean).map((l) => {
      const i = l.indexOf(' ');
      return i < 0 ? [l, ''] : [l.slice(0, i), l.slice(i + 1)];
    })) as Record<string, string>);
    const match = entries.find((e) => e.worktree && sameFile(e.worktree, target));
    if (!match || match.branch !== `refs/heads/${branch}`) return; // not ours: createWorktree refuses it
    const dir = this.recordDir();
    for (const f of existsSync(dir) ? readdirSync(dir) : []) {
      if (!f.endsWith('.json') || f === `${sessionId}.json`) continue;
      const other = this.load(f.slice(0, -5));
      if (other && sameFile(other.path, target)) return; // another session here still owns it
    }
    await removeWorktree(this.home, cache, match.worktree!);
  }

  /** Commit after a completed turn. Returns the claim to send; updates the recorded head. */
  async afterTurn(sessionId: string, git: SessionGit): Promise<TurnClaim> {
    const r = this.load(sessionId);
    if (!r) return { kind: 'failed', repo: git.repo, branch: git.branch, stage: 'commit', reason: 'commit_failed' };
    let claim: TurnClaim;
    try {
      claim = await commitTurn({ home: this.home, wt: { path: r.path, cache: r.cache, gitDir: r.gitDir, branch: r.branch }, repo: git.repo, parentSha: r.head,
        nodeName: this.nodeName, taskTitle: `task ${git.branch.split('/')[2] ?? ''}` });
    } catch (err) {
      return { kind: 'failed', repo: git.repo, branch: git.branch, stage: stageOf(err, 'commit') as 'commit', reason: codeOf(err) as 'commit_failed' };
    }
    if (claim.kind === 'commit') this.save(sessionId, { ...r, head: claim.headSha });
    return claim;
  }

  /**
   * O8c: publish the recorded head to the task branch (only `publish: branch` on a `push-fleet`
   * repo; the guard in push.ts decides). Returns the claim to send; never throws.
   */
  async publish(sessionId: string, git: SessionGit, opts: { timeoutMs?: number } = {}): Promise<PushClaim> {
    const r = this.load(sessionId);
    const access = gitRepos(this.policy).find((e) => e.repo === normalizeRepo(git.repo))?.access;
    if (!r) return { kind: 'failed', repo: git.repo, branch: git.branch, stage: 'publish', reason: 'not_publishable' };
    let cred: CredentialHelper | null = null;
    try {
      cred = this.credential(git.repo);
      return await publishBranch({ repo: git.repo, branch: git.branch, headSha: r.head, baseSha: git.baseSha, publish: git.publish, access, identity: fleetIdentity(this.nodeName) },
        { home: this.home, cache: r.cache, remote: repoRemote(this.policy, git.repo), config: cred?.config, timeoutMs: opts.timeoutMs });
    } catch (err) {
      return { kind: 'failed', repo: git.repo, branch: git.branch, stage: 'publish', reason: err instanceof CredentialError ? 'publish_auth_failed' : err instanceof GitError && err.code === 'git_tampered' ? 'not_publishable' : 'publish_failed' };
    } finally {
      cred?.dispose();
    }
  }

  head(sessionId: string): string | null {
    return this.load(sessionId)?.head ?? null;
  }
}

/** Same location, comparing real paths (the path itself may be gone: then its parent is resolved). */
function sameFile(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      try {
        return path.join(realpathSync(path.dirname(p)), path.basename(p));
      } catch {
        return path.resolve(p);
      }
    }
  };
  return real(a) === real(b);
}

function stageOf(err: unknown, fallback: GitStage): GitStage {
  if (err instanceof GitError && err.code === 'git_tampered') return 'integrity';
  return fallback;
}

function codeOf(err: unknown): string {
  if (err instanceof CredentialError) return 'credential_invalid';
  if (err instanceof GitCacheError || err instanceof WorktreeError || err instanceof GitError) return err.code;
  return 'unexpected';
}
