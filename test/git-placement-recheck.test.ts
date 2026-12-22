import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../src/sim/fleet.ts';
import path from 'node:path';
import { fixtureGit, GitServer } from './support/git-server.ts';

// G2RO-F3 (found on real GitHub in G2-ro T14): a Git attempt created while its repo was in scope (and
// the D23 gate open) waited for a node; when the node came online it was placed without a re-check.
// Placement now re-checks the scope and, for publishing tasks, the D23 gate (A-10: queued attempts wait).
const APP = 'github.com/acme/app';
const CLOSED = 'git: publishing paused, main ruleset unverified (attestation_stale:ruleset_1) (D23)';

describe('G2RO-F3 Git checks at placement', () => {
  let git: GitServer;
  let f: Fleet;
  let job: string;
  let seed: string;
  let gateOpen = true;
  const task = (id: string) => f.owner.call<any>('task_get', { taskId: id });
  const session = (taskId: string) => f.hub.store.get<any>('SELECT id, state, node_id FROM sessions WHERE task_id = ? ORDER BY created_at DESC LIMIT 1', taskId);
  const nodeOnline = async (online: boolean) => f.waitFor(async () => {
    const n = (await f.owner.call<any[]>('fleet_nodes_list')).find((x) => x.name === 'g');
    return n && n.online === online ? n : null;
  }, `node ${online ? 'online' : 'offline'}`, 20_000);
  const settle = async () => { for (let i = 0; i < 5; i++) { f.hub.schedule(); await new Promise((r) => setTimeout(r, 200)); } };

  /** A Git task whose attempt exists and waits for the (offline) node. */
  const waitingGitTask = async (publish: 'none' | 'branch') => {
    const t = await f.owner.call<any>('task_create', { jobId: job, title: `wait-${publish}`, kind: 'execution', spec: { prompt: 'write x.txt\n<<<\nx\n>>>\n' }, git: { repo: APP, baseRef: 'main', publish } });
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id);
    f.hub.schedule();
    const s = await f.waitFor(async () => { const x = session(t.id); return x && x.state === 'queued' ? x : null; }, 'attempt created, waiting for a node');
    assert.equal(s.node_id, null);
    return t.id as string;
  };

  before(async () => {
    git = await GitServer.start({ anonymousPush: true });
    seed = git.createRepo('acme/app');
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'g', policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: git.gitUrl('acme/app') }] } } }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([APP]), Date.now(), Date.now());
    f.hub.setGitPublishGate(() => (gateOpen ? null : CLOSED));
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
    job = (await f.owner.call('job_create', { title: 'placement', allowedRepos: [APP] })).id;
  });
  after(async () => {
    f.hub.setGitPublishGate(null);
    await f.teardown();
    await git.stop();
  });

  it('1. a repo removed from the installation while the attempt waits for a node: not placed, waits with the reason', async () => {
    await f.agents.get('g')!.stop();
    await nodeOnline(false);
    const id = await waitingGitTask('none');
    // Revoked while waiting. The task is not running, so enforceGitScope has nothing to cancel.
    f.hub.store.run('UPDATE github_integration SET repos = ?', '[]');
    assert.deepEqual(f.hub.enforceGitScope(f.tenantId), []);
    await f.startAgent('g');
    await nodeOnline(true);
    await settle();
    const held = await task(id);
    assert.equal(held.status, 'queued');
    assert.match(held.waitReason, /^git: repo github\.com\/acme\/app is no longer in the GitHub installation$/);
    assert.deepEqual({ ...session(id) }, { id: session(id).id, state: 'queued', node_id: null }, 'never assigned to the node');
    assert.equal(f.hub.store.get<any>(`SELECT COUNT(*) AS c FROM commands WHERE session_id = ? AND json_extract(payload,'$.type') = 'start'`, session(id).id).c, 0, 'no start command sent');
    // Back in scope: the same attempt is placed and runs.
    f.hub.store.run('UPDATE github_integration SET repos = ?', JSON.stringify([APP]));
    const done = await f.waitFor(async () => { f.hub.schedule(); const t = await task(id); return t.status === 'completed' ? t : null; }, 'runs once back in scope', 30_000);
    assert.equal(done.git.state, 'local_committed');
  });

  it('2. the D23 gate closes while a publishing attempt waits for a node: not placed, waits with the gate reason', async () => {
    await f.agents.get('g')!.stop();
    await nodeOnline(false);
    gateOpen = true;
    const id = await waitingGitTask('branch'); // created while the gate was open
    gateOpen = false; // e.g. the attested ruleset changed on GitHub
    await f.startAgent('g');
    await nodeOnline(true);
    await settle();
    const held = await task(id);
    assert.equal(held.status, 'queued');
    assert.equal(held.waitReason, CLOSED);
    assert.equal(session(id).node_id, null, 'never assigned: nothing could be pushed');
    const fleetRefs = () => fixtureGit(path.join(git.root, 'acme/app.git'), ['for-each-ref', '--format=%(refname)', 'refs/heads/fleet']).trim();
    assert.equal(fleetRefs(), '', 'no branch was pushed');
    const ev = f.hub.store.all<any>(`SELECT data FROM events WHERE session_id = ? AND type = 'waiting'`, session(id).id).map((e) => JSON.parse(e.data).reason);
    assert.ok(ev.includes(CLOSED), 'the session log says why');
    // Gate open again: the attempt is placed and publishes.
    gateOpen = true;
    const done = await f.waitFor(async () => { f.hub.schedule(); const t = await task(id); return t.status === 'completed' ? t : null; }, 'publishes once the gate is open', 30_000);
    assert.equal(done.git.state, 'publish_claimed');
    assert.equal(fleetRefs(), `refs/heads/${done.git.branch}`, 'pushed only after the gate opened');
  });

  it('3. a non-publishing task is not held by a closed D23 gate', async () => {
    await f.agents.get('g')!.stop();
    await nodeOnline(false);
    const id = await waitingGitTask('none');
    gateOpen = false;
    await f.startAgent('g');
    await nodeOnline(true);
    const done = await f.waitFor(async () => { f.hub.schedule(); const t = await task(id); return t.status === 'completed' ? t : null; }, 'publish: none runs while the gate is closed', 30_000);
    assert.equal(done.git.state, 'local_committed');
    gateOpen = true;
  });

  it('4. a Git hold reason is cleared once the gap is gone, so another blocker is not reported as Git (review finding 1)', async () => {
    await f.agents.get('g')!.stop();
    await nodeOnline(false);
    gateOpen = true;
    const id = await waitingGitTask('branch');
    gateOpen = false;
    await settle();
    assert.equal((await task(id)).waitReason, CLOSED, 'held by D23');
    // The gate opens, but the account is now exhausted: placement stops at the account check.
    const acct = f.hub.store.get<any>('SELECT account_id FROM sessions WHERE id = ?', session(id).id).account_id;
    f.hub.store.run(`UPDATE accounts SET quota_status = 'exhausted', quota_reset_at = NULL WHERE id = ?`, acct);
    gateOpen = true;
    await settle();
    assert.notEqual((await task(id)).waitReason, CLOSED, 'the stale D23 reason is gone');
    f.hub.store.run(`UPDATE accounts SET quota_status = 'available' WHERE id = ?`, acct);
    await f.startAgent('g');
    await nodeOnline(true);
    await f.waitFor(async () => { f.hub.schedule(); const t = await task(id); return t.status === 'completed' ? t : null; }, 'completes', 30_000);
  });

  it('5. an attempt assigned to a node whose start was not delivered is revoked and never starts (review finding 2)', async () => {
    const node = f.hub.store.get<any>(`SELECT id FROM nodes WHERE name = 'g'`).id;
    await f.agents.get('g')!.crash(); // the node stops polling but still looks online for a moment
    const keepOnline = setInterval(() => f.hub.store.run('UPDATE nodes SET last_seen_at = ?, online = 1 WHERE id = ?', Date.now(), node), 20);
    let id: string;
    let sid: string;
    try {
      const t = await f.owner.call<any>('task_create', { jobId: job, title: 'assigned', kind: 'execution', spec: { prompt: 'write a.txt\n<<<\na\n>>>\n' }, git: { repo: APP, baseRef: 'main', publish: 'none' } });
      id = t.id;
      f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, id);
      const s = await f.waitFor(async () => { f.hub.schedule(); const x = session(id); return x && x.state === 'assigned' ? x : null; }, 'assigned, start not delivered');
      sid = s.id;
      assert.equal((await task(id)).status, 'queued', 'an assigned attempt is still a queued task');
      // Revoked now: before this fix, enforceGitScope skipped it.
      f.hub.store.run('UPDATE github_integration SET repos = ?', '[]');
      assert.ok(f.hub.enforceGitScope(f.tenantId).includes(id), 'the assigned attempt is revoked');
    } finally {
      clearInterval(keepOnline);
    }
    const failed = await task(id!);
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /^git_scope_revoked: repo github\.com\/acme\/app is no longer in the GitHub installation/);
    // The node comes back: the undelivered start is dropped, the attempt never runs.
    await f.startAgent('g');
    await nodeOnline(true);
    const ended = await f.waitFor(async () => { const x = f.hub.store.get<any>('SELECT state, error FROM sessions WHERE id = ?', sid!); return x.state === 'cancelled' ? x : null; }, 'attempt ended', 10_000);
    assert.equal(ended.error, 'cancelled_before_start');
    assert.equal(f.hub.store.get<any>(`SELECT acked FROM commands WHERE session_id = ? AND json_extract(payload,'$.type') = 'start'`, sid!).acked, 1, 'the start was dropped, not delivered');
    assert.equal(f.hub.store.get<any>(`SELECT COUNT(*) AS c FROM events WHERE session_id = ? AND source LIKE 'node%'`, sid!).c, 0, 'the node never reported anything for it: it never started');
    assert.equal(f.hub.store.get<any>('SELECT state FROM git_workspaces WHERE task_id = ?', id!).state, 'pending', 'no Git work was claimed');
    f.hub.store.run('UPDATE github_integration SET repos = ?', JSON.stringify([APP]));
  });

  it('6. revocation never rewrites a finished task: an assigned attempt the owner cancelled stays cancelled (re-review finding 1)', async () => {
    const node = f.hub.store.get<any>(`SELECT id FROM nodes WHERE name = 'g'`).id;
    await f.agents.get('g')!.crash();
    const keepOnline = setInterval(() => f.hub.store.run('UPDATE nodes SET last_seen_at = ?, online = 1 WHERE id = ?', Date.now(), node), 20);
    let id = '';
    try {
      const t = await f.owner.call<any>('task_create', { jobId: job, title: 'cancelled', kind: 'execution', spec: { prompt: 'write c.txt\n<<<\nc\n>>>\n' }, git: { repo: APP, baseRef: 'main', publish: 'none' } });
      id = t.id;
      f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, id);
      await f.waitFor(async () => { f.hub.schedule(); const x = session(id); return x && x.state === 'assigned' ? x : null; }, 'assigned');
      await f.owner.call('task_cancel', { taskId: id });
      assert.equal((await task(id)).status, 'cancelled');
      assert.equal(session(id).state, 'assigned', 'still assigned: the node has not answered the cancel');
      f.hub.store.run('UPDATE github_integration SET repos = ?', '[]');
      assert.ok(!f.hub.enforceGitScope(f.tenantId).includes(id), 'a cancelled task is not touched');
    } finally {
      clearInterval(keepOnline);
      f.hub.store.run('UPDATE github_integration SET repos = ?', JSON.stringify([APP]));
    }
    const after = await task(id);
    assert.equal(after.status, 'cancelled');
    assert.doesNotMatch(String(after.error ?? ''), /git_scope_revoked/);
    assert.equal(f.hub.store.all<any>(`SELECT id FROM audit WHERE action = 'git.scope_revoked' AND target = ?`, id).length, 0);
    await f.startAgent('g');
    await nodeOnline(true);
  });

  it('7. a start that may have been delivered (session no longer assigned) is dropped but the session is not marked as never started (re-review finding 2)', async () => {
    const t = await f.owner.call<any>('task_create', { jobId: job, title: 'acklost', kind: 'execution', spec: { prompt: 'write l.txt\n<<<\nl\n>>>\n' }, git: { repo: APP, baseRef: 'main', publish: 'none' } });
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id);
    const s = await f.waitFor(async () => { f.hub.schedule(); const x = session(t.id); return x && x.state === 'assigned' ? x : null; }, 'assigned');
    // Simulate: the node started it (running) but its ack was lost, then the owner cancelled.
    f.hub.store.run(`UPDATE sessions SET state = 'running', desired = 'cancelled' WHERE id = ?`, s.id);
    f.hub.store.run(`UPDATE commands SET acked = 0 WHERE session_id = ? AND json_extract(payload,'$.type') = 'start'`, s.id);
    (f.hub as any).pendingCommands(f.hub.store.get<any>(`SELECT id FROM nodes WHERE name = 'g'`).id);
    const x = f.hub.store.get<any>('SELECT state, error FROM sessions WHERE id = ?', s.id);
    assert.notEqual(x.error, 'cancelled_before_start', 'not labelled as never started');
    assert.equal(f.hub.store.get<any>(`SELECT acked FROM commands WHERE session_id = ? AND json_extract(payload,'$.type') = 'start'`, s.id).acked, 1);
    await f.owner.call('task_cancel', { taskId: t.id }).catch(() => undefined);
  });
});
