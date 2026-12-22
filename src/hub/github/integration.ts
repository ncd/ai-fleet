import type { Hub } from '../hub.ts';
import type { AttestationLookup } from './attestation.ts';
import { GitHubClient, type KeyProvider } from './client.ts';
import { GitDetailsReader } from './details.ts';
import { MergeVerifier } from './merge.ts';
import { PrCiPoller } from './pulls.ts';
import { refreshInstallationRepos } from './repos.ts';
import { BaseResolver } from './resolve.ts';
import { RulesetMonitor } from './ruleset.ts';
import { PushVerifier } from './verifier.ts';

/**
 * O8d-10a: the Hub's GitHub read integration, scheduled. One tick (serialized, never overlapping):
 * - installation repos every 10 min (and at start); removed repos stop running attempts (O8d-6);
 * - base resolution (O8d-4), push verification on the D25 schedule (O8d-5), PR/CI (O8d-8),
 *   merge verification (O8d-9) and review requests (O8f-1);
 * - the `main` ruleset (D23) of every repo with a publishing task waiting or running, kept fresher
 *   than the 5-minute gate; publishing waits behind that gate (O8d-7).
 * Each module decides its own cadence; the tick only calls them. Errors never stop the loop.
 * The private key comes from a KeyProvider: in `hub main`, the PEM file of O8d-2b (keyfile.ts).
 */

export interface IntegrationOptions {
  key: KeyProvider;
  /** DG-D23B: owner attestations of "no bypass actors" (attestation.ts); without it, hidden bypass actors stay unverified. */
  attestations?: AttestationLookup;
  baseUrl?: string;
  now?: () => number;
  tickMs?: number;
}

const REPOS_EVERY_MS = 10 * 60_000;
const RULESET_REFRESH_MS = 4 * 60_000;

export class GitHubIntegration {
  private readonly hub: Hub;
  private readonly opts: IntegrationOptions;
  private readonly now: () => number;
  private readonly clients = new Map<string, GitHubClient>();
  private readonly resolver: BaseResolver;
  private readonly verifier: PushVerifier;
  private readonly poller: PrCiPoller;
  private readonly merger: MergeVerifier;
  readonly rulesets: RulesetMonitor;
  private readonly reposAt = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private stopped = false;

  constructor(hub: Hub, opts: IntegrationOptions) {
    this.hub = hub;
    this.opts = opts;
    this.now = opts.now ?? Date.now;
    this.resolver = new BaseResolver(hub, this.now);
    this.verifier = new PushVerifier(hub, this.now);
    this.poller = new PrCiPoller(hub, this.now);
    this.merger = new MergeVerifier(hub, this.now);
    this.rulesets = new RulesetMonitor({
      now: this.now,
      attestations: opts.attestations,
      onChange: (repo, r) => hub.store.run('INSERT INTO audit (tenant_id, actor, action, target, data, ts) VALUES (?,?,?,?,?,?)', null, 'hub:github',
        r.verified ? 'github.ruleset_verified' : 'github.ruleset_unverified', repo, JSON.stringify(r.verified ? { rulesetIds: r.rulesetIds, bypass: r.bypass } : { reason: r.reason }), Date.now()),
    });
  }

  /** The installation client for a tenant (null when it has no integration row). */
  clientFor(tenantId: string): GitHubClient | null {
    const row = this.hub.store.get<{ app_id: string; installation_id: string }>('SELECT app_id, installation_id FROM github_integration WHERE tenant_id = ?', tenantId);
    if (!row) return null;
    const k = `${tenantId}:${row.app_id}:${row.installation_id}`;
    let c = this.clients.get(k);
    if (!c) {
      c = new GitHubClient({ appId: row.app_id, installationId: row.installation_id, key: this.opts.key, baseUrl: this.opts.baseUrl, now: this.now });
      this.clients.set(k, c);
    }
    return c;
  }

