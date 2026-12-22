import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../src/sim/fleet.ts';
import { GitHubClient } from '../src/hub/github/client.ts';
import { checkMainRuleset, RulesetMonitor } from '../src/hub/github/ruleset.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { GitServer } from './support/git-server.ts';

// O8d-7: D23 `main` ruleset verification against the fake GitHub API (plan-o8 16.14 cases).
const REPO = 'github.com/acme/app';
const rule = (type: string, ruleset_id: number) => ({ type, ruleset_id, ruleset_source_type: 'Repository', ruleset_source: 'acme/app' });
const ruleset = (id: number, over: Record<string, unknown> = {}) => ({ id, name: `rs${id}`, target: 'branch', enforcement: 'active', bypass_actors: [], ...over });

describe('O8D-7 main ruleset verification (D23)', () => {
  let gh: FakeGitHub;
  let client: GitHubClient;
  const setup = (rules: unknown[], rulesets: Record<string, unknown>[]) => {
    gh.setBranchRules('acme/app', 'main', rules);
    for (const r of rulesets) gh.setRuleset('acme/app', r as any);
  };
  const good = () => setup([rule('pull_request', 1), rule('non_fast_forward', 1), rule('deletion', 1)], [ruleset(1)]);

  before(async () => {
    const keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey });
    gh.addInstallation(77, 'acme', ['acme/app']);
    client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url, timeoutMs: 300 });
  });
  after(async () => {
    await gh.stop();
  });

  it('only the full set passes', async () => {
    good();
    const r = await checkMainRuleset(client, REPO);
    assert.equal(r.verified, true);
    assert.deepEqual((r as any).rulesetIds, [1]);
    // Rules spread over two active rulesets also pass.
    setup([rule('pull_request', 2), rule('non_fast_forward', 3), rule('deletion', 3)], [ruleset(2), ruleset(3)]);
    assert.deepEqual((await checkMainRuleset(client, REPO) as any).rulesetIds, [2, 3]);
  });

  it('fails closed on each 16.14 case, naming the reason', async () => {
    const cases: [string, () => void, RegExp][] = [
      ['no ruleset', () => setup([], []), /^no_ruleset$/],
      ['evaluate', () => setup([rule('pull_request', 4), rule('non_fast_forward', 4), rule('deletion', 4)], [ruleset(4, { enforcement: 'evaluate' })]), /^not_enforced:pull_request$/],
      ['disabled', () => setup([rule('pull_request', 5), rule('non_fast_forward', 5), rule('deletion', 5)], [ruleset(5, { enforcement: 'disabled' })]), /^not_enforced:/],
      ['missing pull_request', () => setup([rule('non_fast_forward', 1), rule('deletion', 1)], [ruleset(1)]), /^missing_rule:pull_request$/],
      ['missing non_fast_forward', () => setup([rule('pull_request', 1), rule('deletion', 1)], [ruleset(1)]), /^missing_rule:non_fast_forward$/],
      ['missing deletion', () => setup([rule('pull_request', 1), rule('non_fast_forward', 1)], [ruleset(1)]), /^missing_rule:deletion$/],
      ...['RepositoryRole', 'Team', 'Integration', 'DeployKey', 'OrganizationAdmin'].map((actor_type) => [`bypass ${actor_type}`,
        () => setup([rule('pull_request', 6), rule('non_fast_forward', 6), rule('deletion', 6)], [ruleset(6, { bypass_actors: [{ actor_id: 1, actor_type, bypass_mode: 'always' }] })]),
        new RegExp(`^bypass_actor:${actor_type}:ruleset_6$`)] as [string, () => void, RegExp]),
      ['bypass_actors not visible', () => setup([rule('pull_request', 7), rule('non_fast_forward', 7), rule('deletion', 7)], [{ id: 7, enforcement: 'active' }]), /^bypass_actors_not_visible$/],
      ['inherited org ruleset with a bypass', () => setup([rule('pull_request', 1), rule('non_fast_forward', 1), rule('deletion', 1), { ...rule('deletion', 8), ruleset_source_type: 'Organization', ruleset_source: 'acme' }],
        [ruleset(1), ruleset(8, { source_type: 'Organization', bypass_actors: [{ actor_id: 2, actor_type: 'OrganizationAdmin', bypass_mode: 'always' }] })]), /^bypass_actor:OrganizationAdmin:ruleset_8$/],
    ];
    for (const [name, arrange, reason] of cases) {
      arrange();
      const r = await checkMainRuleset(client, REPO);
      assert.equal(r.verified, false, name);
      assert.match((r as any).reason, reason, name);
    }
    good();
    for (const [fault, reason] of [[{ status: 403 }, /^unverifiable:forbidden$/], [{ status: 404 }, /^unverifiable:not_found$/], [{ hang: true }, /^unverifiable:timeout$/], [{ malformed: true }, /^unverifiable:malformed$/]] as const) {
      gh.inject(/rules\/branches\/main$/, fault as any);
      assert.match((await checkMainRuleset(client, REPO) as any).reason, reason);
    }
    gh.inject(/rulesets\/1$/, { status: 404 });
    assert.match((await checkMainRuleset(client, REPO) as any).reason, /^unverifiable:not_found$/, 'a named ruleset that cannot be read');
  });

  it('the monitor gates publishing: never verified, unverified, or older than 5 min → wait', async () => {
    let clock = 1_000_000;
    const changes: string[] = [];
    const m = new RulesetMonitor({ now: () => clock, onChange: (repo, r) => changes.push(r.verified ? 'verified' : (r as any).reason) });
    assert.match(m.gate(REPO)!, /not been verified/);
    good();
    await m.refresh(client, REPO);
    assert.equal(m.gate(REPO), null);
    clock += 5 * 60_000 + 1;
    assert.match(m.gate(REPO)!, /older than 5 min/);
    setup([rule('pull_request', 1), rule('non_fast_forward', 1)], [ruleset(1)]);
    await m.refresh(client, REPO);
    assert.match(m.gate(REPO)!, /publishing paused, main ruleset unverified \(missing_rule:deletion\)/);
    await m.refresh(client, REPO);
    assert.deepEqual(changes, ['verified', 'missing_rule:deletion'], 'changes reported once');
  });
});

