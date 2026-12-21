import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Fleet } from '../src/sim/fleet.ts';
import { McpCallError } from '../src/shared/mcp.ts';
import { NodeAgent } from '../src/agent/agent.ts';
import { ScriptRunnerDriver } from '../src/agent/drivers/script-runner.ts';
import { stageInputs } from '../src/agent/inputs.ts';
import { sleep } from '../src/shared/http.ts';

// O2b: dependencies, failure propagation (I3) and cross-node artifact transfer (I4).
// Real Hub + real agents; every task runs REAL python3 through the script-runner. No AI.
const rejects = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: unknown) => e instanceof McpCallError && e.code === code);
const PY = (code: string) => `run python3 -c "${code}"\n`;
const SLOW = (steps: number, s = 0.2) => Array.from({ length: steps }, (_, i) => PY(`import time; time.sleep(${s}); print('step ${i + 1}')`)).join('');
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

async function waitTask(f: Fleet, id: string, statuses: string | string[], timeoutMs = 15_000): Promise<any> {
  const want = Array.isArray(statuses) ? statuses : [statuses];
  return f.waitFor(async () => {
    const t = await f.owner.call<any>('task_get', { taskId: id });
    return want.includes(t.status) ? t : null;
  }, `task ${id.slice(0, 8)} → ${want.join('|')}`, timeoutMs);
}

const task = (f: Fleet, jobId: string, key: string, prompt: string, extra: Record<string, unknown> = {}) =>
  f.owner.call<any>('task_create', { jobId, key, title: key, kind: 'execution', spec: { prompt }, ...extra });

describe('dependencies and failure propagation (I3)', () => {
  it('chain a→b→c plus an independent d: b waits blocked; a fails → b and c cancelled, d completes', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const job = await f.owner.call('job_create', { title: 'chain' });
      const a = await task(f, job.id, 'a', SLOW(3) + PY('import sys; sys.exit(2)'));
      const b = await task(f, job.id, 'b', PY("print('b')"), { dependsOn: ['a'] });
      const c = await task(f, job.id, 'c', PY("print('c')"), { dependsOn: [b.id] });
      const d = await task(f, job.id, 'd', PY("print('d')"));
      assert.equal(b.status, 'blocked');
      assert.equal(b.waitReason, 'waiting for a');
      assert.equal(b.session, null, 'a blocked task has no attempt');
      await waitTask(f, a.id, 'failed');
      const [tb, tc, td] = await Promise.all([waitTask(f, b.id, 'cancelled'), waitTask(f, c.id, 'cancelled'), waitTask(f, d.id, 'completed')]);
      assert.equal(tb.error, 'dependency a failed');
      assert.equal(tc.error, 'dependency b failed');
      assert.equal(tb.attempts + tc.attempts, 0, 'dependents never ran');
      assert.equal(td.status, 'completed');
      await rejects(f.owner.call('task_retry', { taskId: b.id }), 'invalid_state');
    } finally {
      await f.teardown();
    }
  });

  it('diamond a→{b,c}→d: b fails → d cancelled, c completes; a completed task is never touched', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const job = await f.owner.call('job_create', { title: 'diamond' });
      const a = await task(f, job.id, 'a', PY("print('a')"));
      const b = await task(f, job.id, 'b', SLOW(2) + PY('import sys; sys.exit(1)'), { dependsOn: ['a'] });
      const c = await task(f, job.id, 'c', PY("print('c')"), { dependsOn: ['a'] });
      const d = await task(f, job.id, 'd', PY("print('d')"), { dependsOn: ['b', 'c'] });
      await waitTask(f, b.id, 'failed');
      const td = await waitTask(f, d.id, 'cancelled');
      assert.equal(td.error, 'dependency b failed');
      assert.equal((await waitTask(f, c.id, 'completed')).status, 'completed');
      assert.equal((await f.owner.call('task_get', { taskId: a.id })).status, 'completed');
      // A task created after its dependency already failed is cancelled at once.
      const late = await task(f, job.id, 'late', PY('print(1)'), { dependsOn: ['b'] });
      assert.equal(late.status, 'cancelled');
      assert.equal(late.error, 'dependency b failed');
    } finally {
      await f.teardown();
    }
  });

  it('dependencies must exist in the same job (acyclic by construction)', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const j1 = await f.owner.call('job_create', { title: 'one' });
      const j2 = await f.owner.call('job_create', { title: 'two' });
      const x = await task(f, j2.id, 'x', PY('print(1)'));
      await rejects(task(f, j1.id, 'y', PY('print(1)'), { dependsOn: [x.id] }), 'not_found');
      await rejects(task(f, j1.id, 'y', PY('print(1)'), { dependsOn: ['nope'] }), 'not_found');
      await rejects(task(f, j1.id, 'y', PY('print(1)'), { inputs: [{ fromTask: x.id }] }), 'invalid_spec');
      const a = await task(f, j1.id, 'a', PY('print(1)'));
      await rejects(task(f, j1.id, 'b', PY('print(1)'), { dependsOn: ['a'], inputs: [{ fromTask: 'a', as: '../escape' }] }), 'invalid_spec');
      await rejects(task(f, j1.id, 'b', PY('print(1)'), { dependsOn: ['a'], inputs: [{ fromTask: 'a', paths: ['/etc/passwd'] }] }), 'invalid_spec');
      await waitTask(f, a.id, 'completed');
      await waitTask(f, x.id, 'completed');
      // Resolve time re-checks scope even if a row was forged to point into another job.
      const row = f.hub.store.get<any>('SELECT * FROM tasks WHERE id = ?', a.id);
      const forged = { ...row, depends_on: JSON.stringify([x.id]), inputs: JSON.stringify([{ fromTask: x.id }]) };
      assert.deepEqual((f.hub as any).resolveInputs(forged), { error: 'input_not_authorized: not a dependency in this job' });
    } finally {
      await f.teardown();
    }
  });
});