  start(): void {
    this.stopped = false;
    this.hub.setGitIntegrationActive(true);
    this.hub.setGitPublishGate((_tenant, repo) => this.rulesets.gate(repo));
    this.hub.setGitDetailsReader(new GitDetailsReader((t) => this.clientFor(t), this.now));
    // O8C-4 (A-21): every publish permit re-checks D23 on GitHub now (no cached result).
    this.hub.setGitPublishVerifier(async (tenant, repo) => {
      const client = this.clientFor(tenant);
      if (!client) return 'git: publishing paused, no GitHub integration for this tenant (D23)';
      await this.rulesets.refresh(client, repo);
      return this.rulesets.gate(repo);
    });
    const loop = () => {
      if (this.stopped) return;
      this.running = this.tick().finally(() => {
        this.running = null;
        if (!this.stopped) this.timer = setTimeout(loop, this.opts.tickMs ?? 5_000);
      });
    };
    loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.running;
    this.hub.setGitPublishGate(null);
    this.hub.setGitPublishVerifier(null);
    this.hub.setGitDetailsReader(null);
    this.hub.setGitIntegrationActive(false);
  }

  /** One pass over every tenant with an integration. Never throws. */
  async tick(): Promise<void> {
    for (const { tenant_id: tenant } of this.hub.store.all<{ tenant_id: string }>('SELECT tenant_id FROM github_integration')) {
      const client = this.clientFor(tenant);
      if (!client) continue;
      const step = async (fn: () => Promise<unknown>) => { try { await fn(); } catch { /* each module records its own errors */ } };
      if ((this.reposAt.get(tenant) ?? 0) + REPOS_EVERY_MS <= this.now()) {
        this.reposAt.set(tenant, this.now());
        await step(async () => {
          const r = await refreshInstallationRepos(this.hub.store, tenant, client, this.now);
          if (r.ok && r.removed.length) this.hub.enforceGitScope(tenant);
        });
      }
      await step(() => this.refreshRulesets(tenant, client));
      await step(() => this.resolver.run(tenant, client));
      await step(() => this.verifier.run(tenant, client));
      await step(() => this.poller.run(tenant, client));
      await step(() => this.merger.run(tenant, client));
      await step(async () => this.hub.openReviews(tenant));
    }
    this.hub.schedule();
  }

  /** Keep the D23 result fresh for repos that have publishing work waiting or running. */
  private async refreshRulesets(tenant: string, client: GitHubClient): Promise<void> {
    const repos = this.hub.store.all<{ repo: string }>(`SELECT DISTINCT w.repo FROM git_workspaces w JOIN tasks t ON t.id = w.task_id
      WHERE w.tenant_id = ? AND w.publish = 'branch' AND t.status IN ('queued','running')`, tenant).map((r) => r.repo);
    for (const repo of repos) {
      const last = this.rulesets.latest(repo);
      if (!last || last.at + RULESET_REFRESH_MS <= this.now()) await this.rulesets.refresh(client, repo);
    }
  }
}

/**
 * O8d-10b: bind the configured installation to a tenant (`tenantId`, or the Hub's only tenant).
 * A changed App or installation starts from an empty repo scope (the next refresh fills it).
 * Returns the tenant id; throws when the tenant is ambiguous or unknown.
 */
export function bindInstallation(hub: Hub, cfg: { appId: string; installationId: string; tenantId: string | null }, now = Date.now()): string {
  const tenants = hub.store.all<{ id: string }>('SELECT id FROM tenants').map((t) => t.id);
  const tenant = cfg.tenantId ?? (tenants.length === 1 ? tenants[0]! : null);
  if (!tenant) throw new Error(tenants.length ? 'several tenants: set FLEET_GITHUB_TENANT' : 'no tenant yet: bootstrap the owner first');
  if (!tenants.includes(tenant)) throw new Error('FLEET_GITHUB_TENANT is not a tenant of this Hub');
  hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,'[]',?,?)
    ON CONFLICT (tenant_id) DO UPDATE SET
      repos = CASE WHEN app_id = excluded.app_id AND installation_id = excluded.installation_id THEN repos ELSE '[]' END,
      app_id = excluded.app_id, installation_id = excluded.installation_id, updated_at = excluded.updated_at`,
  tenant, cfg.appId, cfg.installationId, now, now);
  return tenant;
}
