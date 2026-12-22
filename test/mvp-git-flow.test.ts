import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Fleet } from '../src/sim/fleet.ts';
import { GitHubClient } from '../src/hub/github/client.ts';
import { BaseResolver } from '../src/hub/github/resolve.ts';
import { PushVerifier } from '../src/hub/github/verifier.ts';
import { PrCiPoller } from '../src/hub/github/pulls.ts';
import { MergeVerifier } from '../src/hub/github/merge.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { fixtureGit, GitServer } from './support/git-server.ts';

// O8h-1: the whole MVP Git path, with no real GitHub, credential or AI:
// orchestrator (fake CLI) → two dependent Git tasks → base resolved on (fake) GitHub → node commits
// and publishes → verified → dependent starts from the verified head → owner review in the Inbox →
// PR merged on GitHub → Hub records merged. Every transition is evidence-based.
const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fixtures', 'fake-orchestrator.mjs');
const APP = 'github.com/acme/app';

describe('O8H-1 MVP Git flow end to end', () => {
  it('goal → verified, reviewed and merged commits on GitHub', async () => {
    const git = await GitServer.start({ anonymousPush: true });
    const seed = git.createRepo('acme/app', { files: { 'README.md': '# app\n' } });
    const keys = testAppKeys();
    const gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
    gh.addInstallation(77, 'acme', ['acme/app']);
    const client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url });
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [
      { name: 'ai', claudeCode: [FAKE, 'git-chain'] },
      { name: 'coder', policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: git.gitUrl('acme/app') }] } } },
    ] });
    // Stand-in for the O8d-10 schedulers: the clock runs 1 h ahead so every check is due at once.
    const now = () => Date.now() + 3_600_000;
    const resolver = new BaseResolver(f.hub, now);
    const verifier = new PushVerifier(f.hub, now);
    const poller = new PrCiPoller(f.hub, now);
    const merger = new MergeVerifier(f.hub, now);
    const integration = async () => {
      await resolver.run(f.tenantId, client);
      await verifier.run(f.tenantId, client);
      await poller.run(f.tenantId, client);
      await merger.run(f.tenantId, client);
    };
    try {
      f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([APP]), Date.now(), Date.now());
      await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
      const { job, orchestrator } = await f.owner.call('orchestrate', { goal: 'Add the feature and document it.', allowedRepos: [APP], nodeId: f.nodeIds.get('ai') });
      const tasks = async () => Object.fromEntries((await f.owner.call<any[]>('task_list', { jobId: job.id })).map((t) => [t.key, t]));

      // A runs; B must not start before A is verified on GitHub.
      const a1 = await f.waitFor(async () => { await integration(); const t = await tasks(); return t.a?.status === 'completed' && t.b ? t : null; }, 'a completed', 30_000);
      assert.equal(a1.a.git.baseSha, seed, 'A resolved main on GitHub');
      // Order of evidence: the Hub saw A's exact commit on GitHub before B got its base.
      const done = await f.waitFor(async () => { await integration(); const t = await tasks(); return t.b?.status === 'completed' ? t : null; }, 'b completed', 30_000);
      assert.equal(done.a.git.state, 'remote_published');
      assert.equal(done.b.git.baseSha, done.a.git.remoteHeadSha, 'B built on A\'s verified head');
      assert.match(done.b.summary, /feature v1/);
      // T-6: B's verified SHAs come from this snapshot. `done` may predate B's verification.
      const verified = await f.waitFor(async () => { await integration(); const t = await tasks(); return t.b.git.state === 'remote_published' ? t : null; }, 'b verified', 20_000);
      const vb = verified.b.git;
      assert.ok(vb.remoteHeadSha && vb.diffBaseSha);
      const orch = await f.waitFor(async () => { const x = await f.owner.call<any>('task_get', { taskId: orchestrator.id }); return x.status === 'completed' ? x : null; }, 'orchestrator', 30_000);
      assert.match(orch.summary, /git chain: a=completed, b=completed/);

      // The owner reviews B (it contains A) in the Inbox, then merges B's PR in GitHub.
      const reviews = (await f.owner.call<any[]>('approval_list', { jobId: job.id, status: 'pending' })).filter((r) => r.requestedBy === 'hub:review');
      const rb = reviews.find((r) => r.taskId === done.b.id);
      assert.ok(rb && rb.git.links.compare.endsWith(`${vb.diffBaseSha}...${vb.remoteHeadSha}`));
      await f.owner.call('approval_answer', { approvalId: rb.id, choices: [rb.options[0].id] });
      assert.equal((await tasks()).b.git.state, 'reviewed');
      const bare = path.join(git.root, 'acme/app.git');
      fixtureGit(bare, ['update-ref', 'refs/heads/main', vb.remoteHeadSha]); // the owner's merge (fast-forward)
      gh.addPull('acme/app', { number: 1, state: 'closed', title: 'b', head: { ref: vb.branch, sha: vb.remoteHeadSha }, base: { ref: 'main' },
        merged_at: new Date().toISOString(), merge_commit_sha: vb.remoteHeadSha });
      const merged = await f.waitFor(async () => { await integration(); const t = await tasks(); return t.b.git.state === 'merged' ? t : null; }, 'merged', 20_000);
      assert.equal(merged.b.git.mergeSha, vb.remoteHeadSha);
      // A was never reviewed: it stays verified but not merged, even though main now contains it.
      assert.equal(merged.a.git.state, 'remote_published');

      // Evidence trail: every verified state came from the Hub's GitHub checks.
      const actions = f.hub.store.all<{ action: string }>(`SELECT action FROM audit WHERE actor LIKE 'hub:github' OR action LIKE 'git.%' ORDER BY id`).map((r) => r.action);
      for (const a of ['git.base_resolved', 'git.remote_published', 'git.base_from_dependency', 'git.review_requested', 'git.reviewed', 'git.merged']) assert.ok(actions.includes(a), a);
    } finally {
      await f.teardown();
      await gh.stop();
      await git.stop();
    }
  });
});
