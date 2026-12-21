import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Fleet } from '../src/sim/fleet.ts';
import { Store } from '../src/hub/store.ts';
import { JOB_TOKEN_TOOLS } from '../src/hub/hub.ts';
import { McpClient, McpCallError } from '../src/shared/mcp.ts';
import { sleep } from '../src/shared/http.ts';

// O3: job-scoped, least-privilege orchestrator tokens. The test plays the orchestrator by calling
// the Fleet MCP exactly as an AI CLI would — with a job token, never the owner token. No AI.
const rejects = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: unknown) => e instanceof McpCallError && e.code === code);
const PY = (code: string) => `run python3 -c "${code}"\n`;
const post = (url: string, token: string, body: unknown) =>
  fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function waitTask(c: McpClient, f: Fleet, id: string, status: string): Promise<any> {
  return f.waitFor(async () => {
    const t = await c.call<any>('task_get', { taskId: id });
    return t.status === status ? t : null;
  }, `task → ${status}`, 15_000);
}

describe('job-scoped orchestrator tokens (O3)', () => {
  let f: Fleet;
  let jobId: string;
  let otherJobId: string;
  let orch: McpClient;
  let token: string;

  before(async () => {
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'a' }, { name: 'b' }] });
    jobId = (await f.owner.call('job_create', { title: 'orchestrated' })).id;
    otherJobId = (await f.owner.call('job_create', { title: 'someone else' })).id;
    token = f.hub.issueJobToken(jobId, { maxTasks: 4 });
    orch = new McpClient(`${f.hubUrl}/mcp`, token);
  });
  after(async () => f.teardown());

  it('sees only the orchestrator toolset', async () => {
    const names = [...await orch.listTools()].sort();
    assert.deepEqual(names, [...JOB_TOKEN_TOOLS].sort());
    for (const t of ['session_create', 'session_list', 'accounts_list', 'account_register', 'fleet_enrollment_code_create', 'fleet_nodes_list', 'job_create', 'job_list', 'job_cancel', 'node_history']) {
      await assert.rejects(orch.call(t, {}), (e: unknown) => e instanceof McpCallError && e.code === 'rpc_-32602', `${t} must not be callable`);
    }
  });

  it('runs a small plan inside its job: create, wait, read results and artifact content', async () => {
    const a = await orch.call('task_create', { jobId, key: 'gen', title: 'generate', kind: 'execution', spec: { prompt: 'write n.txt\n<<<\n21\n>>>\n' } });
    const b = await orch.call('task_create', { jobId, key: 'double', title: 'double', kind: 'execution', dependsOn: ['gen'], inputs: [{ fromTask: 'gen' }],
      spec: { prompt: PY("print(int(open('inputs/gen/n.txt').read()) * 2)") } });
    const w = await orch.call('task_wait', { taskIds: [a.id, b.id], mode: 'all', timeoutMs: 15_000 });
    assert.equal(w.satisfied, true);
    assert.match((await orch.call('task_result', { taskId: b.id })).summary, /42/);
    const art = (await orch.call('task_result', { taskId: a.id })).artifacts[0];
    const content = await orch.call('task_artifact', { taskId: a.id, artifactId: art.id });
    assert.equal(Buffer.from(content.contentBase64, 'base64').toString(), '21\n');
    assert.deepEqual((await orch.call('job_get', { jobId })).tasks, { completed: 2 });
    const audit = f.hub.store.all<{ actor: string }>(`SELECT actor FROM audit WHERE action = 'task.create' AND target IN (?, ?)`, a.id, b.id);
    assert.deepEqual(audit.map((x) => x.actor), [`job:${jobId}`, `job:${jobId}`], 'actions are attributed to the job token');
  });

  it('cannot see or touch another job, another tenant, or another job\u2019s artifacts', async () => {
    const foreign = await f.owner.call('task_create', { jobId: otherJobId, key: 'x', title: 'x', kind: 'execution', spec: { prompt: 'write s.txt\n<<<\nnot yours\n>>>\n' } });
    const done = await waitTask(f.owner, f, foreign.id, 'completed');
    const art = (await f.owner.call('task_result', { taskId: foreign.id })).artifacts[0];
    await rejects(orch.call('job_get', { jobId: otherJobId }), 'not_found');
    await rejects(orch.call('task_get', { taskId: foreign.id }), 'not_found');
    await rejects(orch.call('task_list', { jobId: otherJobId }), 'not_found');
    await rejects(orch.call('task_wait', { taskIds: [foreign.id] }), 'not_found');
    await rejects(orch.call('task_cancel', { taskId: foreign.id }), 'not_found');
    await rejects(orch.call('task_artifact', { taskId: foreign.id, artifactId: art.id }), 'not_found');
    await rejects(orch.call('task_create', { jobId: otherJobId, title: 'y', kind: 'execution', spec: { prompt: PY('print(1)') } }), 'not_found');
    // Its own task id plus a foreign artifact id: still nothing.
    const mine = (await orch.call<any[]>('task_list', { jobId }))[0];
    await rejects(orch.call('task_artifact', { taskId: mine.id, artifactId: art.id }), 'not_found');
    // Depending on (or taking inputs from) another job's task is impossible.
    await rejects(orch.call('task_create', { jobId, title: 'z', kind: 'execution', dependsOn: [foreign.id], spec: { prompt: PY('print(1)') } }), 'not_found');
    assert.equal(done.status, 'completed');

    const neighbour = f.hub.bootstrapTenant('neighbour', 'n@example.com');
    const nJob = (await new McpClient(`${f.hubUrl}/mcp`, neighbour.token).call('job_create', { title: 'theirs' })).id;
    await rejects(orch.call('job_get', { jobId: nJob }), 'not_found');
    const theirToken = f.hub.issueJobToken(nJob);
    await rejects(new McpClient(`${f.hubUrl}/mcp`, theirToken).call('task_get', { taskId: mine.id }), 'not_found');
  });

  it('is not an owner, node or gateway credential', async () => {
    await rejects(orch.call('task_retry', { taskId: (await orch.call<any[]>('task_list', { jobId }))[0].id, force: true }), 'forbidden');
    assert.equal((await fetch(`${f.hubUrl}/node/v1/commands`, { headers: { authorization: `Bearer ${token}` } })).status, 401);
    assert.equal((await post(`${f.hubUrl}/node/v1/events`, token, { events: [] })).status, 401);
    assert.equal((await post(`${f.hubUrl}/gateway/anthropic/v1/messages`, token, {})).status, 404);
    assert.ok(!f.hubDbContains(token), 'only the hash is stored');
  });

  it('enforces maxTasks', async () => {
    const count = (await orch.call<any[]>('task_list', { jobId })).length;
    for (let i = count; i < 4; i++) await orch.call('task_create', { jobId, title: `fill ${i}`, kind: 'execution', spec: { prompt: PY('print(1)') } });
    await rejects(orch.call('task_create', { jobId, title: 'one too many', kind: 'execution', spec: { prompt: PY('print(1)') } }), 'limit_exceeded');
  });

  it('expires, and is revoked when the job is closed or cancelled', async () => {
    const short = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(jobId, { ttlMs: 1000 }));
    await short.call('job_get', { jobId });
    await sleep(1100);
    await assert.rejects(short.call('job_get', { jobId }), /unauthenticated/);

    const j2 = (await f.owner.call('job_create', { title: 'close me' })).id;
    const c2 = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(j2));
    await c2.call('job_get', { jobId: j2 });
    await f.owner.call('job_close', { jobId: j2 });
    await assert.rejects(c2.call('job_get', { jobId: j2 }), /unauthenticated/);
    await rejects(f.owner.call('task_create', { jobId: j2, title: 'late', kind: 'execution', spec: { prompt: PY('print(1)') } }), 'invalid_state');
    assert.throws(() => f.hub.issueJobToken(j2), /open jobs/);

    const j3 = (await f.owner.call('job_create', { title: 'cancel me' })).id;
    const c3 = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(j3));
    await f.owner.call('job_cancel', { jobId: j3 });
    await assert.rejects(c3.call('job_get', { jobId: j3 }), /unauthenticated/);
  });
});

