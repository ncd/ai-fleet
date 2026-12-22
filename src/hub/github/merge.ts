import { isSha } from '../../shared/git.ts';
import type { Hub } from '../hub.ts';
import { GitHubError, repoPath, type GitHubClient } from './client.ts';

/**
 * O8d-9: `reviewed` → `merged` only on GitHub evidence that what the owner reviewed is in `main`:
 * - the task's PR is merged and its merge commit contains `reviewed_sha`, or
 * - `main` contains `reviewed_sha` (e.g. a fast-forward or a merge outside a PR).
 * A merged PR whose merge does not contain `reviewed_sha` is NOT merged (16.14). `merge_sha` is the
 * PR's merge commit, or `main`'s tip when it was found through `main`. Errors change nothing.
 */

export interface MergeSummary { checked: number; merged: number; errors: number }

const OPEN_EVERY_MS = 2 * 60_000;
const IDLE_EVERY_MS = 15 * 60_000;

interface Row { id: string; task_id: string; repo: string; branch: string; reviewed_sha: string; pr_number: number | null; job_status: string }

export class MergeVerifier {
  private readonly hub: Hub;
  private readonly now: () => number;
  private readonly last = new Map<string, number>();

  constructor(hub: Hub, now: () => number = Date.now) {
    this.hub = hub;
    this.now = now;
  }

  async run(tenantId: string, client: GitHubClient): Promise<MergeSummary> {
    const sum: MergeSummary = { checked: 0, merged: 0, errors: 0 };
    const rows = this.hub.store.all<Row>(`SELECT w.id, w.task_id, w.repo, w.branch, w.reviewed_sha, w.pr_number, j.status AS job_status
      FROM git_workspaces w JOIN jobs j ON j.id = w.job_id WHERE w.tenant_id = ? AND w.state = 'reviewed' AND w.reviewed_sha IS NOT NULL ORDER BY w.updated_at`, tenantId);
    for (const w of rows) {
      const key = `${w.id}@${w.reviewed_sha}`;
      const prev = this.last.get(key);
      if (prev !== undefined && prev + (w.job_status === 'open' ? OPEN_EVERY_MS : IDLE_EVERY_MS) > this.now()) continue;
      this.last.set(key, this.now());
      sum.checked++;
      let mergeSha: string | null;
      let via: 'pull_request' | 'main' | null = null;
      try {
        mergeSha = await this.viaPull(client, w);
        if (mergeSha) via = 'pull_request';
        else {
          mergeSha = await this.viaMain(client, w);
          if (mergeSha) via = 'main';
        }
      } catch (err) {
        sum.errors++;
        if (err instanceof GitHubError && err.code === 'rate_limited') break;
        continue;
      }
      if (!mergeSha || !via) continue;
      const res = this.hub.store.run(`UPDATE git_workspaces SET state = 'merged', merge_sha = ?, updated_at = ? WHERE id = ? AND state = 'reviewed' AND reviewed_sha = ?`,
        mergeSha, Date.now(), w.id, w.reviewed_sha);
      if (Number(res.changes) === 1) {
        sum.merged++;
        this.hub.store.run('INSERT INTO audit (tenant_id, actor, action, target, data, ts) VALUES (?,?,?,?,?,?)', tenantId, 'hub:github', 'git.merged', w.task_id,
          JSON.stringify({ repo: w.repo, reviewedSha: w.reviewed_sha, mergeSha, via }), Date.now());
      }
    }
    if (sum.merged) this.hub.schedule();
    return sum;
  }

  /** `reviewed_sha` is an ancestor of (or equal to) `target` on GitHub. */
  private async contains(client: GitHubClient, repo: string, reviewed: string, target: string): Promise<boolean> {
    try {
      const cmp = (await client.get<{ status?: unknown; merge_base_commit?: { sha?: unknown } }>(repoPath(repo, 'compare', `${reviewed}...${target}`))).data;
      return (cmp?.status === 'ahead' || cmp?.status === 'identical') && cmp?.merge_base_commit?.sha === reviewed;
    } catch (err) {
      if (err instanceof GitHubError && err.code === 'not_found') return false;
      throw err;
    }
  }

  private async viaPull(client: GitHubClient, w: Row): Promise<string | null> {
    const owner = w.repo.split('/')[1]!;
    const list = (await client.get<unknown>(`${repoPath(w.repo, 'pulls')}?head=${encodeURIComponent(`${owner}:${w.branch}`)}&state=closed&per_page=100`)).data;
    if (!Array.isArray(list)) throw new GitHubError('malformed', 'unexpected pulls response');
    for (const p of list as { head?: { ref?: unknown }; merged_at?: unknown; merge_commit_sha?: unknown; base?: { ref?: unknown } }[]) {
      if (p.head?.ref !== w.branch || !p.merged_at || p.base?.ref !== 'main' || !isSha(p.merge_commit_sha)) continue;
      if (await this.contains(client, w.repo, w.reviewed_sha, p.merge_commit_sha)) return p.merge_commit_sha;
    }
    return null;
  }

  private async viaMain(client: GitHubClient, w: Row): Promise<string | null> {
    const tip = (await client.get<{ object?: { sha?: unknown } }>(repoPath(w.repo, 'git/ref/heads', 'main'))).data?.object?.sha;
    if (!isSha(tip)) throw new GitHubError('malformed', 'unexpected ref response');
    return (await this.contains(client, w.repo, w.reviewed_sha, tip)) ? tip : null;
  }
}
