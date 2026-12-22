import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Fleet } from '../src/sim/fleet.ts';
import { fixtureGit, GitServer } from './support/git-server.ts';

// O8b-7: Git sessions end to end on a node — Hub dispatch (base SHA as O8d will set it), node fetch
// from a local git daemon, worktree, script-runner turn, agent commit, claims accepted by the Hub.
// No network beyond loopback, no credential, nothing pushed.

const APP = 'github.com/acme/app';

describe('O8B-7 Git sessions on a node', () => {
  let server: GitServer;
  let f: Fleet;
  let seed: string;
  let job: string;
  let flags: string;

  const cache = () => path.join(f.stateDir('git-node'), 'git', 'acme__app.git');
  const task = async (id: string) => f.owner.call<any>('task_get', { taskId: id });
  const until = (id: string, statuses: string[], timeoutMs = 20_000) =>
    f.waitFor(async () => { const t = await task(id); return statuses.includes(t.status) ? t : null; }, `task ${statuses.join('|')}`, timeoutMs);
  const gitEvents = (sessionId: string) => f.hub.store.all<{ data: string }>(`SELECT data FROM events WHERE session_id = ? AND type = 'git' ORDER BY seq`, sessionId)
    .map((e) => JSON.parse(e.data) as Record<string, unknown>);
  const wsRow = (taskId: string) => f.hub.store.get<any>('SELECT session_id, state, base_sha, head_sha, branch FROM git_workspaces WHERE task_id = ?', taskId)!;

  /** A Git task whose base the Hub has "resolved" (O8d stand-in), so it dispatches. */
  const gitTask = async (title: string, prompt: string, publish: 'none' | 'branch' = 'none') => {
    const t = await f.owner.call<any>('task_create', { jobId: job, title, kind: 'execution', spec: { prompt }, git: { repo: APP, baseRef: 'main', publish } });
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id);
    f.hub.schedule();
    return t;
  };

  before(async () => {
    server = await GitServer.start({ anonymousPush: true }); // push tests are not about credentials (O8c-2)
    seed = server.createRepo('acme/app', { files: { 'README.md': '# app\n' } });
    flags = mkdtempSync(path.join(tmpdir(), 'o8b7-flags-'));
    f = await Fleet.create({ mode: 'node_subscription', nodes: [
      { name: 'git-node', durable: true, policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: server.gitUrl('acme/app') }] } } },
      { name: 'plain' },
    ] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
      f.tenantId, 'app-test', 'inst-test', JSON.stringify([APP]), Date.now(), Date.now());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.name === 'git-node')?.git, 'git capabilities');
    job = (await f.owner.call('job_create', { title: 'git e2e', allowedRepos: [APP] })).id;
  });
  after(async () => {
    await f.teardown();
    await server.stop();
    rmSync(flags, { recursive: true, force: true });
  });

  it('runs a turn in a worktree at base, commits it as the node, and the Hub records local_committed', async () => {
    const t = await gitTask('write a file', 'write out.txt\n<<<\nhello from the fleet\n>>>\nrun python3 -c "print(open(\'out.txt\').read())"\n');
    const done = await until(t.id, ['completed', 'failed']);
    assert.equal(done.status, 'completed', done.error);
    assert.equal(done.session.nodeId, f.nodeIds.get('git-node'));
    const row = wsRow(t.id);
    assert.equal(row.state, 'local_committed');
    assert.equal(row.session_id, done.session.id);
    const branch = `fleet/${job}/${t.id}`;
    assert.equal(row.branch, branch);
    // The claims, in order, as the Hub stored them: workspace → commit → completion (no paths).
    const claims = gitEvents(done.session.id);
    assert.deepEqual(claims.map((c) => c.kind), ['workspace', 'commit', 'completion']);
    assert.equal(claims[1]!.parentSha, seed);
    assert.equal(claims[1]!.headSha, row.head_sha);
    assert.ok(claims.every((c) => !JSON.stringify(c).includes(f.workspaceRoot)), 'no local paths reach the Hub');
    // The commit exists on the node, by the node identity, with the file; nothing was pushed.
    const c = (args: string[]) => fixtureGit(cache(), args);
    assert.equal(c(['rev-parse', `refs/heads/${branch}`]), row.head_sha);
    assert.equal(c(['log', '-1', '--format=%an <%ae>', row.head_sha]), 'AI Fleet (git-node) <ai-fleet-git-node@noreply.invalid>');
    assert.equal(c(['show', `${row.head_sha}:out.txt`]), 'hello from the fleet');
    assert.deepEqual(c(['ls-tree', '--name-only', row.head_sha]).split('\n').sort(), ['README.md', 'out.txt']);
    assert.equal(server.head('acme/app', branch), null, 'publish: none never pushes');
  });

  it('a turn that only reads makes no commit: the workspace stays workspace_ready', async () => {
    const t = await gitTask('read only', 'run python3 -c "print(open(\'README.md\').read())"\n');
    const done = await until(t.id, ['completed', 'failed']);
    assert.equal(done.status, 'completed', done.error);
    assert.deepEqual(gitEvents(done.session.id).map((c) => c.kind), ['workspace', 'completion']);
    assert.deepEqual([wsRow(t.id).state, wsRow(t.id).head_sha], ['workspace_ready', null]);
  });

  it('a planted secret fails the session with a code; the secret is nowhere on the Hub', async () => {
    const canary = ['gh', 'p_', 'E2eCanary', 'Q'.repeat(30)].join('');
    const t = await gitTask('leak', `write leak.env\n<<<\nTOKEN=${canary}\n>>>\n`);
    const done = await until(t.id, ['failed', 'completed']);
    assert.equal(done.status, 'failed');
    assert.equal(done.error, 'git_secret_scan_failed: secret_detected');
    const last = gitEvents(done.session.id).at(-1)!;
    assert.deepEqual(last, { kind: 'failed', repo: APP, branch: `fleet/${job}/${t.id}`, stage: 'secret_scan', reason: 'secret_detected', files: 1 });
    // The Hub never stores the canary in git events or audit; the turn's own events may echo its
    // input (prompt), which is the owner's text, not something the node produced.
    const hubGit = JSON.stringify(f.hub.store.all(`SELECT data FROM events WHERE type = 'git'`)) + JSON.stringify(f.hub.store.all('SELECT * FROM audit'));
    assert.ok(!hubGit.includes(canary));
    assert.equal(wsRow(t.id).state, 'workspace_ready', 'no commit was claimed');
  });

  it('a retry on the same node starts again from base_sha in a fresh worktree', async () => {
    const flag = path.join(flags, 'retry-ok');
    // Attempt 1 leaves a file and fails; attempt 2 (flag set) writes another file and succeeds.
    const script = `import os, sys\nok = os.path.exists(${JSON.stringify(flag)})\nopen('fresh.txt' if ok else 'stale.txt', 'w').write('x')\nsys.exit(0 if ok else 1)\n`;
    const t = await gitTask('retry', `write step.py\n<<<\n${script}>>>\nrun python3 step.py\n`);
    const first = await until(t.id, ['failed', 'completed']);
    assert.equal(first.status, 'failed');
    const wsPath = path.join(f.workspaceRoot, 'jobs', job, t.id);
    assert.ok(existsSync(path.join(wsPath, 'stale.txt')), 'attempt 1 left its file behind');
    writeFileSync(flag, '1');
    await f.owner.call('task_retry', { taskId: t.id });
    const second = await f.waitFor(async () => { const x = await task(t.id); return x.status === 'completed' || (x.status === 'failed' && x.session.id !== first.session.id) ? x : null; }, 'retry');
    assert.equal(second.status, 'completed', second.error);
    assert.notEqual(second.session.id, first.session.id);
    const head = wsRow(t.id).head_sha;
    const files = fixtureGit(cache(), ['ls-tree', '--name-only', head]).split('\n').sort();
    assert.deepEqual(files, ['README.md', 'fresh.txt', 'step.py'], 'nothing from attempt 1');
    assert.equal(fixtureGit(cache(), ['rev-parse', `${head}^`]), seed, 'one commit on base');
    const worktrees = fixtureGit(cache(), ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('branch ') && l.endsWith(t.id));
    assert.equal(worktrees.length, 1);
  });

  it('an agent restart mid-session reuses the worktree instead of making a second one', async () => {
    const t = await gitTask('slow', 'write slow.txt\n<<<\nslow\n>>>\nrun python3 -c "import time; time.sleep(1.5)"\n');
    const running = await until(t.id, ['running']);
    await f.waitFor(() => gitEvents(running.session.id).some((c) => c.kind === 'workspace') || null, 'worktree made');
    await f.restartAgent('git-node', { crash: true, downMs: 100 });
    const done = await until(t.id, ['completed', 'failed'], 30_000);
    assert.equal(done.status, 'completed', done.error);
    const claims = f.hub.store.all<{ data: string }>(`SELECT e.data FROM events e JOIN sessions s ON s.id = e.session_id WHERE s.task_id = ? AND e.type = 'git'`, t.id)
      .map((e) => JSON.parse(e.data).kind);
    assert.equal(claims.filter((k) => k === 'workspace').length, 1, 'one worktree for the session');
    assert.ok(claims.includes('commit'));
    assert.equal(wsRow(t.id).state, 'local_committed');
    const branches = fixtureGit(cache(), ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('branch ') && l.endsWith(t.id));
    assert.equal(branches.length, 1);
  });

  it('publish: branch pushes the committed head; the Hub records publish_claimed (O8c)', async () => {
    const t = await gitTask('publish', 'write pub.txt\n<<<\npublished\n>>>\n', 'branch');
    const done = await until(t.id, ['completed', 'failed']);
    assert.equal(done.status, 'completed', done.error);
    const row = wsRow(t.id);
    assert.equal(row.state, 'publish_claimed', 'never further than publish_claimed without the verifier (O8d)');
    assert.deepEqual(gitEvents(done.session.id).map((c) => c.kind), ['workspace', 'commit', 'push', 'completion']);
    assert.equal(server.head('acme/app', `fleet/${job}/${t.id}`), row.head_sha);
    assert.equal(fixtureGit(path.join(server.root, 'acme/app.git'), ['show', `${row.head_sha}:pub.txt`]), 'published');
  });
});