describe('job token grants restrict placement (O3)', () => {
  it('allowedNodeIds confines tasks and capability views; allowedAccountIds confines AI accounts; local stays execution-only', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'allowed' }, { name: 'other' }] });
    try {
      const jobId = (await f.owner.call('job_create', { title: 'grant' })).id;
      const allowed = f.nodeIds.get('allowed')!;
      const orch = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(jobId, { allowedNodeIds: [allowed], allowedAccountIds: [f.accountId] }));
      assert.deepEqual((await orch.call<any[]>('fleet_capabilities')).map((n) => n.name), ['allowed']);
      await rejects(orch.call('task_create', { jobId, title: 'pin', kind: 'execution', nodeId: f.nodeIds.get('other'), spec: { prompt: PY('print(1)') } }), 'forbidden');
      const ids = [];
      for (let i = 0; i < 4; i++) ids.push((await orch.call('task_create', { jobId, title: `t${i}`, kind: 'execution', spec: { prompt: PY('import time; time.sleep(0.2)') } })).id);
      const think = await orch.call('task_create', { jobId, title: 'think', kind: 'reasoning', spec: { agent: 'scripted', prompt: 'plan', steps: 1 } });
      await orch.call('task_wait', { taskIds: [...ids, think.id], mode: 'all', timeoutMs: 20_000 });
      for (const id of [...ids, think.id]) {
        const t = await orch.call('task_get', { taskId: id });
        assert.equal(t.status, 'completed');
        assert.equal(t.session.nodeId, allowed, 'never placed outside the grant');
      }
      assert.equal((await orch.call('task_get', { taskId: think.id })).session.accountId, f.accountId);
      // The grant fields are Hub-set: a caller cannot widen them through requires.
      await rejects(orch.call('task_create', { jobId, title: 'widen', kind: 'execution', requires: { nodeIds: [f.nodeIds.get('other')] }, spec: { prompt: PY('print(1)') } }), 'invalid_spec');
      await rejects(orch.call('task_create', { jobId, title: 'local', kind: 'reasoning', accountId: f.hub.localAccountId(f.tenantId), spec: { agent: 'scripted', prompt: 'p' } }), 'invalid_spec');

      // A grant without the subscription account: reasoning waits, execution still runs.
      const job2 = (await f.owner.call('job_create', { title: 'no ai' })).id;
      const noAi = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(job2, { allowedAccountIds: [] }));
      assert.deepEqual((await noAi.call<any[]>('fleet_capabilities')).flatMap((n) => n.ai), []);
      const r = await noAi.call('task_create', { jobId: job2, title: 'think', kind: 'reasoning', spec: { agent: 'scripted', prompt: 'p' } });
      const e = await noAi.call('task_create', { jobId: job2, title: 'run', kind: 'execution', spec: { prompt: PY('print(1)') } });
      await noAi.call('task_wait', { taskIds: [e.id], timeoutMs: 15_000 });
      const waiting = await noAi.call('task_get', { taskId: r.id });
      assert.deepEqual([waiting.status, waiting.waitReason, waiting.session], ['queued', 'no AI-capable node', null]);
      await rejects(noAi.call('task_create', { jobId: job2, title: 'acct', kind: 'reasoning', accountId: f.accountId, spec: { agent: 'scripted', prompt: 'p' } }), 'forbidden');
      await f.owner.call('job_cancel', { jobId: job2 });
    } finally {
      await f.teardown();
    }
  });
});

