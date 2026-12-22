import type { AttestationLookup } from './attestation.ts';
import { GitHubError, repoPath, type GitHubClient } from './client.ts';

/**
 * O8d-7: verify the `main` ruleset of a repo (D23, plan-o8 16.5.1). Read-only, fails closed:
 * - at least one ruleset applies to `main`;
 * - `pull_request`, `non_fast_forward` and `deletion` rules are each provided by an `active` ruleset;
 * - no ruleset applying to `main` has any bypass actor. Evidence comes from one of two sources:
 *   `api`: GitHub shows `bypass_actors` and it is empty;
 *   `owner_attestation` (DG-D23B): GitHub hides `bypass_actors` from a read-only App, and the owner
 *   attested this ruleset at exactly the `updated_at` GitHub reports now (attestation.ts).
 *   The attestation is the owner's statement, not an API verification. It is never used when
 *   GitHub shows the field. A missing, stale or unreadable attestation → unverified.
 * - 403/404, timeouts or any other error → unverified.
 * Legacy branch protection never counts. The Hub never changes rulesets.
 */

export const REQUIRED_RULES = ['pull_request', 'non_fast_forward', 'deletion'] as const;
export const RULESET_MAX_AGE_MS = 5 * 60_000;

/** How "no bypass actor" was established for one ruleset. */
export type BypassEvidence =
  | { rulesetId: number; source: 'api' }
  | { rulesetId: number; source: 'owner_attestation'; updatedAt: string; attestedAt: string; owner: string };

export type RulesetResult =
  | { verified: true; rulesetIds: number[]; bypass: BypassEvidence[]; at: number }
  | { verified: false; reason: string; at: number };

export async function checkMainRuleset(client: GitHubClient, repo: string, now: () => number = Date.now, attest?: AttestationLookup): Promise<RulesetResult> {
  const fail = (reason: string): RulesetResult => ({ verified: false, reason, at: now() });
  try {
    const rules = (await client.get<unknown>(repoPath(repo, 'rules/branches', 'main'))).data;
    if (!Array.isArray(rules)) return fail('malformed_rules');
    if (!rules.length) return fail('no_ruleset');
    const ids = [...new Set(rules.map((r) => (r as { ruleset_id?: unknown }).ruleset_id))];
    if (!ids.every((id) => Number.isInteger(id) && (id as number) > 0)) return fail('malformed_rules');
    const active = new Set<number>();
    const bypass: BypassEvidence[] = [];
    for (const id of ids as number[]) {
      const rs = (await client.get<Record<string, unknown>>(repoPath(repo, 'rulesets', String(id)))).data;
      if (!rs || rs.id !== id) return fail('malformed_ruleset');
      if (Array.isArray(rs.bypass_actors)) {
        if (rs.bypass_actors.length) {
          const type = String((rs.bypass_actors[0] as { actor_type?: unknown })?.actor_type ?? 'unknown').replace(/[^A-Za-z]/g, '').slice(0, 30);
          return fail(`bypass_actor:${type}:ruleset_${id}`);
        }
        bypass.push({ rulesetId: id, source: 'api' });
      } else {
        // Hidden from a read-only App: only an owner attestation of this exact ruleset version counts.
        if (!attest) return fail('bypass_actors_not_visible');
        if (typeof rs.updated_at !== 'string' || !rs.updated_at) return fail('malformed_ruleset');
        const a = attest(repo, id, rs.updated_at);
        if (!a.ok) return fail(`${{ unattested: 'bypass_unattested', stale: 'attestation_stale', invalid_file: 'attestation_file_invalid' }[a.reason]}:ruleset_${id}`);
        bypass.push({ rulesetId: id, source: 'owner_attestation', updatedAt: a.attestation.updatedAt, attestedAt: a.attestation.attestedAt, owner: a.attestation.owner });
      }
      if (rs.enforcement === 'active') active.add(id);
    }
    for (const type of REQUIRED_RULES) {
      const providers = rules.filter((r) => (r as { type?: unknown }).type === type).map((r) => (r as { ruleset_id: number }).ruleset_id);
      if (!providers.length) return fail(`missing_rule:${type}`);
      if (!providers.some((id) => active.has(id))) return fail(`not_enforced:${type}`);
    }
    return { verified: true, rulesetIds: (ids as number[]).sort((a, b) => a - b), bypass: bypass.sort((a, b) => a.rulesetId - b.rulesetId), at: now() };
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
  private readonly attest: AttestationLookup | undefined;

  constructor(opts: { now?: () => number; onChange?: (repo: string, r: RulesetResult) => void; attestations?: AttestationLookup } = {}) {
    this.now = opts.now ?? Date.now;
    this.onChange = opts.onChange ?? (() => {});
    this.attest = opts.attestations;
  }

  async refresh(client: GitHubClient, repo: string): Promise<RulesetResult> {
    const r = await checkMainRuleset(client, repo, this.now, this.attest);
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
    // DG-D23B: an attestation removed or damaged since the last check closes the gate at once
    // (a local file read; GitHub is not asked again here).
    for (const b of r.bypass) {
      if (b.source !== 'owner_attestation') continue;
      const a = this.attest ? this.attest(repo, b.rulesetId, b.updatedAt) : { ok: false as const, reason: 'unattested' as const };
      if (!a.ok) return `git: publishing paused, main ruleset unverified (attestation ${a.reason}:ruleset_${b.rulesetId}) (D23)`;
    }
    return null;
  }
}