describe('cross-node artifact transfer (I4)', () => {
  it('a on one node produces a file; b on another node receives the identical bytes (SHA-256 checked end to end)', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'producer', labels: { role: 'producer' } }, { name: 'consumer', labels: { role: 'consumer' } }] });
    try {
      const job = await f.owner.call('job_create', { title: 'transfer' });
      const a = await task(f, job.id, 'a', 'write out/data.json\n<<<\n{"answer": 42}\n>>>\nwrite out/notes.txt\n<<<\nnot needed\n>>>\n', { requires: { labels: { role: 'producer' } } });
      const b = await task(f, job.id, 'b', PY("import json; print('got', json.load(open('inputs/a/out/data.json'))['answer'])"), {
        requires: { labels: { role: 'consumer' } }, dependsOn: ['a'], inputs: [{ fromTask: 'a', paths: ['out/data.json'] }],
      });
      const ta = await waitTask(f, a.id, 'completed');
      const tb = await waitTask(f, b.id, 'completed');
      assert.equal(ta.session.nodeId, f.nodeIds.get('producer'));
      assert.equal(tb.session.nodeId, f.nodeIds.get('consumer'));
      assert.match(tb.summary, /got 42/);
      const staged = readFileSync(path.join(f.workspaceRoot, tb.spec.workspace, 'inputs/a/out/data.json'));
      const produced = (await f.owner.call<any>('task_result', { taskId: a.id })).artifacts.find((x: any) => x.path === 'out/data.json');
      assert.equal(sha(staged), produced.sha256);
      const spec = JSON.parse(f.hub.store.get<{ spec: string }>('SELECT spec FROM sessions WHERE id = ?', tb.session.id)!.spec);
      assert.deepEqual(spec.inputs.map((i: any) => i.path), ['inputs/a/out/data.json'], 'only the requested path is transferred');
      const audit = f.hub.store.all<{ data: string }>(`SELECT data FROM audit WHERE action = 'artifact.transfer'`).map((r) => JSON.parse(r.data));
      assert.deepEqual(audit.map((x) => [x.fromNodeId, x.toNodeId]), [[f.nodeIds.get('producer'), f.nodeIds.get('consumer')]]);
      // The staged input is not re-reported as b's own artifact.
      assert.deepEqual((await f.owner.call<any>('task_result', { taskId: b.id })).artifacts, []);
    } finally {
      await f.teardown();
    }
  });

  it('serve time re-authorizes every request: an artifact id is never a bearer credential', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'n1', labels: { slot: 'one' } }, { name: 'n2' }] });
    try {
      const job = await f.owner.call('job_create', { title: 'authz' });
      const a = await task(f, job.id, 'a', 'write data.txt\n<<<\nsecret-ish\n>>>\nwrite other.txt\n<<<\nother\n>>>\n');
      await waitTask(f, a.id, 'completed');
      const job2 = await f.owner.call('job_create', { title: 'another job' });
      const e = await task(f, job2.id, 'e', 'write e.txt\n<<<\nfrom job 2\n>>>\n');
      await waitTask(f, e.id, 'completed');
      // b holds its attempt open (slow) on n1, with one input.
      const b = await task(f, job.id, 'b', SLOW(40, 0.1), { dependsOn: ['a'], inputs: [{ fromTask: 'a', paths: ['data.txt'] }], requires: { labels: { slot: 'one' } } });
      const tb = await waitTask(f, b.id, 'running');
      const art = (p: string, taskId: string) => f.owner.call<any>('task_result', { taskId }).then((r) => r.artifacts.find((x: any) => x.path === p).id as number);
      const dataId = await art('data.txt', a.id);
      const otherId = await art('other.txt', a.id);
      const jobTwoId = await art('e.txt', e.id);
      const get = (token: string, id: number, sessionId: string) => fetch(`${f.hubUrl}/node/v1/artifacts/${id}?sessionId=${sessionId}`, { headers: { authorization: `Bearer ${token}` } });
      const n1 = f.agent('n1').opts.token;
      const n2 = f.agent('n2').opts.token;

      const ok = await get(n1, dataId, tb.session.id);
      assert.equal(ok.status, 200, 'the assigned node may fetch its own input');
      assert.equal(Buffer.from(await ok.arrayBuffer()).toString(), 'secret-ish\n');
      assert.equal((await get(n2, dataId, tb.session.id)).status, 404, 'same tenant, but not the assigned node');
      assert.equal((await get(n1, otherId, tb.session.id)).status, 404, 'artifact not among this attempt\u2019s inputs');
      assert.equal((await get(n1, jobTwoId, tb.session.id)).status, 404, 'artifact from another job');
      assert.equal((await get(n1, dataId, a.id)).status, 404, 'not a session id');
      assert.equal((await get(n1, dataId, (await f.owner.call<any>('task_get', { taskId: a.id })).session.id)).status, 404, 'a finished attempt');
      assert.equal((await fetch(`${f.hubUrl}/node/v1/artifacts/${dataId}?sessionId=${tb.session.id}`, { headers: { authorization: `Bearer ${f.ownerToken}` } })).status, 401, 'user tokens are not node tokens');

      // Another tenant's node.
      const other = f.hub.bootstrapTenant('neighbour', 'n@example.com');
      const { McpClient } = await import('../src/shared/mcp.ts');
      const { code } = await new McpClient(`${f.hubUrl}/mcp`, other.token).call<any>('fleet_enrollment_code_create');
      const foreign = await NodeAgent.enroll(f.hubUrl, code, 'foreign');
      await fetch(`${f.hubUrl}/node/v1/hello`, { method: 'POST', headers: { authorization: `Bearer ${foreign.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'foreign', sessions: [], capabilities: { agents: [], modes: [], localAccounts: [], maxConcurrency: 0 } }) });
      assert.equal((await get(foreign.token, dataId, tb.session.id)).status, 404, 'another tenant\u2019s node');

      const denied = f.hub.store.all(`SELECT id FROM audit WHERE action = 'artifact.fetch_denied'`).length;
      assert.equal(denied, 6, 'every refusal is audited');
      await f.owner.call('task_cancel', { taskId: b.id });
      await f.waitFor(async () => (await f.owner.call<any>('task_get', { taskId: b.id })).session.state === 'cancelled', 'b attempt cancelled');
      assert.equal((await get(n1, dataId, tb.session.id)).status, 404, 'a cancelled attempt');
    } finally {
      await f.teardown();
    }
  });

  it('refuses tampered Hub content, non-transferable (too large) artifacts and over-limit inputs', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const job = await f.owner.call('job_create', { title: 'limits' });
      const a = await task(f, job.id, 'a', 'write small.txt\n<<<\nsmall\n>>>\n' + PY("open('big.bin','wb').write(b'x' * 300000)"));
      await waitTask(f, a.id, 'completed');
      const big = await task(f, job.id, 'big', PY('print(1)'), { dependsOn: ['a'], inputs: [{ fromTask: 'a', paths: ['big.bin'] }] });
      const after = await task(f, job.id, 'after', PY('print(1)'), { dependsOn: ['big'] });
      const tbig = await waitTask(f, big.id, 'failed');
      assert.match(tbig.error, /^input_not_transferable: big\.bin/);
      assert.equal(tbig.attempts, 0);
      assert.equal((await waitTask(f, after.id, 'cancelled')).error, 'dependency big failed');

      const many = await task(f, job.id, 'many', PY("[open('f%03d.txt' % i, 'w').write(str(i)) for i in range(101)]"));
      await waitTask(f, many.id, 'completed');
      const tooMany = await task(f, job.id, 'too-many', PY('print(1)'), { dependsOn: ['many'], inputs: [{ fromTask: 'many' }] });
      assert.match((await waitTask(f, tooMany.id, 'failed')).error, /^input_limit: more than 100 files/);

      // Tamper with the stored blob: the Hub serves nothing; the node fails the attempt.
      f.hub.store.run(`UPDATE artifacts SET content = ? WHERE session_id = (SELECT current_session_id FROM tasks WHERE id = ?) AND path = 'small.txt'`, Buffer.from('evil!\n').toString('base64'), a.id);
      const t = await task(f, job.id, 'tampered', PY('print(1)'), { dependsOn: ['a'], inputs: [{ fromTask: 'a', paths: ['small.txt'] }] });
      assert.match((await waitTask(f, t.id, 'failed')).error, /^input_rejected: hub refused artifact \d+ \(404\)/);
      assert.equal(f.hub.store.all(`SELECT id FROM audit WHERE action = 'artifact.corrupt'`).length, 1);
    } finally {
      await f.teardown();
    }
  });

  it('a crash after staging resumes the same attempt without fetching again (V3 checkpoint)', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'node-1', durable: true }] });
    try {
      const job = await f.owner.call('job_create', { title: 'crash' });
      const a = await task(f, job.id, 'a', 'write in.txt\n<<<\npayload\n>>>\n');
      const b = await task(f, job.id, 'b', SLOW(6) + PY("print(open('inputs/a/in.txt').read().strip())"), { dependsOn: ['a'], inputs: [{ fromTask: 'a' }] });
      await waitTask(f, a.id, 'completed');
      const running = await waitTask(f, b.id, 'running');
      await f.waitFor(async () => (await f.events(running.session.id)).some((e) => e.data?.action === 'inputs'), 'inputs staged');
      await sleep(300);
      await f.restartAgent('node-1', { crash: true, downMs: 100 });
      const done = await waitTask(f, b.id, 'completed', 20_000);
      assert.match(done.summary, /payload/);
      assert.equal(done.attempts, 1);
      assert.equal(f.hub.store.all(`SELECT id FROM audit WHERE action = 'artifact.transfer'`).length, 1, 'fetched exactly once');
    } finally {
      await f.teardown();
    }
  });
});

describe('input staging on the node (confinement, no overwrite, SHA-256)', () => {
  const ws = () => mkdtempSync(path.join(tmpdir(), 'fleet-stage-'));
  const input = (p: string, body: string, id = 1) => ({ artifactId: id, path: p, size: Buffer.byteLength(body), sha256: sha(body) });
  const serve = (map: Record<number, string>) => async (id: number) => Buffer.from(map[id]!);
  const fails = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e: any) => re.test(e.message));

  it('writes verified files with mode 0600 and skips identical existing files', async () => {
    const dir = ws();
    assert.equal(await stageInputs(dir, [input('inputs/a/x.txt', 'hello')], serve({ 1: 'hello' })), 1);
    assert.equal(readFileSync(path.join(dir, 'inputs/a/x.txt'), 'utf8'), 'hello');
    const { statSync } = await import('node:fs');
    assert.equal(statSync(path.join(dir, 'inputs/a/x.txt')).mode & 0o777, 0o600);
    assert.equal(await stageInputs(dir, [input('inputs/a/x.txt', 'hello')], async () => { throw new Error('must not fetch'); }), 0);
  });

  it('refuses symlinks, traversal, overwrites, bad hashes and over-limit sizes', async () => {
    const dir = ws();
    const outside = ws();
    mkdirSync(path.join(dir, 'inputs'));
    symlinkSync(outside, path.join(dir, 'inputs', 'a'));
    await fails(stageInputs(dir, [input('inputs/a/x.txt', 'x')], serve({ 1: 'x' })), /input_rejected: inputs\/a is a symlink/);
    await fails(stageInputs(dir, [input('../x.txt', 'x')], serve({ 1: 'x' })), /input_rejected: invalid input/);
    await fails(stageInputs(dir, [input('/etc/x.txt', 'x')], serve({ 1: 'x' })), /input_rejected: invalid input/);
    writeFileSync(path.join(dir, 'taken.txt'), 'original');
    await fails(stageInputs(dir, [input('taken.txt', 'new')], serve({ 1: 'new' })), /already exists with different content/);
    assert.equal(readFileSync(path.join(dir, 'taken.txt'), 'utf8'), 'original');
    symlinkSync(path.join(outside, 'target'), path.join(dir, 'link.txt'));
    await fails(stageInputs(dir, [input('link.txt', 'x')], serve({ 1: 'x' })), /not a regular file/);
    await fails(stageInputs(dir, [input('y.txt', 'expected')], serve({ 1: 'tampered' })), /input_integrity/);
    await fails(stageInputs(dir, [{ artifactId: 1, path: 'z.bin', size: 300_000, sha256: sha('') }], serve({ 1: '' })), /invalid input/);
    const many = Array.from({ length: 101 }, (_, i) => input(`m/${i}.txt`, 'x', i));
    await fails(stageInputs(dir, many, serve({})), /more than 100 files/);
  });
});
