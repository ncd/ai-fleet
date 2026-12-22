import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../src/sim/fleet.ts';
import { GitHubIntegration } from '../src/hub/github/integration.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { GitServer } from './support/git-server.ts';

// O8d-10a: the scheduled integration drives a publishing Git task from base to review on its own.
const APP = 'github.com/acme/app';
const rule = (type: string) => ({ type, ruleset_id: 1, ruleset_source_type: 'Repository', ruleset_source: 'acme/app' });

describe('O8D-10a scheduled GitHub integration', () => {
  it('resolves, gates publishing on the ruleset, verifies and asks for review; stop() turns it all off', async () => {
    const git = await GitServer.start({ anonymousPush: true });
    git.createRepo('acme/app');
    const keys = testAppKeys();
    const gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
    gh.addInstallation(77, 'acme', ['acme/app']);
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'g', policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: git.gitUrl('acme/app') }] } } }] });
    let offset = 0;
    const integration = new GitHubIntegration(f.hub, { key: () => keys.privateKeyPem, baseUrl: gh.url, tickMs: 100, now: () => Date.now() + offset });
    try {
      f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', '[]', Date.now(), Date.now());
      await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
      integration.start();
      // The installation scope comes from GitHub: the repo appears after the first tick.
      await f.waitFor(() => JSON.parse(f.hub.store.get<any>('SELECT repos FROM github_integration').repos).includes(APP) || null, 'repos refreshed');
      const job = (await f.owner.call('job_create', { title: 'auto', allowedRepos: [APP] })).id;
      const t = await f.owner.call<any>('task_create', { jobId: job, title: 'pub', kind: 'execution', spec: { prompt: 'write x.txt\n<<<\nx\n>>>\n' }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
      // No ruleset on main yet: publishing waits with the D23 reason.
      const waiting = await f.waitFor(async () => { const x = await f.owner.call<any>('task_get', { taskId: t.id }); return x.waitReason?.includes('ruleset') ? x : null; }, 'gated');
      assert.match(waiting.waitReason, /publishing paused, main ruleset unverified \(no_ruleset\)/);
      assert.ok(waiting.git.baseSha, 'the base was resolved on GitHub meanwhile');
      gh.setBranchRules('acme/app', 'main', [rule('pull_request'), rule('non_fast_forward'), rule('deletion')]);
      gh.setRuleset('acme/app', { id: 1, name: 'main', target: 'branch', enforcement: 'active', bypass_actors: [] });
      offset += 5 * 60_000; // the next ruleset check is due
      const done = await f.waitFor(async () => { const x = await f.owner.call<any>('task_get', { taskId: t.id }); return x.status === 'completed' ? x : null; }, 'published', 20_000);
      assert.equal(done.git.state, 'publish_claimed');
      offset += 60_000; // D25: the first check is due
      await f.waitFor(async () => (await f.owner.call<any>('task_get', { taskId: t.id })).git.state === 'remote_published' || null, 'verified', 20_000);
      const review = await f.waitFor(async () => (await f.owner.call<any[]>('approval_list', { jobId: job })).find((a) => a.requestedBy === 'hub:review') ?? null, 'review requested');
      assert.equal(review.taskId, t.id);
      assert.ok(f.hub.store.all(`SELECT id FROM audit WHERE action = 'github.ruleset_verified'`).length >= 1);
      await integration.stop();
      // Off again: no gate, no GitHub reader.
      await assert.rejects(f.owner.call('task_git_details', { taskId: t.id }), /not configured/);
      const n = gh.requests.length;
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(gh.requests.length, n, 'no GitHub calls after stop');
    } finally {
      await integration.stop();
      await f.teardown();
      await gh.stop();
      await git.stop();
    }
  });
});
