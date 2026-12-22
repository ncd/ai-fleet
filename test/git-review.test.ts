import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../src/sim/fleet.ts';
import { GitHubClient } from '../src/hub/github/client.ts';
import { BaseResolver } from '../src/hub/github/resolve.ts';
import { PushVerifier } from '../src/hub/github/verifier.ts';
import { PrCiPoller } from '../src/hub/github/pulls.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { GitServer } from './support/git-server.ts';

// O8f-1: SHA-bound review approvals in the Inbox; a branch move makes a review stale.
const APP = 'github.com/acme/app';

describe('O8F-1 SHA-bound review approvals', () => {
  let git: GitServer;
  let gh: FakeGitHub;
  let f: Fleet;
  let client: GitHubClient;
  let job: string;
  let clock = Date.now();
  const ws = (id: string) => ({ ...f.hub.store.get<any>('SELECT state, remote_head_sha, reviewed_sha, review_approval_id, branch FROM git_workspaces WHERE task_id = ?', id)! });
  const reviews = async () => (await f.owner.call<any[]>('approval_list', { jobId: job })).filter((a) => a.requestedBy === 'hub:review');
  /** A Git task published by the node and verified on GitHub. */
  const verified = async (file: string) => {
    const t = await f.owner.call<any>('task_create', { jobId: job, title: `write ${file}`, kind: 'execution', spec: { prompt: `write ${file}\n<<<\n${file}\n>>>\n` },
      git: { repo: APP, baseRef: 'main', publish: 'branch' } });
    await new BaseResolver(f.hub).run(f.tenantId, client);
    await f.waitFor(async () => (await f.owner.call<any>('task_get', { taskId: t.id })).status === 'completed' || null, 'task', 20_000);
    clock = f.hub.store.get<any>('SELECT updated_at FROM git_workspaces WHERE task_id = ?', t.id).updated_at + 5_000;
    assert.equal((await new PushVerifier(f.hub, () => clock).run(f.tenantId, client)).published, 1);
    return t.id as string;
  };

  before(async () => {
    git = await GitServer.start({ anonymousPush: true });
    git.createRepo('acme/app');
    const keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
    gh.addInstallation(77, 'acme', ['acme/app']);
    client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url });
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'g', policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: git.gitUrl('acme/app') }] } } }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([APP]), Date.now(), Date.now());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
    job = (await f.owner.call('job_create', { title: 'review', allowedRepos: [APP] })).id;
  });
  after(async () => {
    await f.teardown();
    await gh.stop();
    await git.stop();
  });

  it('asks for a review of the exact verified SHA; approving marks exactly that SHA reviewed; a replay is refused', async () => {
    const id = await verified('one.txt');
    const sha = ws(id).remote_head_sha;
    const [r] = await reviews();
    assert.equal(r.taskId, id);
    assert.deepEqual(r.options.map((o: any) => o.id), [`approve-${sha}`, 'changes']);
    assert.match(r.question, new RegExp(`branch ${ws(id).branch.replace(/\//g, '\\/')}`));
    assert.equal(ws(id).review_approval_id, r.id);
    assert.deepEqual(f.hub.openReviews(f.tenantId), [], 'one review per head');
    // A job token can never answer it (owner only).
    await f.owner.call('approval_answer', { approvalId: r.id, choices: [`approve-${sha}`] });
    assert.deepEqual([ws(id).state, ws(id).reviewed_sha], ['reviewed', sha]);
    await assert.rejects(f.owner.call('approval_answer', { approvalId: r.id, choices: [`approve-${sha}`] }), /approval is answered/);
  });

  it('a push to the branch on GitHub makes the review stale and asks again for the new SHA', async () => {
    const id = await verified('two.txt');
    const old = ws(id).remote_head_sha;
    const first = (await reviews()).find((a) => a.taskId === id);
    // The owner (or anyone with access) pushes a fixup to the task branch on GitHub.
    const moved = git.commit('acme/app', ws(id).branch, { 'fixup.txt': 'x\n' }, 'fixup');
    clock += 1;
    await new PrCiPoller(f.hub, () => clock).run(f.tenantId, client);
    assert.deepEqual([ws(id).state, ws(id).remote_head_sha, ws(id).reviewed_sha], ['remote_published', moved, null]);
    const again = (await reviews()).filter((a) => a.taskId === id);
    assert.deepEqual(again.map((a) => a.status).sort(), ['cancelled', 'pending']);
    await assert.rejects(f.owner.call('approval_answer', { approvalId: first.id, choices: [`approve-${old}`] }), /approval is cancelled/);
    const fresh = again.find((a) => a.status === 'pending');
    assert.deepEqual(fresh.options[0].id, `approve-${moved}`);
    // "Request changes" changes nothing.
    await f.owner.call('approval_answer', { approvalId: fresh.id, choices: ['changes'], text: 'please rename' });
    assert.equal(ws(id).state, 'remote_published');
  });

  it('a review answered after the head changed (not yet seen by the poller) is refused as stale', async () => {
    const id = await verified('three.txt');
    const r = (await reviews()).find((a) => a.taskId === id && a.status === 'pending');
    f.hub.store.run(`UPDATE git_workspaces SET remote_head_sha = ? WHERE task_id = ?`, 'f'.repeat(40), id);
    await assert.rejects(f.owner.call('approval_answer', { approvalId: r.id, choices: [r.options[0].id] }), /stale_review/);
    assert.equal(ws(id).state, 'remote_published');
    assert.equal((await f.owner.call<any>('approval_get', { approvalId: r.id }).catch(() => null))?.status ?? (await reviews()).find((a) => a.id === r.id).status, 'cancelled');
  });
});
