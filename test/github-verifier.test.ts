import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../src/sim/fleet.ts';
import { GitHubClient } from '../src/hub/github/client.ts';
import { BaseResolver } from '../src/hub/github/resolve.ts';
import { PushVerifier } from '../src/hub/github/verifier.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { GitServer } from './support/git-server.ts';

// O8d-5: publish_claimed → remote_published only on GitHub evidence, on the D25 schedule (fake clock).
const APP = 'github.com/acme/app';

describe('O8D-5 push verifier', () => {
  let git: GitServer;
  let gh: FakeGitHub;
  let f: Fleet;
  let client: GitHubClient;
  let job: string;
  let seed: string;
  let clock = 0;
  const ws = (id: string) => f.hub.store.get<any>('SELECT * FROM git_workspaces WHERE task_id = ?', id)!;
  const claimed = async (prompt: string) => {
    const t = await f.owner.call<any>('task_create', { jobId: job, title: 'pub', kind: 'execution', spec: { prompt }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
    await new BaseResolver(f.hub).run(f.tenantId, client);
    const done = await f.waitFor(async () => { const x = await f.owner.call<any>('task_get', { taskId: t.id }); return ['completed', 'failed'].includes(x.status) ? x : null; }, 'task', 20_000);
    assert.equal(done.status, 'completed', done.error);
    assert.equal(ws(t.id).state, 'publish_claimed');
    return t.id as string;
  };
  /** A workspace that claims a publish GitHub cannot confirm (head not on the remote branch). */
  const forged = async (head: string) => {
    const id = await claimed('write x.txt\n<<<\nx\n>>>\n');
    f.hub.store.run('UPDATE git_workspaces SET head_sha = ? WHERE task_id = ?', head, id);
    return id;
  };

  before(async () => {
    git = await GitServer.start({ anonymousPush: true });
    seed = git.createRepo('acme/app');
    const keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
    gh.addInstallation(77, 'acme', ['acme/app']);
    client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url });
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'p', policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: git.gitUrl('acme/app') }] } } }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([APP]), Date.now(), Date.now());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
    job = (await f.owner.call('job_create', { title: 'verify', allowedRepos: [APP] })).id;
  });
  after(async () => {
    await f.teardown();
    await gh.stop();
    await git.stop();
  });

  it('confirms a real push 5 s after the claim and records the evidence', async () => {
    const id = await claimed('write a.txt\n<<<\na\n>>>\n');
    const v = new PushVerifier(f.hub, () => clock);
    const claimAt = ws(id).updated_at;
    clock = claimAt + 4_000;
    assert.equal((await v.run(f.tenantId, client)).checked, 0, 'not before 5 s');
    clock = claimAt + 5_000;
    assert.deepEqual(await v.run(f.tenantId, client), { checked: 1, published: 1, unverified: 0, errors: 0 });
    const w = ws(id);
    assert.equal(w.state, 'remote_published');
    assert.equal(w.remote_head_sha, w.head_sha);
    assert.equal(w.diff_base_sha, seed);
    assert.equal(w.verified_at, clock);
    const audit = JSON.parse(f.hub.store.get<{ data: string }>(`SELECT data FROM audit WHERE action = 'git.remote_published' AND target = ?`, id)!.data);
    assert.equal(audit.author, 'AI Fleet (p) <ai-fleet-p@noreply.invalid>', 'author recorded for audit only');
    assert.equal((await f.owner.call<any>('task_get', { taskId: id })).git.state, 'remote_published');
  });

  it('follows D25 without evidence: 5/15/45 s, then 2 min; publish_unverified after 10 min, then every 15 min', async () => {
    const id = await forged('e'.repeat(40));
    const v = new PushVerifier(f.hub, () => clock);
    const t0 = ws(id).updated_at;
    const checksAt = async (offsets: number[]) => {
      const out: number[] = [];
      for (const s of offsets) { clock = t0 + s * 1000; if ((await v.run(f.tenantId, client)).checked) out.push(s); }
      return out;
    };
    assert.deepEqual(await checksAt([1, 5, 6, 15, 20, 45, 100, 165, 200, 285]), [5, 15, 45, 165, 285]);
    assert.equal(ws(id).state, 'publish_claimed');
    assert.equal(ws(id).last_error, 'remote_head_differs');
    clock = t0 + 10 * 60_000 + 5_000;
    assert.equal((await v.run(f.tenantId, client)).unverified, 1);
    assert.equal(ws(id).state, 'publish_unverified');
    const t1 = clock;
    for (const [dt, expect] of [[60_000, 0], [14 * 60_000, 0], [15 * 60_000, 1]] as const) {
      clock = t1 + dt;
      assert.equal((await v.run(f.tenantId, client)).checked, expect, `+${dt}`);
    }
  });

  it('errors never move a state; a branch that does not contain the base is not evidence', async () => {
    const id = await claimed('write b.txt\n<<<\nb\n>>>\n');
    const v = new PushVerifier(f.hub, () => clock);
    const t0 = ws(id).updated_at;
    gh.inject(/git\/ref\/heads\//, { status: 502 }, { times: Infinity });
    for (const s of [5, 15, 45, 165, 11 * 60]) { clock = t0 + s * 1000; await v.run(f.tenantId, client); }
    assert.deepEqual([ws(id).state, ws(id).last_error], ['publish_claimed', 'server'], 'even past 10 min');
    gh.clearFaults();
    clock += 2 * 60_000;
    assert.equal((await v.run(f.tenantId, client)).published, 1, 'recovers when GitHub answers');

    // A branch on GitHub at the head, but the claimed base is not its ancestor.
    const other = git.createRepo('acme/unrelated');
    const id2 = await claimed('write c.txt\n<<<\nc\n>>>\n');
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', other, id2);
    clock = ws(id2).updated_at + 5_000;
    await v.run(f.tenantId, client);
    assert.deepEqual([ws(id2).state, ws(id2).last_error], ['publish_claimed', 'base_not_ancestor']);
  });
});
