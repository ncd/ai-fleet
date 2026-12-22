import { isSha } from '../../shared/git.ts';
import { repoPath, type GitHubClient } from './client.ts';

/**
 * O8g-2: diff statistics and CI of a verified task branch, read from GitHub through the App (never
 * from nodes). Compare by SHA is immutable and cached; check runs are cached for 60 s.
 */

export interface GitDetails {
  files: { filename: string; status: string; additions: number; deletions: number }[];
  truncated: boolean;
  checkRuns: { name: string; status: string; conclusion: string | null }[];
}

const MAX_FILES = 300;
const RUNS_TTL_MS = 60_000;

export class GitDetailsReader {
  private readonly clientFor: (tenantId: string) => GitHubClient | null;
  private readonly now: () => number;
  private readonly compares = new Map<string, Pick<GitDetails, 'files' | 'truncated'>>();
  private readonly runs = new Map<string, { at: number; list: GitDetails['checkRuns'] }>();

  constructor(clientFor: (tenantId: string) => GitHubClient | null, now: () => number = Date.now) {
    this.clientFor = clientFor;
    this.now = now;
  }

  async read(tenantId: string, repo: string, base: string, head: string): Promise<GitDetails | null> {
    const client = this.clientFor(tenantId);
    if (!client || !isSha(base) || !isSha(head)) return null;
    const ck = `${repo}@${base}...${head}`;
    let cmp = this.compares.get(ck);
    if (!cmp) {
      const data = (await client.get<{ files?: unknown }>(repoPath(repo, 'compare', `${base}...${head}`))).data;
      const files = Array.isArray(data?.files) ? data.files : [];
      cmp = {
        files: files.slice(0, MAX_FILES).map((f: any) => ({ filename: String(f?.filename ?? '').slice(0, 300), status: String(f?.status ?? 'modified').slice(0, 20),
          additions: Number(f?.additions) || 0, deletions: Number(f?.deletions) || 0 })),
        truncated: files.length > MAX_FILES,
      };
      if (this.compares.size > 200) this.compares.delete(this.compares.keys().next().value!);
      this.compares.set(ck, cmp);
    }
    const rk = `${repo}@${head}`;
    let r = this.runs.get(rk);
    if (!r || r.at + RUNS_TTL_MS < this.now()) {
      const data = (await client.get<{ check_runs?: unknown }>(`${repoPath(repo, 'commits', head, 'check-runs')}?per_page=100`)).data;
      const list = (Array.isArray(data?.check_runs) ? data.check_runs : []).slice(0, 100).map((c: any) => ({
        name: String(c?.name ?? '').slice(0, 200), status: String(c?.status ?? ''), conclusion: c?.conclusion == null ? null : String(c.conclusion) }));
      r = { at: this.now(), list };
      if (this.runs.size > 200) this.runs.delete(this.runs.keys().next().value!);
      this.runs.set(rk, r);
    }
    return { ...cmp, checkRuns: r.list };
  }
}
