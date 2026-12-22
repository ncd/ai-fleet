import { normalizeRepo } from '../../shared/git.ts';
import type { Store } from '../store.ts';
import { GitHubError, type GitHubClient } from './client.ts';

/**
 * O8d-3: the tenant's installation scope comes from GitHub (`/installation/repositories`), never
 * from tool input. On success `github_integration.repos` is replaced with canonical ids; on any
 * error the last good list stays and the failure is audited (code only). Removed repos drop out of
 * the scope at once: the O8a checks and placement (O8d-6) read this list.
 */

export type RefreshResult = { ok: true; repos: string[]; added: string[]; removed: string[] } | { ok: false; code: string };

const PER_PAGE = 100;
const MAX_PAGES = 20; // 2,000 repos: far beyond a personal installation

export async function refreshInstallationRepos(store: Store, tenantId: string, client: GitHubClient, now = Date.now): Promise<RefreshResult> {
  const row = store.get<{ repos: string; installation_id: string }>('SELECT repos, installation_id FROM github_integration WHERE tenant_id = ?', tenantId);
  if (!row) return { ok: false, code: 'no_integration' };
  if (row.installation_id !== client.installationId) return { ok: false, code: 'installation_mismatch' };
  const audit = (action: string, data: Record<string, unknown>) => store.run('INSERT INTO audit (tenant_id, actor, action, target, data, ts) VALUES (?,?,?,?,?,?)',
    tenantId, 'hub:github', action, row.installation_id, JSON.stringify(data), now());
  let repos: string[];
  try {
    repos = await listAll(client);
  } catch (err) {
    const code = err instanceof GitHubError ? err.code : 'unexpected';
    audit('github.refresh_failed', { code });
    return { ok: false, code };
  }
  const before = parse(row.repos);
  const added = repos.filter((r) => !before.includes(r));
  const removed = before.filter((r) => !repos.includes(r));
  // Compare-and-set on the list we read: a concurrent refresh never overwrites a newer one blindly.
  const res = store.run('UPDATE github_integration SET repos = ?, updated_at = ? WHERE tenant_id = ? AND repos = ?', JSON.stringify(repos), now(), tenantId, row.repos);
  if (Number(res.changes) !== 1) return { ok: false, code: 'concurrent_update' };
  if (added.length || removed.length) audit('github.repos_refreshed', { added, removed });
  return { ok: true, repos, added, removed };
}

async function listAll(client: GitHubClient): Promise<string[]> {
  const out = new Set<string>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await client.get<{ total_count?: unknown; repositories?: unknown }>(`/installation/repositories?per_page=${PER_PAGE}&page=${page}`);
    const list = res.data?.repositories;
    if (!Array.isArray(list)) throw new GitHubError('malformed', 'unexpected installation repositories response');
    for (const r of list) {
      const id = normalizeRepo(`github.com/${(r as { full_name?: unknown })?.full_name}`);
      if (!id) throw new GitHubError('malformed', 'unexpected repository name');
      out.add(id);
    }
    if (!res.link || !/rel="next"/.test(res.link) || list.length < PER_PAGE) return [...out].sort();
  }
  throw new GitHubError('malformed', 'too many installation repositories');
}

function parse(json: string): string[] {
  try {
    return (JSON.parse(json) as unknown[]).map(normalizeRepo).filter((r): r is string => !!r);
  } catch {
    return [];
  }
}
