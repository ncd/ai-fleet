import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Fleet } from '../src/sim/fleet.ts';
import { McpClient, McpCallError } from '../src/shared/mcp.ts';
import { sleep } from '../src/shared/http.ts';
import { statusFromSession } from '../src/hub/tasks.ts';
import { NO_AI_NODE } from '../src/hub/hub.ts';
import type { SessionState } from '../src/shared/types.ts';

// O2a: jobs/tasks over sessions, capability-based dispatch, the no-AI rule and the invariants
// I1 (task/session consistency), I2 (no duplicate execution) and I5 (no reasoning on local).
// Real Hub + real agents in this process; execution tasks run REAL python3 via the script-runner.
const rejects = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: unknown) => e instanceof McpCallError && e.code === code);
const PY = (code: string) => `run python3 -c "${code}"\n`;
const SLOW = (steps: number, s = 0.3) => Array.from({ length: steps }, (_, i) => PY(`import time; time.sleep(${s}); print('step ${i + 1}')`)).join('');

async function waitTask(f: Fleet, id: string, statuses: string | string[], timeoutMs = 15_000): Promise<any> {
  const want = Array.isArray(statuses) ? statuses : [statuses];
  return f.waitFor(async () => {
    const t = await f.owner.call<any>('task_get', { taskId: id });
    return want.includes(t.status) ? t : null;
  }, `task ${id.slice(0, 8)} → ${want.join('|')}`, timeoutMs);
}

/** I1 over every task in the Hub: status == derive(current attempt), terminal tasks are final. */
function assertTaskInvariants(f: Fleet): void {
  const rows = f.hub.store.all<{ id: string; status: string; current_session_id: string | null; state: SessionState | null; desired: string | null }>(
    'SELECT t.id, t.status, t.current_session_id, s.state, s.desired FROM tasks t LEFT JOIN sessions s ON s.id = t.current_session_id');
  for (const r of rows) {
    if (['completed', 'failed', 'cancelled'].includes(r.status)) {
      if (r.state) assert.ok(['completed', 'failed', 'cancelled', 'lost'].includes(r.state) || r.desired === 'cancelled', `terminal task ${r.id} with live attempt ${r.state}`);
    } else if (r.current_session_id) {
      assert.equal(r.status, statusFromSession(r.state!), `task ${r.id} ${r.status} vs session ${r.state}`);
    } else {
      assert.equal(r.status, 'queued', `task ${r.id} without attempt must be queued`);
    }
  }
  // I2: never two live attempts of one task.
  const dup = f.hub.store.all(`SELECT task_id FROM sessions WHERE task_id IS NOT NULL AND state NOT IN ('completed','failed','cancelled','lost') GROUP BY task_id HAVING COUNT(*) > 1`);
  assert.deepEqual(dup, []);
}

