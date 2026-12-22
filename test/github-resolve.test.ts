import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../src/sim/fleet.ts';
import { GitHubClient } from '../src/hub/github/client.ts';
import { BaseResolver } from '../src/hub/github/resolve.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { GitServer } from './support/git-server.ts';

// O8d-4: base_sha comes from (fake) GitHub; the O8a gate then dispatches to a real node.
const APP = 'github.com/acme/app';

describe('O8D-4 base_sha resolution', () => {
  let git: GitServer;
  let gh: FakeGitHub;
  let f: Fleet;
  let client: GitHubClient;
  let job: string;
  let tip: string;
  let old: string;
  let clock = Date.now();
  let resolver: BaseResolver;
  const task = (id: string) => f.owner.call<any>('task_get', { taskId: id });
  const gitTask = (baseRef: string, extra: Record<string, unknown> = {}) => f.owner.call<any>('task_create', { jobId: job, title: `from ${baseRef}`, kind: 'execution',
    spec: { prompt: 'run python3 -c "print(open(\'README.md\').read())"\n' }, git: { repo: APP, baseRef }, ...extra });
  const ws = (id: string) => f.hub.store.get<any>('SELECT base_sha, state FROM git_workspaces WHERE task_id = ?', id)!;
  const until = (id: string, statuses: string[]) => f.waitFor(async () => { const t = await task(id); return statuses.includes(t.status) ? t : null; }, statuses.join('|'), 20_000);

  before(async () => {
    git = await GitServer.start();
    old = git.createRepo('acme/app', { files: { 'README.md': '# v1\n' } });
    tip = git.commit('acme/app', 'main', { 'README.md': '# v2\n' });
    const keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
    gh.addInstallation(77, 'acme', ['acme/app']);
    client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url });
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'g', policy: { git: { repos: [{ repo: APP, access: 'read', remote: git.gitUrl('acme/app') }] } } }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([APP]), Date.now(), Date.now());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
    job = (await f.owner.call('job_create', { title: 'resolve', allowedRepos: [APP] })).id;
    resolver = new BaseResolver(f.hub, () => clock);
  });
  after(async () => {
    await f.teardown();
    await gh.stop();
    await git.stop();
  });

  it('resolves a branch to its tip and a full SHA to itself; the tasks then run on the node', async () => {
    const a = await gitTask('main');
    const b = await gitTask(old);
    assert.equal(ws(a.id).base_sha, null);
    assert.deepEqual(await resolver.run(f.tenantId, client), { resolved: 2, failed: 0, deferred: 0 });
    assert.equal(ws(a.id).base_sha, tip);
    assert.equal(ws(b.id).base_sha, old);
    const [da, db] = [await until(a.id, ['completed', 'failed']), await until(b.id, ['completed', 'failed'])];
    assert.equal(da.status, 'completed', da.error);
    assert.match(da.summary, /# v2/);
    assert.match(db.summary, /# v1/, 'the pinned SHA, not the branch tip');
    assert.equal(f.hub.store.all(`SELECT id FROM audit WHERE action = 'git.base_resolved'`).length, 2);
    assert.deepEqual(await resolver.run(f.tenantId, client), { resolved: 0, failed: 0, deferred: 0 }, 'nothing left to resolve');
  });

  it('a missing branch or commit fails the task with base_ref_not_found; dependents follow', async () => {
    const missing = await gitTask('no-such-branch', { key: 'missing' });
    const dep = await f.owner.call<any>('task_create', { jobId: job, title: 'after', kind: 'execution', spec: { prompt: 'run python3 -c "print(1)"\n' }, dependsOn: ['missing'] });
    const ghost = await gitTask('d'.repeat(40));
    const r = await resolver.run(f.tenantId, client);
    assert.equal(r.failed, 2);
    for (const id of [missing.id, ghost.id]) {
      const t = await task(id);
      assert.deepEqual([t.status, t.error], ['failed', 'base_ref_not_found']);
      assert.deepEqual([ws(id).state, ws(id).base_sha], ['pending', null], 'a retry can resolve again');
    }
    assert.equal((await task(dep.id)).status, 'cancelled');
  });

  it('transient errors wait with backoff; a rate limit holds the whole run until GitHub says so', async () => {
    const t = await gitTask('main');
    gh.inject(/git\/ref\/heads\/main$/, { status: 502 });
    assert.deepEqual(await resolver.run(f.tenantId, client), { resolved: 0, failed: 0, deferred: 1 });
    assert.equal((await task(t.id)).status, 'queued');
    assert.deepEqual(await resolver.run(f.tenantId, client), { resolved: 0, failed: 0, deferred: 1 }, 'backing off: no request');
    clock += 31_000;
    gh.inject(/git\/ref\/heads\/main$/, { rateLimit: { retryAfterSec: 120 } });
    const u = await gitTask('main');
    const r = await resolver.run(f.tenantId, client);
    assert.equal(r.resolved, 0);
    clock += 60_000;
    assert.equal((await resolver.run(f.tenantId, client)).resolved, 0, 'still inside Retry-After');
    clock += 61_000;
    assert.equal((await resolver.run(f.tenantId, client)).resolved, 2);
    for (const id of [t.id, u.id]) assert.equal((await until(id, ['completed', 'failed'])).status, 'completed');
  });
});