describe('hub database migration: job tokens (O3)', () => {
  it('rebuilds an old tokens table (no job kind) once and keeps every row', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleet-mig-'));
    const file = path.join(dir, 'hub.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE tokens (hash TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('user','node','gateway')),
      tenant_id TEXT NOT NULL, subject_id TEXT NOT NULL, scope TEXT, expires_at INTEGER, revoked INTEGER NOT NULL DEFAULT 0);
      INSERT INTO tokens (hash, kind, tenant_id, subject_id) VALUES ('h-user','user','t1','u1'), ('h-node','node','t1','n1');
      INSERT INTO tokens (hash, kind, tenant_id, subject_id, revoked) VALUES ('h-gw','gateway','t1','s1',1);`);
    assert.throws(() => old.exec(`INSERT INTO tokens (hash, kind, tenant_id, subject_id) VALUES ('x','job','t1','j1')`), /CHECK/);
    old.close();
    const store = new Store(file);
    assert.deepEqual(store.all<any>('SELECT hash, kind, revoked FROM tokens ORDER BY hash').map((r) => ({ ...r })), [
      { hash: 'h-gw', kind: 'gateway', revoked: 1 }, { hash: 'h-node', kind: 'node', revoked: 0 }, { hash: 'h-user', kind: 'user', revoked: 0 },
    ]);
    store.run(`INSERT INTO tokens (hash, kind, tenant_id, subject_id) VALUES ('h-job','job','t1','j1')`);
    assert.ok(store.get(`SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'tokens_subject'`));
    store.close();
    const again = new Store(file); // idempotent
    assert.equal(again.all('SELECT hash FROM tokens').length, 4);
    again.close();
  });
});
