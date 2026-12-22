import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../src/sim/fleet.ts';
import { GitHubClient } from '../src/hub/github/client.ts';
import { ciStateOf, PrCiPoller } from '../src/hub/github/pulls.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { GitServer } from './support/git-server.ts';

// O8d-8: PR and CI state of verified branches, from (fake) GitHub, on a fake clock.
const APP = 'github.com/acme/app';

describe('O8D-8 PR and CI polling', () => {
  let git: GitServer;
  let gh: FakeGitHub;
  let f: Fleet;
  let client: GitHubClient;
  let job: string;
  let head: string;
  let clock = 1_000_000;
  const ws = (id: string) => f.hub.store.get<any>('SELECT state, pr_number, pr_state, ci_state FROM git_workspaces WHERE task_id = ?', id)!;
  /** A task whose branch the verifier has confirmed (state set as O8d-5 would). */
  const published = async () => {
    const t = await f.owner.call<any>('task_create', { jobId: job, title: 'x', kind: 'execution', spec: { prompt: 'run python3 -c "print(1)"\n' }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
    const branch = f.hub.store.get<any>('SELECT branch FROM git_workspaces WHERE task_id = ?', t.id)!.branch;
    f.hub.store.run(`UPDATE git_workspaces SET state = 'remote_published', base_sha = ?, head_sha = ?, remote_head_sha = ? WHERE task_id = ?`, head, head, head, t.id);
    f.hub.store.run(`UPDATE tasks SET status = 'completed' WHERE id = ?`, t.id);
    return { id: t.id as string, branch: branch as string };
  };

  before(async () => {
    git = await GitServer.start();
    head = git.createRepo('acme/app');
    const keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
    gh.addInstallation(77, 'acme', ['acme/app']);
    client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url });
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'g', policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: 'git://127.0.0.1:9/x.git' }] } } }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([APP]), Date.now(), Date.now());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
    job = (await f.owner.call('job_create', { title: 'pr', allowedRepos: [APP] })).id;
  });
  after(async () => {
    await f.teardown();
    await gh.stop();
    await git.stop();
  });

  it('classifies check runs', () => {
    assert.equal(ciStateOf([]), 'none');
    assert.equal(ciStateOf([{ status: 'completed', conclusion: 'success' }, { status: 'in_progress', conclusion: null }]), 'pending');
    assert.equal(ciStateOf([{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'skipped' }]), 'success');
    assert.equal(ciStateOf([{ status: 'in_progress', conclusion: null }, { status: 'completed', conclusion: 'failure' }]), 'failure');
    assert.equal(ciStateOf([{ status: 'completed', conclusion: 'timed_out' }]), 'failure');
  });

  it('tracks the PR and CI of a verified branch every 2 min while the job is open', async () => {
    const { id, branch } = await published();
    const p = new PrCiPoller(f.hub, () => clock);
    assert.deepEqual(await p.run(f.tenantId, client), { checked: 1, changed: 1, errors: 0 });
    assert.deepEqual([ws(id).pr_number, ws(id).pr_state, ws(id).ci_state], [null, null, 'none']);
    gh.addPull('acme/app', { number: 3, state: 'open', title: 't', head: { ref: branch, sha: head }, base: { ref: 'main' }, merged_at: null, merge_commit_sha: null });
    gh.addPull('acme/app', { number: 2, state: 'closed', title: 'old', head: { ref: branch, sha: head }, base: { ref: 'main' }, merged_at: null, merge_commit_sha: null });
    gh.addPull('acme/app', { number: 9, state: 'open', title: 'other', head: { ref: 'unrelated', sha: head }, base: { ref: 'main' }, merged_at: null, merge_commit_sha: null });
    gh.setCheckRuns('acme/app', head, [{ name: 'ci', status: 'in_progress', conclusion: null }]);
    clock += 60_000;
    assert.equal((await p.run(f.tenantId, client)).checked, 0, 'not before 2 min');
    clock += 60_000;
    await p.run(f.tenantId, client);
    assert.deepEqual([ws(id).pr_number, ws(id).pr_state, ws(id).ci_state], [3, 'open', 'pending']);
    gh.setCheckRuns('acme/app', head, [{ name: 'ci', status: 'completed', conclusion: 'success' }]);
    gh.addPull('acme/app', { number: 3, state: 'closed', title: 't', head: { ref: branch, sha: head }, base: { ref: 'main' }, merged_at: '2026-12-22T00:00:00Z', merge_commit_sha: head });
    clock += 2 * 60_000;
    await p.run(f.tenantId, client);
    assert.deepEqual([ws(id).pr_state, ws(id).ci_state, ws(id).state], ['merged', 'success', 'remote_published'], 'a merged PR alone does not set merged (O8d-9)');
  });

  it('polls every 15 min when the job is closed; errors change nothing', async () => {
    const { id } = await published();
    const p = new PrCiPoller(f.hub, () => clock);
    await p.run(f.tenantId, client);
    f.hub.store.run(`UPDATE jobs SET status = 'closed' WHERE id = ?`, job);
    try {
      clock += 3 * 60_000;
      assert.equal((await p.run(f.tenantId, client)).checked, 0);
      const before = ws(id);
      gh.inject(/check-runs$/, { status: 502 }, { times: Infinity });
      clock += 13 * 60_000;
      assert.deepEqual(await p.run(f.tenantId, client), { checked: 2, changed: 0, errors: 2 });
      assert.deepEqual(ws(id), before);
    } finally {
      gh.clearFaults();
      f.hub.store.run(`UPDATE jobs SET status = 'open' WHERE id = ?`, job);
    }
  });
});
