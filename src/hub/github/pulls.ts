import type { Hub } from '../hub.ts';
import { GitHubError, repoPath, type GitHubClient } from './client.ts';

/**
 * O8d-8: PR and CI state of verified task branches, read from GitHub (never from nodes).
 * - Which: workspaces in `remote_published` or `reviewed`.
 * - PR: the newest PR whose head is the task branch (`pulls?head=<owner>:<branch>&state=all`):
 *   `open`, `closed`, or `merged` (GitHub's `merged_at`). Merge verification is O8d-9.
 * - CI: check runs on `remote_head_sha`: `none`, `pending`, `success` or `failure`.
 * - Cadence: every 2 min while the job is open, every 15 min otherwise. Errors change nothing;
 *   a rate limit ends the run. Writes are compare-and-set on the state and head they read.
 */

export interface PollSummary { checked: number; changed: number; errors: number }

const OPEN_EVERY_MS = 2 * 60_000;
const IDLE_EVERY_MS = 15 * 60_000;
const FAILED = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale']);

interface Row { id: string; task_id: string; repo: string; branch: string; state: string; remote_head_sha: string; diff_base_sha: string | null; pr_number: number | null; pr_state: string | null; ci_state: string | null; job_status: string }

export function ciStateOf(runs: { status?: unknown; conclusion?: unknown }[]): 'none' | 'pending' | 'success' | 'failure' {
  if (!runs.length) return 'none';
  if (runs.some((r) => r.status === 'completed' && FAILED.has(String(r.conclusion)))) return 'failure';
  if (runs.some((r) => r.status !== 'completed')) return 'pending';
  return 'success';
}

export class PrCiPoller {
  private readonly hub: Hub;
  private readonly now: () => number;
  private readonly last = new Map<string, number>();

  constructor(hub: Hub, now: () => number = Date.now) {
    this.hub = hub;
    this.now = now;
  }

  async run(tenantId: string, client: GitHubClient): Promise<PollSummary> {
    const sum: PollSummary = { checked: 0, changed: 0, errors: 0 };
    const rows = this.hub.store.all<Row>(`SELECT w.id, w.task_id, w.repo, w.branch, w.state, w.remote_head_sha, w.diff_base_sha, w.pr_number, w.pr_state, w.ci_state, j.status AS job_status
      FROM git_workspaces w JOIN jobs j ON j.id = w.job_id
      WHERE w.tenant_id = ? AND w.state IN ('remote_published','reviewed') AND w.remote_head_sha IS NOT NULL ORDER BY w.updated_at`, tenantId);
    for (const w of rows) {
      const key = `${w.id}@${w.remote_head_sha}`;
      const prev = this.last.get(key);
      const every = w.job_status === 'open' ? OPEN_EVERY_MS : IDLE_EVERY_MS;
      if (prev !== undefined && prev + every > this.now()) continue;
      this.last.set(key, this.now());
      sum.checked++;
      let pr: { number: number; state: string } | null;
      let ci: string;
      try {
        // O8f-1: someone pushed to the task branch on GitHub → the old review is stale.
        const moved = await this.moved(client, w);
        if (moved) {
          if (this.hub.gitBranchMoved(w.id, w.remote_head_sha, moved.sha, moved.containsBase)) { sum.changed++; this.hub.openReviews(tenantId); }
          continue;
        }
        pr = await this.pull(client, w);
        const runs = (await client.get<{ check_runs?: unknown }>(repoPath(w.repo, 'commits', w.remote_head_sha, 'check-runs') + '?per_page=100')).data?.check_runs;
        if (!Array.isArray(runs)) throw new GitHubError('malformed', 'unexpected check runs response');
        ci = ciStateOf(runs as { status?: unknown; conclusion?: unknown }[]);
      } catch (err) {
        sum.errors++;
        if (err instanceof GitHubError && err.code === 'rate_limited') break;
        continue;
      }
      if (pr?.number === w.pr_number && (pr?.state ?? null) === w.pr_state && ci === w.ci_state) continue;
      const res = this.hub.store.run(`UPDATE git_workspaces SET pr_number = ?, pr_state = ?, ci_state = ? WHERE id = ? AND state = ? AND remote_head_sha = ?`,
        pr?.number ?? null, pr?.state ?? null, ci, w.id, w.state, w.remote_head_sha);
      if (Number(res.changes) === 1) {
        sum.changed++;
        this.hub.store.run('INSERT INTO audit (tenant_id, actor, action, target, data, ts) VALUES (?,?,?,?,?,?)', tenantId, 'hub:github', 'git.pr_ci_changed', w.task_id,
          JSON.stringify({ pr: pr?.number ?? null, prState: pr?.state ?? null, ci }), Date.now());
      }
    }
    return sum;
  }

  /** The branch's new SHA on GitHub if it moved (a deleted branch, e.g. after a merge, is not a move). */
  private async moved(client: GitHubClient, w: Row): Promise<{ sha: string; containsBase: boolean } | null> {
    let sha: unknown;
    try {
      sha = (await client.get<{ object?: { sha?: unknown } }>(repoPath(w.repo, 'git/ref/heads', w.branch))).data?.object?.sha;
    } catch (err) {
      if (err instanceof GitHubError && err.code === 'not_found') return null;
      throw err;
    }
    if (typeof sha !== 'string' || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) throw new GitHubError('malformed', 'unexpected ref response');
    if (sha === w.remote_head_sha) return null;
    if (!w.diff_base_sha) return { sha, containsBase: false };
    try {
      const cmp = (await client.get<{ status?: unknown; merge_base_commit?: { sha?: unknown } }>(repoPath(w.repo, 'compare', `${w.diff_base_sha}...${sha}`))).data;
      return { sha, containsBase: (cmp?.status === 'ahead' || cmp?.status === 'identical') && cmp?.merge_base_commit?.sha === w.diff_base_sha };
    } catch (err) {
      if (err instanceof GitHubError && err.code === 'not_found') return { sha, containsBase: false };
      throw err;
    }
  }

  private async pull(client: GitHubClient, w: Row): Promise<{ number: number; state: string } | null> {
    const owner = w.repo.split('/')[1]!;
    const list = (await client.get<unknown>(`${repoPath(w.repo, 'pulls')}?head=${encodeURIComponent(`${owner}:${w.branch}`)}&state=all&per_page=100`)).data;
    if (!Array.isArray(list)) throw new GitHubError('malformed', 'unexpected pulls response');
    const mine = (list as { number?: unknown; state?: unknown; merged_at?: unknown; head?: { ref?: unknown } }[])
      .filter((p) => Number.isInteger(p.number) && p.head?.ref === w.branch)
      .sort((a, b) => (b.number as number) - (a.number as number))[0];
    if (!mine) return null;
    return { number: mine.number as number, state: mine.merged_at ? 'merged' : mine.state === 'open' ? 'open' : 'closed' };
  }
}