describe('tasks: execution and capability-based dispatch (O2a)', () => {
  it('an execution task runs real python3; task status follows its attempt; result has summary and artifacts', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const job = await f.owner.call('job_create', { title: 'hello' });
      const t = await f.owner.call('task_create', {
        jobId: job.id, key: 'hello', title: 'say hello', kind: 'execution',
        spec: { prompt: 'write out.txt\n<<<\nhi\n>>>\n' + PY("print('hello from a task')") },
      });
      assert.equal(t.status, 'queued');
      assert.equal(t.spec.agent, 'script-runner');
      const done = await waitTask(f, t.id, 'completed');
      assert.equal(done.attempts, 1);
      assert.equal(done.session.state, 'completed');
      const r = await f.owner.call('task_result', { taskId: t.id });
      assert.match(r.summary, /hello from a task/);
      assert.deepEqual(r.artifacts.map((a: any) => a.path), ['out.txt']);
      const s = f.hub.store.get<{ task_id: string; account_id: string }>('SELECT task_id, account_id FROM sessions WHERE id = ?', done.session.id)!;
      assert.equal(s.task_id, t.id);
      assert.equal(s.account_id, f.hub.localAccountId(f.tenantId), 'execution runs on the built-in local account');
      assert.deepEqual((await f.owner.call('job_get', { jobId: job.id })).tasks, { completed: 1 });
      assertTaskInvariants(f);
    } finally {
      await f.teardown();
    }
  });

  it('places by required tools and labels; unmet requirements wait with a reason until a node matches', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'bare', policy: { commands: [] } }, { name: 'py' }] });
    try {
      await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.name === 'py' && n.tools.length), 'tools probed');
      const job = await f.owner.call('job_create', { title: 'placement' });
      const ids = [];
      for (let i = 0; i < 3; i++) {
        ids.push((await f.owner.call('task_create', { jobId: job.id, title: `py ${i}`, kind: 'execution', requires: { tools: ['python3>=3.8'] }, spec: { prompt: PY('print(1)') } })).id);
      }
      for (const id of ids) {
        const t = await waitTask(f, id, 'completed');
        assert.equal(t.session.nodeId, f.nodeIds.get('py'), 'only the node with python3 qualifies');
      }

      const tooNew = await f.owner.call('task_create', { jobId: job.id, title: 'future python', kind: 'execution', requires: { tools: ['python3>=99'] }, spec: { prompt: PY('print(1)') } });
      const gpu = await f.owner.call('task_create', { jobId: job.id, title: 'needs gpu', kind: 'execution', requires: { labels: { gpu: 'yes' } }, spec: { prompt: PY("print('on gpu node')") } });
      await f.waitFor(async () => (await f.owner.call('task_get', { taskId: gpu.id })).waitReason, 'wait reason');
      assert.equal((await f.owner.call('task_get', { taskId: tooNew.id })).waitReason, 'no online node with driver script-runner, python3>=99');
      assert.equal((await f.owner.call('task_get', { taskId: gpu.id })).waitReason, 'no online node with driver script-runner, gpu=yes');
      assert.deepEqual(f.hub.store.all(`SELECT id FROM commands WHERE session_id IN (SELECT id FROM sessions WHERE task_id IN (?, ?))`, tooNew.id, gpu.id), []);

      await f.addNode({ name: 'gpu-node', labels: { gpu: 'yes' } });
      const placed = await waitTask(f, gpu.id, 'completed');
      assert.equal(placed.session.nodeId, f.nodeIds.get('gpu-node'));
      assert.equal(placed.waitReason, null);
      assert.equal((await f.owner.call('task_get', { taskId: tooNew.id })).status, 'queued');
      await f.owner.call('task_cancel', { taskId: tooNew.id });
      assertTaskInvariants(f);
    } finally {
      await f.teardown();
    }
  });

  it('honours a node pin and local-policy rejection exactly like plain sessions', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'a' }, { name: 'b' }] });
    try {
      const job = await f.owner.call('job_create', { title: 'pin' });
      const pinned = await f.owner.call('task_create', { jobId: job.id, title: 'on b', kind: 'execution', nodeId: f.nodeIds.get('b'), spec: { prompt: PY('print(2)') } });
      assert.equal((await waitTask(f, pinned.id, 'completed')).session.nodeId, f.nodeIds.get('b'));
      // Node a refuses script-runner locally: the Hub reschedules the attempt to b.
      f.agent('a').opts.policy.agents = ['scripted'];
      const ids = [];
      for (let i = 0; i < 3; i++) ids.push((await f.owner.call('task_create', { jobId: job.id, title: `r${i}`, kind: 'execution', spec: { prompt: PY('print(3)') } })).id);
      for (const id of ids) assert.equal((await waitTask(f, id, 'completed')).session.nodeId, f.nodeIds.get('b'));
      assertTaskInvariants(f);
    } finally {
      await f.teardown();
    }
  });
});

describe('tasks: the no-AI rule (O2a)', () => {
  it('a reasoning task waits for an AI-capable node while execution tasks complete; it runs once one appears', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'runner', loggedIn: false }] });
    try {
      const job = await f.owner.call('job_create', { title: 'mixed' });
      const think = await f.owner.call('task_create', { jobId: job.id, key: 'think', title: 'reason', kind: 'reasoning', spec: { agent: 'scripted', prompt: 'plan it', steps: 2 } });
      const exec = await f.owner.call('task_create', { jobId: job.id, key: 'build', title: 'build', kind: 'execution', spec: { prompt: PY("print('built')") } });
      await waitTask(f, exec.id, 'completed');
      const waiting = await f.owner.call('task_get', { taskId: think.id });
      assert.equal(waiting.status, 'queued');
      assert.equal(waiting.waitReason, NO_AI_NODE);
      assert.equal(waiting.session, null, 'no attempt is created without an AI-capable node');
      assert.equal(waiting.attempts, 0);
      assertTaskInvariants(f);

      await f.addNode({ name: 'ai' }); // logged in: the owner's subscription account is bound here
      const done = await waitTask(f, think.id, 'completed');
      assert.equal(done.session.nodeId, f.nodeIds.get('ai'));
      assert.equal(done.session.accountId, f.accountId);
      assert.equal(done.attempts, 1);
      assertTaskInvariants(f);
    } finally {
      await f.teardown();
    }
  });
});

