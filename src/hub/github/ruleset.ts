import { GitHubError, repoPath, type GitHubClient } from './client.ts';

/**
 * O8d-7: verify the `main` ruleset of a repo (D23, plan-o8 16.5.1). Read-only, fails closed:
 * - at least one ruleset applies to `main`;
 * - `pull_request`, `non_fast_forward` and `deletion` rules are each provided by an `active` ruleset;
 * - no ruleset applying to `main` has any bypass actor, and `bypass_actors` must be visible
 *   (Administration: read). Absent field, 403/404, timeouts or any error → unverified.
 * Legacy branch protection never counts. The Hub never changes rulesets.
 */

export const REQUIRED_RULES = ['pull_request', 'non_fast_forward', 'deletion'] as const;
export const RULESET_MAX_AGE_MS = 5 * 60_000;

export type RulesetResult =
  | { verified: true; rulesetIds: number[]; at: number }
  | { verified: false; reason: string; at: number };

export async function checkMainRuleset(client: GitHubClient, repo: string, now: () => number = Date.now): Promise<RulesetResult> {
  const fail = (reason: string): RulesetResult => ({ verified: false, reason, at: now() });
  try {
    const rules = (await client.get<unknown>(repoPath(repo, 'rules/branches', 'main'))).data;
    if (!Array.isArray(rules)) return fail('malformed_rules');
    if (!rules.length) return fail('no_ruleset');
    const ids = [...new Set(rules.map((r) => (r as { ruleset_id?: unknown }).ruleset_id))];
    if (!ids.every((id) => Number.isInteger(id) && (id as number) > 0)) return fail('malformed_rules');
    const active = new Set<number>();
    for (const id of ids as number[]) {
      const rs = (await client.get<Record<string, unknown>>(repoPath(repo, 'rulesets', String(id)))).data;
      if (!rs || rs.id !== id) return fail('malformed_ruleset');
      if (!Array.isArray(rs.bypass_actors)) return fail('bypass_actors_not_visible');
      if (rs.bypass_actors.length) {
        const type = String((rs.bypass_actors[0] as { actor_type?: unknown })?.actor_type ?? 'unknown').replace(/[^A-Za-z]/g, '').slice(0, 30);
        return fail(`bypass_actor:${type}:ruleset_${id}`);
      }
      if (rs.enforcement === 'active') active.add(id);
    }
    for (const type of REQUIRED_RULES) {
      const providers = rules.filter((r) => (r as { type?: unknown }).type === type).map((r) => (r as { ruleset_id: number }).ruleset_id);
      if (!providers.length) return fail(`missing_rule:${type}`);
      if (!providers.some((id) => active.has(id))) return fail(`not_enforced:${type}`);
    }
    return { verified: true, rulesetIds: (ids as number[]).sort((a, b) => a - b), at: now() };
  } catch (err) {
    return fail(`unverifiable:${err instanceof GitHubError ? err.code : 'unexpected'}`);
  }
}

/**
 * The latest result per repo, with the 5-minute freshness rule. `gate(repo)` is what the Hub asks
 * before dispatching a publishing Git task: null when publishing may proceed, else the reason.
 */
export class RulesetMonitor {
  private readonly results = new Map<string, RulesetResult>();
  private readonly now: () => number;
  private readonly onChange: (repo: string, r: RulesetResult) => void;

  constructor(opts: { now?: () => number; onChange?: (repo: string, r: RulesetResult) => void } = {}) {
    this.now = opts.now ?? Date.now;
    this.onChange = opts.onChange ?? (() => {});
  }

  async refresh(client: GitHubClient, repo: string): Promise<RulesetResult> {
    const r = await checkMainRuleset(client, repo, this.now);
    const prev = this.results.get(repo);
    this.results.set(repo, r);
    if (!prev || prev.verified !== r.verified || (!r.verified && !prev.verified && prev.reason !== r.reason)) this.onChange(repo, r);
    return r;
  }

  latest(repo: string): RulesetResult | undefined {
    return this.results.get(repo);
  }

  gate(repo: string): string | null {
    const r = this.results.get(repo);
    if (!r) return 'git: the main ruleset of the repo has not been verified yet (D23)';
    if (!r.verified) return `git: publishing paused, main ruleset unverified (${r.reason}) (D23)`;
    if (this.now() - r.at > RULESET_MAX_AGE_MS) return 'git: publishing paused, main ruleset check is older than 5 min (D23)';
    return null;
  }
}
