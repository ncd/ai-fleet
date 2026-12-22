import { isSha } from '../../shared/git.ts';
import type { Hub } from '../hub.ts';
import { GitHubError, repoPath, type GitHubClient } from './client.ts';

/**
 * O8d-5: turn a node's `publish_claimed` into `remote_published` only on GitHub evidence (D15, D25):
 * the task branch exists on GitHub, points at exactly the claimed head, and `base_sha` is an
 * ancestor of it (compare `ahead` or `identical`). The commit author is recorded for audit only;
 * it is never evidence.
 * Schedule (D25): checks 5 s, 15 s and 45 s after the claim, then every 2 min; after 10 min without
 * evidence → `publish_unverified`, then every 15 min. Errors never move a state; every write is
 * compare-and-set on the state and the head it saw.
 */

export interface VerifySummary { checked: number; published: number; unverified: number; errors: number }

const FIRST = [5_000, 15_000, 45_000];
const EVERY_MS = 2 * 60_000;
const UNVERIFIED_AFTER_MS = 10 * 60_000;
const UNVERIFIED_EVERY_MS = 15 * 60_000;

interface Row { id: string; task_id: string; repo: string; branch: string; base_sha: string; head_sha: string; state: string; updated_at: number }

export class PushVerifier {
  private readonly hub: Hub;
  private readonly now: () => number;
  /** Last check per workspace and head (a new head restarts the schedule). */
  private readonly last = new Map<string, number>();

  constructor(hub: Hub, now: () => number = Date.now) {
    this.hub = hub;
    this.now = now;
  }

  /** When the next check of this workspace is due. */
  private dueAt(w: Row): number {
    const key = `${w.id}@${w.head_sha}`;
    const prev = this.last.get(key);
    if (w.state === 'publish_unverified') return prev === undefined ? 0 : prev + UNVERIFIED_EVERY_MS;
    if (prev === undefined) return w.updated_at + FIRST[0]!;
    const next = FIRST.map((d) => w.updated_at + d).find((t) => t > prev);
    return next ?? prev + EVERY_MS;
  }

  async run(tenantId: string, client: GitHubClient): Promise<VerifySummary> {
    const sum: VerifySummary = { checked: 0, published: 0, unverified: 0, errors: 0 };
    const rows = this.hub.store.all<Row>(`SELECT id, task_id, repo, branch, base_sha, head_sha, state, updated_at FROM git_workspaces
      WHERE tenant_id = ? AND state IN ('publish_claimed','publish_unverified') AND head_sha IS NOT NULL AND base_sha IS NOT NULL ORDER BY updated_at`, tenantId);
    let changed = false;
    for (const w of rows) {
      const now = this.now();
      if (this.dueAt(w) > now) continue;
      this.last.set(`${w.id}@${w.head_sha}`, now);
      sum.checked++;
      let evidence: { author: string } | { missing: string };
      try {
        evidence = await this.collect(client, w);
      } catch (err) {
        sum.errors++;
        this.note(w, err instanceof GitHubError ? err.code : 'unexpected');
        if (err instanceof GitHubError && err.code === 'rate_limited') break;
        evidence = { missing: 'error' };
      }
      if ('author' in evidence) {
        const res = this.hub.store.run(`UPDATE git_workspaces SET state = 'remote_published', remote_head_sha = ?, diff_base_sha = ?, verified_at = ?, last_error = NULL, updated_at = ?
          WHERE id = ? AND state = ? AND head_sha = ?`, w.head_sha, w.base_sha, now, now, w.id, w.state, w.head_sha);
        if (Number(res.changes) === 1) {
          this.audit(tenantId, 'git.remote_published', w.task_id, { repo: w.repo, branch: w.branch, sha: w.head_sha, author: evidence.author });
          sum.published++;
          changed = true;
        }
        continue;
      }
      if (evidence.missing !== 'error') this.note(w, evidence.missing);
      // Only a completed check (GitHub answered, evidence missing) may time a claim out.
      if (evidence.missing !== 'error' && w.state === 'publish_claimed' && now - w.updated_at >= UNVERIFIED_AFTER_MS) {
        const res = this.hub.store.run(`UPDATE git_workspaces SET state = 'publish_unverified', updated_at = ? WHERE id = ? AND state = 'publish_claimed' AND head_sha = ?`, now, w.id, w.head_sha);
        if (Number(res.changes) === 1) {
          this.audit(tenantId, 'git.publish_unverified', w.task_id, { repo: w.repo, branch: w.branch, sha: w.head_sha, reason: evidence.missing });
          sum.unverified++;
          changed = true;
        }
      }
    }
    if (changed) this.hub.schedule();
    if (sum.published) this.hub.openReviews(tenantId); // O8f-1: ask the owner to review the verified head
    return sum;
  }

  /** The evidence, or what is missing. Throws GitHubError for transport/API failures. */
  private async collect(client: GitHubClient, w: Row): Promise<{ author: string } | { missing: string }> {
    let ref: { object?: { sha?: unknown } };
    try {
      ref = (await client.get<typeof ref>(repoPath(w.repo, 'git/ref/heads', w.branch))).data;
    } catch (err) {
      if (err instanceof GitHubError && err.code === 'not_found') return { missing: 'branch_not_on_github' };
      throw err;
    }
    const sha = ref?.object?.sha;
    if (!isSha(sha)) throw new GitHubError('malformed', 'unexpected ref response');
    if (sha !== w.head_sha) return { missing: 'remote_head_differs' };
    let cmp: { status?: unknown; merge_base_commit?: { sha?: unknown } };
    try {
      cmp = (await client.get<typeof cmp>(repoPath(w.repo, 'compare', `${w.base_sha}...${w.head_sha}`))).data;
    } catch (err) {
      // GitHub answers 404 when the base is not in this repository at all.
      if (err instanceof GitHubError && err.code === 'not_found') return { missing: 'base_not_ancestor' };
      throw err;
    }
    if ((cmp?.status !== 'ahead' && cmp?.status !== 'identical') || cmp?.merge_base_commit?.sha !== w.base_sha) return { missing: 'base_not_ancestor' };
    const commit = (await client.get<{ commit?: { author?: { name?: unknown; email?: unknown } } }>(repoPath(w.repo, 'commits', w.head_sha))).data;
    const a = commit?.commit?.author;
    return { author: typeof a?.name === 'string' && typeof a?.email === 'string' ? `${a.name} <${a.email}>`.slice(0, 200) : 'unknown' };
  }

  private note(w: Row, code: string): void {
    this.hub.store.run('UPDATE git_workspaces SET last_error = ? WHERE id = ? AND state = ?', code.slice(0, 80), w.id, w.state);
  }

  private audit(tenantId: string, action: string, target: string, data: Record<string, unknown>): void {
    this.hub.store.run('INSERT INTO audit (tenant_id, actor, action, target, data, ts) VALUES (?,?,?,?,?,?)', tenantId, 'hub:github', action, target, JSON.stringify(data), Date.now());
  }
}