describe('I5: reasoning never runs on the local account', () => {
  it('rejects every way of asking for it, at task_create, session_create, the scheduler and the agent', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const local = f.hub.localAccountId(f.tenantId);
      const job = await f.owner.call('job_create', { title: 'i5' });
      // 1) task_create
      await rejects(f.owner.call('task_create', { jobId: job.id, title: 'x', kind: 'reasoning', accountId: local, spec: { agent: 'scripted', prompt: 'p' } }), 'invalid_spec');
      await rejects(f.owner.call('task_create', { jobId: job.id, title: 'x', kind: 'reasoning', spec: { agent: 'script-runner', prompt: 'p' } }), 'invalid_spec');
      await rejects(f.owner.call('task_create', { jobId: job.id, title: 'x', kind: 'execution', spec: { agent: 'scripted', prompt: 'p' } }), 'invalid_spec');
      await rejects(f.owner.call('task_create', { jobId: job.id, title: 'x', kind: 'execution', accountId: f.accountId, spec: { prompt: 'p' } }), 'invalid_spec');
      // 4) session_create: AI driver on local is refused; members cannot use local at all.
      await rejects(f.owner.call('session_create', { accountId: local, spec: f.spec() }), 'invalid_spec');
      const member = f.hub.addUser(f.tenantId, 'member@example.com', 'member');
      await rejects(new McpClient(`${f.hubUrl}/mcp`, member.token).call('session_create', { accountId: local, spec: { agent: 'script-runner', workspace: 'm', prompt: PY('print(1)') } }), 'forbidden');
      await rejects(f.owner.call('account_register', { provider: 'local', mode: 'node_subscription', label: 'fake local' }), 'reserved_provider');

      // 3) scheduler: forged rows (as if written by a bug) are never placed.
      const now = Date.now();
      const forgedAi = randomUUID();
      f.hub.store.run(`INSERT INTO sessions (id, tenant_id, created_by, account_id, mode, state, desired, spec, created_at, updated_at) VALUES (?,?,?,?,'node_subscription','queued','running',?,?,?)`,
        forgedAi, f.tenantId, f.userId, local, JSON.stringify(f.spec()), now, now);
      const forgedTask = randomUUID();
      const forgedReasoning = randomUUID();
      f.hub.store.run(`INSERT INTO tasks (id, tenant_id, job_id, title, kind, spec, status, created_by, created_at, updated_at) VALUES (?,?,?,'forged','reasoning',?,'queued',?,?,?)`,
        forgedTask, f.tenantId, job.id, JSON.stringify({ agent: 'script-runner', workspace: 'w', prompt: PY('print(1)') }), f.userId, now, now);
      f.hub.store.run(`INSERT INTO sessions (id, tenant_id, created_by, account_id, mode, state, desired, spec, created_at, updated_at, task_id) VALUES (?,?,?,?,'node_subscription','queued','running',?,?,?,?)`,
        forgedReasoning, f.tenantId, f.userId, local, JSON.stringify({ agent: 'script-runner', workspace: 'w', prompt: PY('print(1)') }), now, now, forgedTask);
      f.hub.store.run('UPDATE tasks SET current_session_id = ? WHERE id = ?', forgedReasoning, forgedTask);
      f.hub.schedule();
      await sleep(300);
      assert.deepEqual(f.hub.store.all('SELECT id FROM commands WHERE session_id IN (?, ?)', forgedAi, forgedReasoning), []);

      // 5) agent: a forged local assignment for an AI driver is rejected on the node.
      const agent = f.agent('node-1') as any;
      const sid = randomUUID();
      agent.handle({ id: 999_999, type: 'start', assignment: { sessionId: sid, mode: 'node_subscription', provider: 'local', accountId: local, spec: f.spec() } });
      const ev = agent.outbox.find((e: any) => e.sessionId === sid) ?? null;
      assert.deepEqual(ev?.data, { state: 'rejected', reason: 'policy:local_account_ai_driver' });

      // 6) quota/usage reported for a local-account session are ignored: no quota on local.
      const job2 = await f.owner.call('task_create', { jobId: job.id, title: 'slow', kind: 'execution', spec: { prompt: SLOW(4) } });
      const running = await waitTask(f, job2.id, 'running');
      const r = await fetch(`${f.hubUrl}/node/v1/events`, {
        method: 'POST', headers: { authorization: `Bearer ${agent.opts.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ events: [{ sessionId: running.session.id, seq: 9000, type: 'quota', data: { kind: 'exhausted', source: 'retry_after', retryAfterMs: 60_000 }, ts: Date.now() }] }),
      });
      assert.equal(r.status, 200);
      const acc = (await f.owner.call<any[]>('accounts_list')).find((a) => a.id === local);
      assert.equal(acc.quota.status, 'available');
      await f.owner.call('task_cancel', { taskId: job2.id });
    } finally {
      await f.teardown();
    }
  });
});

describe('I2: one live attempt per task', () => {
  it('the database refuses a second live session for the same task', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const job = await f.owner.call('job_create', { title: 'i2' });
      const t = await f.owner.call('task_create', { jobId: job.id, title: 'slow', kind: 'execution', spec: { prompt: SLOW(3) } });
      await waitTask(f, t.id, 'running');
      const now = Date.now();
      assert.throws(() => f.hub.store.run(`INSERT INTO sessions (id, tenant_id, created_by, account_id, mode, state, desired, spec, created_at, updated_at, task_id) VALUES (?,?,?,?,'node_subscription','queued','running','{}',?,?,?)`,
        randomUUID(), f.tenantId, f.userId, f.hub.localAccountId(f.tenantId), now, now, t.id), /UNIQUE/);
      await waitTask(f, t.id, 'completed');
    } finally {
      await f.teardown();
    }
  });

  it('retries automatically after a reported failure, up to maxAttempts', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const job = await f.owner.call('job_create', { title: 'retry' });
      const t = await f.owner.call('task_create', { jobId: job.id, title: 'fails', kind: 'execution', maxAttempts: 2, spec: { prompt: PY('import sys; sys.exit(3)') } });
      const done = await waitTask(f, t.id, 'failed');
      assert.equal(done.attempts, 2);
      assert.match(done.error, /exit code 3/);
      assert.equal(f.hub.store.all('SELECT id FROM sessions WHERE task_id = ?', t.id).length, 2);
      assertTaskInvariants(f);
    } finally {
      await f.teardown();
    }
  });

  it('never retries a lost attempt automatically; a manual retry waits until the node confirms it released it', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const job = await f.owner.call('job_create', { title: 'lost' });
      const t = await f.owner.call('task_create', { jobId: job.id, title: 'long', kind: 'execution', maxAttempts: 3, spec: { prompt: SLOW(30, 0.2) } });
      const running = await waitTask(f, t.id, 'running');
      f.agent('node-1').setPartitioned(true); // the node keeps running, the Hub can't see it
      const failed = await waitTask(f, t.id, 'failed', 10_000);
      assert.equal(failed.attempts, 1, 'no automatic retry after lost');
      assert.match(failed.error, /attempt lost/);
      await rejects(f.owner.call('task_retry', { taskId: t.id }), 'previous_attempt_unconfirmed');
      assertTaskInvariants(f);

      f.agent('node-1').setPartitioned(false); // reconnects: the Hub cancels the zombie attempt
      await f.waitFor(() => f.hub.store.get(`SELECT id FROM events WHERE session_id = ? AND type = 'released'`, running.session.id), 'attempt released', 10_000);
      assert.equal(f.agent('node-1').sessionState(running.session.id), 'done');
      const again = await f.owner.call('task_retry', { taskId: t.id });
      assert.equal(again.attempts, 2);
      await f.owner.call('task_cancel', { taskId: t.id });
      await waitTask(f, t.id, 'cancelled');
      assertTaskInvariants(f);
    } finally {
      await f.teardown();
    }
  });

  it('a forced retry of an unconfirmed lost attempt is audited', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const job = await f.owner.call('job_create', { title: 'force' });
      const t = await f.owner.call('task_create', { jobId: job.id, title: 'long', kind: 'execution', spec: { prompt: SLOW(30, 0.2) } });
      await waitTask(f, t.id, 'running');
      f.agent('node-1').setPartitioned(true);
      await waitTask(f, t.id, 'failed', 10_000);
      await f.owner.call('task_retry', { taskId: t.id, force: true });
      assert.equal(f.hub.store.all(`SELECT id FROM audit WHERE action = 'task.retry_forced' AND target = ?`, t.id).length, 1);
      await f.owner.call('task_cancel', { taskId: t.id });
    } finally {
      await f.teardown();
    }
  });

  it('a crashed agent resumes the same attempt (V3); it is not a new attempt', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'node-1', durable: true }] });
    try {
      const job = await f.owner.call('job_create', { title: 'crash' });
      const t = await f.owner.call('task_create', { jobId: job.id, title: 'steps', kind: 'execution', spec: { prompt: SLOW(6, 0.2) } });
      const running = await waitTask(f, t.id, 'running');
      await sleep(500);
      await f.restartAgent('node-1', { crash: true, downMs: 100 });
      const done = await waitTask(f, t.id, 'completed', 20_000);
      assert.equal(done.attempts, 1);
      assert.equal(done.session.id, running.session.id);
      assertTaskInvariants(f);
    } finally {
      await f.teardown();
    }
  });
});

describe('task tools: wait, cancel, isolation', () => {
  it('task_wait returns on any/all and times out; task_cancel is final; another tenant sees nothing', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const job = await f.owner.call('job_create', { title: 'wait' });
      const fast = await f.owner.call('task_create', { jobId: job.id, title: 'fast', kind: 'execution', spec: { prompt: PY('print(1)') } });
      const slow = await f.owner.call('task_create', { jobId: job.id, title: 'slow', kind: 'execution', spec: { prompt: SLOW(20, 0.2) } });
      const any = await f.owner.call('task_wait', { taskIds: [fast.id, slow.id], mode: 'any', timeoutMs: 15_000 });
      assert.equal(any.satisfied, true);
      assert.deepEqual(any.done.map((t: any) => t.id), [fast.id]);
      const t0 = Date.now();
      const all = await f.owner.call('task_wait', { taskIds: [fast.id, slow.id], mode: 'all', timeoutMs: 300 });
      assert.equal(all.satisfied, false);
      assert.ok(Date.now() - t0 >= 250);
      assert.equal(all.pending[0].id, slow.id);

      const cancelled = await f.owner.call('task_cancel', { taskId: slow.id });
      assert.equal(cancelled.status, 'cancelled');
      await f.waitFor(async () => (await f.owner.call('task_get', { taskId: slow.id })).session.state === 'cancelled', 'attempt cancelled');
      assertTaskInvariants(f);

      const other = new McpClient(`${f.hubUrl}/mcp`, f.hub.bootstrapTenant('neighbour', 'n@example.com').token);
      await rejects(other.call('task_get', { taskId: fast.id }), 'not_found');
      await rejects(other.call('task_result', { taskId: fast.id }), 'not_found');
      await rejects(other.call('task_wait', { taskIds: [fast.id] }), 'not_found');
      await rejects(other.call('job_get', { jobId: job.id }), 'not_found');
      await rejects(other.call('task_create', { jobId: job.id, title: 'x', kind: 'execution', spec: { prompt: 'p' } }), 'not_found');
      const otherOwnerJob = await other.call('job_create', { title: 'mine' });
      await rejects(other.call('task_list', { jobId: job.id }), 'not_found');
      assert.deepEqual(await other.call('task_list', { jobId: otherOwnerJob.id }), []);
      const member = new McpClient(`${f.hubUrl}/mcp`, f.hub.addUser(f.tenantId, 'm@example.com', 'member').token);
      await rejects(member.call('task_create', { jobId: job.id, title: 'x', kind: 'execution', spec: { prompt: 'p' } }), 'forbidden');
      await rejects(member.call('job_create', { title: 'x' }), 'forbidden');
    } finally {
      await f.teardown();
    }
  });
});
