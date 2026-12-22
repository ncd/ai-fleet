import { isSha, isValidFleetBranch, normalizeRepo, type RepoAccess } from '../../shared/git.ts';
import { remoteFor } from './cache.ts';
import { assertCacheIntact } from './integrity.ts';
import { GitError, runGit, untrusted, type GitRunOptions } from './run.ts';

/**
 * O8c-1: publish a task's committed head to its fleet branch — the only push the agent ever makes.
 * - Exactly one refspec, built here: `<head_sha>:refs/heads/fleet/<job>/<task>`. Never `+` (force),
 *   never tags, never another destination, never a source other than the agent's recorded head.
 * - Only for `publish: branch` on a `push-fleet` repo; a read-only node never pushes (D21).
 * - Pushes from the bare cache (checked by O8b-4A first), with the safe runner: no hooks, no
 *   signing, no follow-tags, only the remote URL's protocol. Credentials are O8c-2.
 * - Every commit in base..head must carry the node's D24 identity as author and committer (O8c-3).
 * - A non-fast-forward rejection is `publish_conflict` (A-5): no automatic force push, the owner decides.
 * - Success is a `push` claim; the Hub moves the workspace to `publish_claimed` and never further
 *   until the verifier (O8d) sees the branch on GitHub.
 */

export type PushFailure = 'not_publishable' | 'identity_mismatch' | 'publish_conflict' | 'publish_refused' | 'publish_auth_failed' | 'publish_failed';

export type PushClaim =
  | { kind: 'push'; repo: string; branch: string; headSha: string }
  | { kind: 'failed'; repo: string; branch: string; stage: 'publish'; reason: PushFailure };

export interface PushRequest {
  repo: string;
  branch: string;
  /** The head the agent committed and recorded (never read back from AI-writable files). */
  headSha: string;
  baseSha: string;
  publish: 'none' | 'branch';
  /** The node's local policy access for this repo. */
  access: RepoAccess | undefined;
  /** O8c-3: the D24 identity every commit in base..head must carry (author and committer). */
  identity: { name: string; email: string };
}

/** The single refspec the agent may push. Throws for anything else. */
export function publishRefspec(r: PushRequest): string {
  const repo = normalizeRepo(r.repo);
  if (!repo || r.publish !== 'branch' || r.access !== 'push-fleet') throw new PushGuardError('the assignment or the node policy does not allow publishing');
  if (!isValidFleetBranch(r.branch)) throw new PushGuardError('the destination is not a fleet task branch');
  if (!isSha(r.headSha) || !isSha(r.baseSha) || r.headSha.length !== r.baseSha.length) throw new PushGuardError('the source must be a full commit SHA');
  if (r.headSha === r.baseSha) throw new PushGuardError('nothing was committed');
  return `${r.headSha}:refs/heads/${r.branch}`;
}

/** Defence in depth: re-checks a refspec right before it reaches Git. */
export function assertSafeRefspec(refspec: string, r: Pick<PushRequest, 'branch' | 'headSha'>): void {
  if (refspec !== `${r.headSha}:refs/heads/${r.branch}` || refspec.startsWith('+') || refspec.includes('refs/tags/') || refspec.split(':').length !== 2) {
    throw new PushGuardError('refusing a refspec the agent did not build');
  }
}

export class PushGuardError extends Error {}

export interface PublishOptions {
  home: string;
  cache: string;
  /** Local remote override (A-3), as for fetch. */
  remote?: string;
  /** Agent-owned extras for the push subprocess only (O8c-2 credential helper). */
  config?: GitRunOptions['config'];
  env?: GitRunOptions['env'];
  timeoutMs?: number;
}

export async function publishBranch(r: PushRequest, o: PublishOptions): Promise<PushClaim> {
  const fail = (reason: PushFailure): PushClaim => ({ kind: 'failed', repo: r.repo, branch: r.branch, stage: 'publish', reason });
  let refspec: string;
  try {
    refspec = publishRefspec(r);
    assertSafeRefspec(refspec, r);
  } catch (err) {
    if (err instanceof PushGuardError) return fail('not_publishable');
    throw err;
  }
  const remote = remoteFor(r.repo, o.remote);
  await assertCacheIntact(o.home, o.cache);
  // The recorded head must be the cache's task branch: nothing else is published.
  const tip = (await runGit({ home: o.home, gitDir: o.cache }, ['rev-parse', '--verify', '-q', `refs/heads/${untrusted(r.branch)}`]).catch(() => '')).trim();
  if (tip !== r.headSha) return fail('not_publishable');
  // O8c-3: only the node's own agent commits are published (an owner or foreign identity never is).
  const log = await runGit({ home: o.home, gitDir: o.cache }, ['log', '--format=%an%x00%ae%x00%cn%x00%ce', '--max-count=10001', `${untrusted(r.baseSha)}..${untrusted(r.headSha)}`]);
  const lines = log.split('\n').filter(Boolean);
  const want = `${r.identity.name}\0${r.identity.email}\0${r.identity.name}\0${r.identity.email}`;
  if (!lines.length || lines.length > 10_000 || lines.some((l) => l !== want)) return fail('identity_mismatch');
  const config = [
    'push.followTags=false', 'push.gpgSign=false', 'push.recurseSubmodules=no', 'push.useForceIfIncludes=false', 'remote.pushDefault=',
    ...(o.config ?? []),
  ];
  try {
    await runGit({ home: o.home, gitDir: o.cache, protocols: [remote.protocol], config, env: o.env, timeoutMs: o.timeoutMs ?? 120_000 },
      ['push', '--porcelain', '--no-verify', '--no-follow-tags', '--no-signed', untrusted(remote.url), untrusted(refspec)]);
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    return fail(classify(err));
  }
  return { kind: 'push', repo: r.repo, branch: r.branch, headSha: r.headSha };
}

/** Porcelain line for our ref: `!\t<src>:<dst>\t[rejected] (non-fast-forward)` etc.; else stderr. */
function classify(err: GitError): PushFailure {
  const line = err.stdout.split('\n').find((l) => l.startsWith('!'));
  if (line) {
    if (/\[rejected\].*\((non-fast-forward|fetch first|stale info)\)/.test(line)) return 'publish_conflict';
    return 'publish_refused';
  }
  if (/authentication failed|could not read username|terminal prompts disabled|403|401/i.test(err.stderr)) return 'publish_auth_failed';
  if (/rejected|denied|not permitted|protected branch/i.test(err.stderr)) return 'publish_refused';
  return 'publish_failed';
}
