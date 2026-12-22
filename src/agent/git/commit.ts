import { isSha } from '../../shared/git.ts';
import { checkChanges, stagedChanges, type CheckCode } from './checks.ts';
import { GitError, untrusted } from './run.ts';
import { worktreeGit, type Worktree } from './worktree.ts';

/**
 * O8b-6: after a turn, the agent (not the AI) commits what changed in the task worktree.
 * - Stages everything, runs the O8b-5 checks, then commits with plumbing (write-tree, commit-tree,
 *   update-ref with the expected old value): no porcelain hooks, templates or signing.
 * - Identity (D24): `AI Fleet (<node>) <ai-fleet-<node>@noreply.invalid>` as author and committer.
 * - Commits the AI made itself during the turn never stand: the branch is moved back to the last head
 *   the agent knows (`reset --soft`), so their content goes through the checks and into one agent commit.
 * - The result is a claim for the Hub (`commit`, `completion` or `failed`): codes and counts only.
 */

export type TurnClaim =
  | { kind: 'commit'; repo: string; branch: string; parentSha: string; headSha: string; files: number; insertions: number; deletions: number }
  | { kind: 'completion'; repo: string; branch: string; headSha: string }
  | { kind: 'failed'; repo: string; branch: string; stage: 'secret_scan' | 'checks' | 'commit'; reason: CheckCode | 'branch_switched' | 'commit_failed'; files?: number };

export interface CommitTurnOptions {
  home: string;
  wt: Pick<Worktree, 'path' | 'cache' | 'gitDir' | 'branch'>;
  repo: string;
  /** The head the agent last committed (or base_sha): the parent of this turn's commit. */
  parentSha: string;
  nodeName: string;
  taskTitle: string;
}

/** `[a-z0-9-]`, at most 40 characters; never empty. */
export function sanitizeNodeName(name: string): string {
  const s = String(name ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return s || 'node';
}

/** D24 identity for a node. */
export function fleetIdentity(nodeName: string): { name: string; email: string } {
  const n = sanitizeNodeName(nodeName);
  return { name: `AI Fleet (${n})`, email: `ai-fleet-${n}@noreply.invalid` };
}

/** Fixed template; the title is one line of printable text, at most 72 characters. */
export function commitMessage(taskTitle: string): string {
  const t = String(taskTitle ?? '').replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim();
  const title = (t.length > 72 ? `${t.slice(0, 71)}…` : t) || 'task';
  return `fleet: ${title}\n\nCommitted by AI Fleet after an agent turn.\n`;
}

export async function commitTurn(o: CommitTurnOptions): Promise<TurnClaim> {
  if (!isSha(o.parentSha)) throw new Error('commitTurn: parentSha must be a full SHA');
  const { repo, wt } = o;
  const branch = wt.branch;
  const git = (args: string[], env?: Record<string, string>) => worktreeGit(o.home, wt, args, env ? { env } : {});
  const failed = (stage: 'secret_scan' | 'checks' | 'commit', reason: Extract<TurnClaim, { kind: 'failed' }>['reason'], files?: number): TurnClaim =>
    ({ kind: 'failed', repo, branch, stage, reason, ...(files !== undefined ? { files } : {}) });

  // The AI may have switched branches or committed: only the task branch at the known head counts.
  const ref = (await git(['symbolic-ref', '-q', 'HEAD']).catch(() => '')).trim();
  if (ref !== `refs/heads/${branch}`) return failed('commit', 'branch_switched');
  const head = (await git(['rev-parse', '--verify', '-q', 'HEAD'])).trim();
  if (head !== o.parentSha) await git(['reset', '-q', '--soft', untrusted(o.parentSha)]);

  await git(['add', '-A']);
  const changed = await git(['diff', '--cached', '--quiet', '--no-ext-diff', untrusted(o.parentSha), '--']).then(() => false, (err: unknown) => {
    if (err instanceof GitError && err.code === 'git_failed' && err.exitCode === 1) return true;
    throw err;
  });
  if (!changed) return { kind: 'completion', repo, branch, headSha: o.parentSha };

  const check = checkChanges(await stagedChanges(o.home, wt, o.parentSha));
  if (!check.ok) return failed(check.code === 'secret_detected' ? 'secret_scan' : 'checks', check.code, check.files);

  const id = fleetIdentity(o.nodeName);
  const env = { GIT_AUTHOR_NAME: id.name, GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_NAME: id.name, GIT_COMMITTER_EMAIL: id.email };
  try {
    const tree = (await git(['write-tree'])).trim();
    const sha = (await git(['commit-tree', '--no-gpg-sign', untrusted(tree), '-p', untrusted(o.parentSha), '-m', commitMessage(o.taskTitle)], env)).trim();
    // Compare-and-swap: the branch must still be at the parent.
    await git(['update-ref', '-m', 'fleet: agent commit', `refs/heads/${untrusted(branch)}`, untrusted(sha), untrusted(o.parentSha)]);
    const stat = (await git(['diff', '--shortstat', '--no-ext-diff', untrusted(o.parentSha), untrusted(sha), '--'])).trim();
    const num = (re: RegExp) => Number(re.exec(stat)?.[1] ?? 0);
    return { kind: 'commit', repo, branch, parentSha: o.parentSha, headSha: sha, files: num(/(\d+) files? changed/), insertions: num(/(\d+) insertions?/), deletions: num(/(\d+) deletions?/) };
  } catch (err) {
    if (err instanceof GitError && err.code === 'git_tampered') throw err;
    return failed('commit', 'commit_failed');
  }
}
