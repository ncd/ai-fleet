import { isSha, isValidBaseRef } from '../../shared/git.ts';
import type { Hub } from '../hub.ts';
import { GitHubError, repoPath, type GitHubClient } from './client.ts';

/**
 * O8d-4: resolve `base_ref` of pending Git workspaces to a commit SHA on GitHub, so the O8a gate
 * can dispatch them. A full SHA must exist as a commit; a branch resolves to its tip. Not found →
 * the task fails with `base_ref_not_found`. Transient errors (5xx, timeouts, rate limits, malformed
 * answers) leave the workspace waiting and retry with backoff (rate limits: GitHub's delay).
 * The write is compare-and-set (`base_sha IS NULL`): a resolution never overwrites another.
 */

export interface ResolveSummary { resolved: number; failed: number; deferred: number }

const BACKOFF_START_MS = 30_000;
const BACKOFF_MAX_MS = 10 * 60_000;

export class BaseResolver {
  private readonly hub: Hub;
  private readonly now: () => number;
  /** Per workspace: earliest next try and the current backoff. */
  private readonly backoff = new Map<string, { at: number; ms: number }>();
  /** A rate limit holds every request of the installation until GitHub's retry time. */
  private holdUntil = 0;

  constructor(hub: Hub, now: () => number = Date.now) {
    this.hub = hub;
    this.now = now;
  }

  async run(tenantId: string, client: GitHubClient): Promise<ResolveSummary> {
    const sum: ResolveSummary = { resolved: 0, failed: 0, deferred: 0 };
    const rows = this.hub.store.all<{ id: string; task_id: string; repo: string; base_ref: string }>(
      `SELECT w.id, w.task_id, w.repo, w.base_ref FROM git_workspaces w JOIN tasks t ON t.id = w.task_id
       WHERE w.tenant_id = ? AND w.state = 'pending' AND w.base_sha IS NULL AND t.status = 'queued' ORDER BY w.created_at`, tenantId);
    if (this.holdUntil > this.now()) return { ...sum, deferred: rows.length };
    for (const w of rows) {
      // O8e-1: a task built on a Git dependency takes its base from that dependency, never from GitHub refs.
      if (this.hub.gitBaseDependency(w.task_id)) continue;
      const b = this.backoff.get(w.id);
      if (b && b.at > this.now()) { sum.deferred++; continue; }
      let sha: string | null;
      try {
        sha = await this.lookup(client, w.repo, w.base_ref);
      } catch (err) {
        const code = err instanceof GitHubError ? err.code : 'unexpected';
        if (code === 'not_found' || code === 'unprocessable') {
          if (this.hub.failGitTaskBase(w.task_id, 'base_ref_not_found')) sum.failed++;
          this.backoff.delete(w.id);
          continue;
        }
        const ms = err instanceof GitHubError && err.code === 'rate_limited' && err.retryAfterMs !== null
          ? err.retryAfterMs : Math.min(BACKOFF_MAX_MS, b ? b.ms * 2 : BACKOFF_START_MS);
        this.backoff.set(w.id, { at: this.now() + ms, ms });
        sum.deferred++;
        if (err instanceof GitHubError && err.code === 'rate_limited') {
          this.holdUntil = this.now() + ms; // the whole installation waits
          sum.deferred += rows.length - rows.indexOf(w) - 1;
          break;
        }
        continue;
      }
      if (!sha) {
        if (this.hub.failGitTaskBase(w.task_id, 'base_ref_not_found')) sum.failed++;
        continue;
      }
      this.backoff.delete(w.id);
      const res = this.hub.store.run(`UPDATE git_workspaces SET base_sha = ?, updated_at = ? WHERE id = ? AND base_sha IS NULL AND state = 'pending'`, sha, Date.now(), w.id);
      if (Number(res.changes) === 1) {
        this.hub.store.run('INSERT INTO audit (tenant_id, actor, action, target, data, ts) VALUES (?,?,?,?,?,?)',
          tenantId, 'hub:github', 'git.base_resolved', w.task_id, JSON.stringify({ repo: w.repo, baseRef: w.base_ref, baseSha: sha }), Date.now());
        sum.resolved++;
      }
    }
    if (sum.resolved) this.hub.schedule();
    return sum;
  }

  /** The commit SHA for `baseRef`, or null when GitHub's answer does not match the request. */
  private async lookup(client: GitHubClient, repo: string, baseRef: string): Promise<string | null> {
    if (!isValidBaseRef(baseRef)) return null;
    if (isSha(baseRef)) {
      const res = await client.get<{ sha?: unknown }>(repoPath(repo, 'commits', baseRef));
      const sha = res.data?.sha;
      // GitHub may answer a commit for a prefix; only the exact full SHA counts.
      return sha === baseRef ? baseRef : null;
    }
    const res = await client.get<{ ref?: unknown; object?: { sha?: unknown; type?: unknown } }>(repoPath(repo, 'git/ref/heads', baseRef));
    const sha = res.data?.object?.sha;
    if (res.data?.ref !== `refs/heads/${baseRef}` || res.data?.object?.type !== 'commit' || !isSha(sha)) throw new GitHubError('malformed', 'unexpected ref response');
    return sha;
  }
}