describe('O8D-7 the Hub holds publishing tasks behind the gate', () => {
  it('a publish: branch task waits with the gate reason; publish: none is not gated', async () => {
    const git = await GitServer.start();
    const seed = git.createRepo('acme/app');
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'g', policy: { git: { repos: [{ repo: REPO, access: 'push-fleet', remote: git.gitUrl('acme/app') }] } } }] });
    try {
      f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([REPO]), Date.now(), Date.now());
      await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
      const job = (await f.owner.call('job_create', { title: 'gate', allowedRepos: [REPO] })).id;
      let reason: string | null = 'git: publishing paused (test)';
      f.hub.setGitPublishGate(() => reason);
      const mk = async (publish: string) => {
        const t = await f.owner.call<any>('task_create', { jobId: job, title: publish, kind: 'execution', spec: { prompt: 'run python3 -c "print(1)"\n' }, git: { repo: REPO, baseRef: 'main', publish } });
        f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id);
        return t.id;
      };
      const pub = await mk('branch');
      const plain = await mk('none');
      f.hub.schedule();
      const done = (id: string) => f.waitFor(async () => { const x = await f.owner.call<any>('task_get', { taskId: id }); return ['completed', 'failed'].includes(x.status) ? x : null; }, 'done', 20_000);
      assert.equal((await done(plain)).status, 'completed');
      const waiting = await f.owner.call<any>('task_get', { taskId: pub });
      assert.deepEqual([waiting.status, waiting.waitReason], ['queued', 'git: publishing paused (test)']);
      reason = null;
      f.hub.schedule();
      assert.equal((await done(pub)).status, 'completed');
    } finally {
      f.hub.setGitPublishGate(null);
      await f.teardown();
      await git.stop();
    }
  });
});
