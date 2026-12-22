import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../src/sim/fleet.ts';
import { GitHubClient } from '../src/hub/github/client.ts';
import { BaseResolver } from '../src/hub/github/resolve.ts';
import { PushVerifier } from '../src/hub/github/verifier.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { GitServer } from './support/git-server.ts';

// O8e-1: a dependent Git task on the same repo starts from its dependency's VERIFIED head.
const APP = 'github.com/acme/app';
const LIB = 'github.com/acme/lib';

describe('O8E-1 Git dependencies by remote_head_sha', () => {
  let git: GitServer;
  let gh: FakeGitHub;
  let f: Fleet;
  let client: GitHubClient;
  let job: string;
  const task = (id: string) => f.owner.call<any>('task_get', { taskId: id });
  const ws = (id: string) => f.hub.store.get<any>('SELECT * FROM git_workspaces WHERE task_id = ?', id)!;
  const mk = (key: string, repo: string, prompt: string, extra: Record<string, unknown> = {}, publish = 'branch') =>
    f.owner.call<any>('task_create', { jobId: job, key, title: key, kind: 'execution', spec: { prompt }, git: { repo, baseRef: 'main', publish }, ...extra });
  const until = (id: string, pred: (t: any) => boolean, what: string) => f.waitFor(async () => { const t = await task(id); return pred(t) ? t : null; }, what, 20_000);

  before(async () => {
    git = await GitServer.start({ anonymousPush: true });
    git.createRepo('acme/app', { files: { 'README.md': '# app\n' } });
    git.createRepo('acme/lib', { files: { 'README.md': '# lib\n' } });
    const keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
    gh.addInstallation(77, 'acme', ['acme/app', 'acme/lib']);
    client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url });
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'g', policy: { git: { repos: [
      { repo: APP, access: 'push-fleet', remote: git.gitUrl('acme/app') }, { repo: LIB, access: 'push-fleet', remote: git.gitUrl('acme/lib') }] } } }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([APP, LIB]), Date.now(), Date.now());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
    job = (await f.owner.call('job_create', { title: 'deps', allowedRepos: [APP, LIB] })).id;
  });
  after(async () => {
    await f.teardown();
    await gh.stop();
    await git.stop();
  });

  it('B waits while A is only claimed, then starts from A\'s verified head; a cross-repo dependent keeps its own base', async () => {
    const a = await mk('a', APP, 'write a.txt\n<<<\nfrom a\n>>>\n');
    const b = await mk('b', APP, 'run python3 -c "print(open(\'a.txt\').read())"\n', { dependsOn: ['a'] });
    const c = await mk('c', LIB, 'run python3 -c "print(open(\'README.md\').read())"\n', { dependsOn: ['a'] }, 'none');
    const resolver = new BaseResolver(f.hub);
    assert.equal((await resolver.run(f.tenantId, client)).resolved, 1, 'only A resolves on GitHub (B and C are blocked; B never will)');
    const ad = await until(a.id, (t) => ['completed', 'failed'].includes(t.status), 'a done');
    assert.equal(ad.status, 'completed', ad.error);
    assert.equal(ws(a.id).state, 'publish_claimed');
    // B is unblocked but must not start from an unverified claim.
    const bw = await until(b.id, (t) => t.waitReason?.includes('verified on GitHub'), 'b waits');
    assert.match(bw.waitReason, /waiting for dependency a to be verified on GitHub \(now publish_claimed\)/);
    assert.equal(ws(b.id).base_sha, null);
    assert.equal((await resolver.run(f.tenantId, client)).resolved, 1, 'C resolves its own base; B is skipped');
    assert.equal(ws(b.id).base_sha, null);
    // The verifier confirms A on GitHub → B gets A's head and runs on top of it.
    let clock = ws(a.id).updated_at + 5_000;
    assert.equal((await new PushVerifier(f.hub, () => clock).run(f.tenantId, client)).published, 1);
    const bd = await until(b.id, (t) => ['completed', 'failed'].includes(t.status), 'b done');
    assert.equal(bd.status, 'completed', bd.error);
    assert.match(bd.summary, /from a/);
    assert.equal(ws(b.id).base_sha, ws(a.id).remote_head_sha);
    const cd = await until(c.id, (t) => ['completed', 'failed'].includes(t.status), 'c done');
    assert.match(cd.summary, /# lib/);
    assert.notEqual(ws(c.id).base_sha, ws(a.id).remote_head_sha, 'cross-repo: no base from A');
  });

  it('refuses ambiguous or unpublishable Git bases at task_create', async () => {
    await mk('x', APP, 'run python3 -c "print(1)"\n');
    await mk('y', APP, 'run python3 -c "print(1)"\n');
    await mk('n', APP, 'run python3 -c "print(1)"\n', {}, 'none');
    await assert.rejects(mk('z', APP, 'run python3 -c "print(1)"\n', { dependsOn: ['x', 'y'] }), /at most one Git dependency of the same repo/);
    await assert.rejects(mk('w', APP, 'run python3 -c "print(1)"\n', { dependsOn: ['n'] }), /must publish its branch/);
  });
});
