import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../src/sim/fleet.ts';
import { GitHubClient } from '../src/hub/github/client.ts';
import { refreshInstallationRepos } from '../src/hub/github/repos.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { GitServer } from './support/git-server.ts';

// O8d-6 (A-10, MINOR-2): when a repo leaves the installation mid-run, queued Git tasks wait with the
// reason and running attempts are cancelled; their later claims are refused.
const APP = 'github.com/acme/app';

describe('O8D-6 scope revocation', () => {
  let git: GitServer;
  let gh: FakeGitHub;
  let f: Fleet;
  let client: GitHubClient;
  let job: string;
  let seed: string;
  const task = (id: string) => f.owner.call<any>('task_get', { taskId: id });
  const gitTask = async (prompt: string, extra: Record<string, unknown> = {}) => {
    const t = await f.owner.call<any>('task_create', { jobId: job, title: 'slow', kind: 'execution', spec: { prompt }, git: { repo: APP, baseRef: 'main' }, ...extra });
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id);
    return t.id as string;
  };

  before(async () => {
    git = await GitServer.start();
    seed = git.createRepo('acme/app');
    const keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
    gh.addInstallation(77, 'acme', ['acme/app']);
    client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url });
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'g', policy: { git: { repos: [{ repo: APP, access: 'read', remote: git.gitUrl('acme/app') }] } } }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([APP]), Date.now(), Date.now());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
    job = (await f.owner.call('job_create', { title: 'revoke', allowedRepos: [APP] })).id;
  });
  after(async () => {
    await f.teardown();
    await gh.stop();
    await git.stop();
  });

  it('cancels the running attempt, fails the task with the reason, and refuses its later claims', async () => {
    const running = await gitTask('write a.txt\n<<<\na\n>>>\nrun python3 -c "import time; time.sleep(5)"\n');
    f.hub.schedule();
    const r = await f.waitFor(async () => { const t = await task(running); return t.status === 'running' ? t : null; }, 'running');
    // A Git task that is placed only after the revocation (its dependency is still running).
    await f.owner.call('task_create', { jobId: job, key: 'gate', title: 'gate', kind: 'execution', spec: { prompt: 'run python3 -c "import time; time.sleep(4)"\n' } });
    const queued = await gitTask('run python3 -c "print(1)"\n', { dependsOn: ['gate'] });
    gh.setRepos(77, []);
    assert.deepEqual((await refreshInstallationRepos(f.hub.store, f.tenantId, client) as any).removed, [APP]);
    assert.deepEqual(f.hub.enforceGitScope(f.tenantId), [running]);
    const t = await task(running);
    assert.equal(t.status, 'failed');
    assert.match(t.error, /^git_scope_revoked: repo github\.com\/acme\/app is no longer in the GitHub installation/);
    const s = f.hub.store.get<any>('SELECT desired FROM sessions WHERE id = ?', r.session.id)!;
    assert.equal(s.desired, 'cancelled');
    // A claim from the cancelled attempt is refused (and never stored).
    const node = f.hub.store.get<any>('SELECT * FROM nodes WHERE id = ?', r.session.nodeId);
    const sess = f.hub.store.get<any>('SELECT * FROM sessions WHERE id = ?', r.session.id);
    const branch = f.hub.store.get<any>('SELECT branch FROM git_workspaces WHERE task_id = ?', running)!.branch;
    assert.equal((f.hub as any).applyGitClaimFor(node, sess, { kind: 'commit', repo: APP, branch, parentSha: seed, headSha: 'a'.repeat(40) }), 'attempt_cancelled');
    // The node stops; the task stays failed (terminal statuses are final).
    await f.waitFor(async () => (await f.hub.store.get<any>('SELECT state FROM sessions WHERE id = ?', r.session.id))?.state === 'cancelled' || null, 'session cancelled', 15_000);
    assert.equal((await task(running)).status, 'failed');
    // Once its dependency completes, the Git task waits with the reason instead of starting.
    const q = await f.waitFor(async () => { const x = await task(queued); return x.waitReason?.includes('GitHub installation') ? x : null; }, 'queued waits');
    assert.deepEqual([q.status, q.session], ['queued', null]);
    assert.equal(f.hub.store.all(`SELECT id FROM audit WHERE action = 'git.scope_revoked'`).length, 1);
    assert.deepEqual(f.hub.enforceGitScope(f.tenantId), [], 'idempotent');
    // Scope back: the queued task runs.
    gh.setRepos(77, ['acme/app']);
    await refreshInstallationRepos(f.hub.store, f.tenantId, client);
    f.hub.schedule();
    assert.equal((await f.waitFor(async () => { const x = await task(queued); return ['completed', 'failed'].includes(x.status) ? x : null; }, 'queued runs')).status, 'completed');
  });
});
