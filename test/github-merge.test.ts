import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Fleet } from '../src/sim/fleet.ts';
import { GitHubClient } from '../src/hub/github/client.ts';
import { MergeVerifier } from '../src/hub/github/merge.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { fixtureGit, GitServer } from './support/git-server.ts';

// O8d-9: `merged` only when GitHub shows that the reviewed SHA is in main (16.14).
const REPOS = ['m1', 'm2', 'm3', 'm4'].map((n) => `github.com/acme/${n}`);

describe('O8D-9 merge verification', () => {
  let git: GitServer;
  let gh: FakeGitHub;
  let f: Fleet;
  let client: GitHubClient;
  let job: string;
  let clock = 1_000_000;
  const ws = (id: string) => ({ ...f.hub.store.get<any>('SELECT state, merge_sha FROM git_workspaces WHERE task_id = ?', id)! });
  /** Repo `name` with main at seed and the task branch one commit ahead (the reviewed SHA). */
  const reviewed = async (name: string) => {
    const repo = `github.com/acme/${name}`;
    const seed = git.createRepo(`acme/${name}`);
    const t = await f.owner.call<any>('task_create', { jobId: job, title: name, kind: 'execution', spec: { prompt: 'run python3 -c "print(1)"\n' }, git: { repo, baseRef: 'main', publish: 'branch' } });
    const branch = f.hub.store.get<any>('SELECT branch FROM git_workspaces WHERE task_id = ?', t.id)!.branch as string;
    const sha = git.commit(`acme/${name}`, branch, { 'work.txt': `${name}\n` }, 'task', 'main');
    f.hub.store.run(`UPDATE git_workspaces SET state = 'reviewed', base_sha = ?, head_sha = ?, remote_head_sha = ?, reviewed_sha = ? WHERE task_id = ?`, seed, sha, sha, sha, t.id);
    f.hub.store.run(`UPDATE tasks SET status = 'completed' WHERE id = ?`, t.id);
    return { id: t.id as string, branch, sha, bare: path.join(git.root, `acme/${name}.git`) };
  };
  const pr = (name: string, branch: string, sha: string, merge: string | null) =>
    gh.addPull(`acme/${name}`, { number: 1, state: 'closed', title: 't', head: { ref: branch, sha }, base: { ref: 'main' }, merged_at: merge ? '2026-12-22T00:00:00Z' : null, merge_commit_sha: merge });

  before(async () => {
    git = await GitServer.start();
    const keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
    gh.addInstallation(77, 'acme', REPOS.map((r) => r.slice('github.com/'.length)));
    client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url });
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'g', policy: { git: { repos: REPOS.map((repo) => ({ repo, access: 'push-fleet' as const, remote: 'git://127.0.0.1:9/x.git' })) } } }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify(REPOS), Date.now(), Date.now());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
    job = (await f.owner.call('job_create', { title: 'merge', allowedRepos: REPOS })).id;
  });
  after(async () => {
    await f.teardown();
    await gh.stop();
    await git.stop();
  });

  it('a merged PR whose merge contains the reviewed SHA → merged with merge_sha', async () => {
    const r = await reviewed('m1');
    const v = new MergeVerifier(f.hub, () => clock);
    assert.deepEqual(await v.run(f.tenantId, client), { checked: 1, merged: 0, errors: 0 }, 'nothing merged yet');
    // The owner merges in GitHub: main now contains the reviewed commit (a merge commit on top).
    fixtureGit(r.bare, ['update-ref', 'refs/heads/main', r.sha]);
    const mergeCommit = git.commit('acme/m1', 'main', { 'merge.txt': 'm\n' }, 'Merge pull request #1');
    pr('m1', r.branch, r.sha, mergeCommit);
    clock += 2 * 60_000;
    assert.equal((await v.run(f.tenantId, client)).merged, 1);
    assert.deepEqual(ws(r.id), { state: 'merged', merge_sha: mergeCommit });
    const audit = JSON.parse(f.hub.store.get<any>(`SELECT data FROM audit WHERE action = 'git.merged' AND target = ?`, r.id).data);
    assert.equal(audit.via, 'pull_request');
  });

  it('a merged PR whose merge does not contain the reviewed SHA is not merged', async () => {
    const r = await reviewed('m2');
    const squash = git.commit('acme/m2', 'main', { 'work.txt': 'different content\n' }, 'Squash: something else'); // main moves, without r.sha
    pr('m2', r.branch, r.sha, squash);
    const v = new MergeVerifier(f.hub, () => clock);
    assert.equal((await v.run(f.tenantId, client)).merged, 0);
    assert.deepEqual(ws(r.id), { state: 'reviewed', merge_sha: null });
  });

  it('main containing the reviewed SHA (fast-forward, no PR) → merged with main tip', async () => {
    const r = await reviewed('m3');
    fixtureGit(r.bare, ['update-ref', 'refs/heads/main', r.sha]);
    const v = new MergeVerifier(f.hub, () => clock);
    assert.equal((await v.run(f.tenantId, client)).merged, 1);
    assert.deepEqual(ws(r.id), { state: 'merged', merge_sha: r.sha });
  });

  it('errors change nothing; only reviewed workspaces are considered', async () => {
    const r = await reviewed('m4');
    fixtureGit(r.bare, ['update-ref', 'refs/heads/main', r.sha]);
    const v = new MergeVerifier(f.hub, () => clock);
    gh.inject(/compare\//, { status: 502 }, { times: Infinity });
    try {
      assert.deepEqual(await v.run(f.tenantId, client), { checked: 2, merged: 0, errors: 2 }, 'm2 (still reviewed) and m4');
      assert.equal(ws(r.id).state, 'reviewed');
    } finally {
      gh.clearFaults();
    }
    f.hub.store.run(`UPDATE git_workspaces SET state = 'remote_published' WHERE task_id = ?`, r.id);
    clock += 2 * 60_000;
    await v.run(f.tenantId, client);
    assert.deepEqual(ws(r.id), { state: 'remote_published', merge_sha: null }, 'not reviewed → never merged, even though main contains it');
  });
});
