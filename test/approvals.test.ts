import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Fleet } from '../src/sim/fleet.ts';
import type { ClaudeCodeDriver } from '../src/agent/drivers/claude-code.ts';
import { McpClient, McpCallError } from '../src/shared/mcp.ts';

// O5: approvals (the orchestrator asks, only the owner answers) and reports.
const rejects = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: unknown) => e instanceof McpCallError && e.code === code);
const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-orchestrator.mjs');
const OPTIONS = [{ id: 'a', label: 'Option A' }, { id: 'b', label: 'Option B', description: 'the other one' }];

describe('approvals and reports (O5)', () => {
  let f: Fleet;
  let jobId: string;
  let orch: McpClient;
  before(async () => {
    f = await Fleet.create({ mode: 'node_subscription' });
    jobId = (await f.owner.call('job_create', { title: 'decide' })).id;
    orch = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(jobId));
  });
  after(async () => f.teardown());

  it('the orchestrator asks; only the owner answers; the waiter gets the decision', async () => {
    const ap = await orch.call('approval_request', { jobId, question: 'Pick one', options: OPTIONS });
    assert.equal(ap.status, 'pending');
    assert.equal(ap.requestedBy, `job:${jobId}`);
    assert.deepEqual((await f.owner.call<any[]>('approval_list', { status: 'pending' })).map((a) => a.id), [ap.id]);
    // A job token can never answer its own question.
    await assert.rejects(orch.call('approval_answer', { approvalId: ap.id, choices: ['a'] }), (e: unknown) => e instanceof McpCallError && e.code === 'rpc_-32602');
    const member = new McpClient(`${f.hubUrl}/mcp`, f.hub.addUser(f.tenantId, 'm@example.com', 'member').token);
    await rejects(member.call('approval_answer', { approvalId: ap.id, choices: ['a'] }), 'forbidden');
    await rejects(f.owner.call('approval_answer', { approvalId: ap.id, choices: ['z'] }), 'invalid_spec');
    await rejects(f.owner.call('approval_answer', { approvalId: ap.id, choices: ['a', 'b'] }), 'invalid_spec');
    await rejects(f.owner.call('approval_answer', { approvalId: ap.id }), 'invalid_spec');

    const waiting = orch.call('approval_wait', { approvalId: ap.id, timeoutMs: 10_000 });
    const t0 = Date.now();
    setTimeout(() => { void f.owner.call('approval_answer', { approvalId: ap.id, choices: ['b'], text: 'because' }); }, 200);
    const decided = await waiting;
    assert.ok(Date.now() - t0 < 5000, 'woken by the answer, not the timeout');
    assert.equal(decided.status, 'answered');
    assert.deepEqual(decided.answer, { choices: ['b'], text: 'because' });
    await rejects(f.owner.call('approval_answer', { approvalId: ap.id, choices: ['a'] }), 'invalid_state');
  });

  it('supports multi-select and free text; validates the question', async () => {
    const multi = await orch.call('approval_request', { jobId, question: 'Pick any', options: OPTIONS, multiSelect: true, allowText: false });
    await rejects(f.owner.call('approval_answer', { approvalId: multi.id, choices: ['a'], text: 'no text allowed' }), 'invalid_spec');
    assert.deepEqual((await f.owner.call('approval_answer', { approvalId: multi.id, choices: ['a', 'b'] })).answer, { choices: ['a', 'b'], text: null });
    const free = await orch.call('approval_request', { jobId, question: 'Anything to add?' });
    assert.deepEqual((await f.owner.call('approval_answer', { approvalId: free.id, text: 'ship it' })).answer, { choices: [], text: 'ship it' });
    await rejects(orch.call('approval_request', { jobId, question: 'x', allowText: false }), 'invalid_spec');
    await rejects(orch.call('approval_request', { jobId, question: '' }), 'invalid_spec');
    await rejects(orch.call('approval_request', { jobId, question: 'x', options: [{ id: 'A B', label: 'x' }] }), 'invalid_spec');
    await rejects(orch.call('approval_request', { jobId, question: 'x', options: [{ id: 'a', label: 'x' }, { id: 'a', label: 'y' }] }), 'invalid_spec');
  });

  it('expires, and is cancelled with its job (waiters wake up)', async () => {
    const old = await orch.call('approval_request', { jobId, question: 'too late?' });
    f.hub.store.run('UPDATE approvals SET expires_at = ? WHERE id = ?', Date.now() - 1, old.id);
    f.hub.tick();
    assert.equal((await orch.call('approval_wait', { approvalId: old.id })).status, 'expired');

    const j2 = (await f.owner.call('job_create', { title: 'cancel' })).id;
    const o2 = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(j2));
    const ap = await o2.call('approval_request', { jobId: j2, question: 'still there?' });
    const waiting = o2.call('approval_wait', { approvalId: ap.id, timeoutMs: 10_000 }).catch((e) => e);
    setTimeout(() => { void f.owner.call('job_cancel', { jobId: j2 }); }, 200);
    await waiting; // the token is revoked with the job, so the waiter may get either the result or a 401
    assert.equal((await f.owner.call<any[]>('approval_list', { jobId: j2 }))[0].status, 'cancelled');
  });

  it('is isolated per job and tenant', async () => {
    const ap = await orch.call('approval_request', { jobId, question: 'mine' });
    const j2 = (await f.owner.call('job_create', { title: 'other' })).id;
    const o2 = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(j2));
    await rejects(o2.call('approval_wait', { approvalId: ap.id }), 'not_found');
    await rejects(o2.call('approval_list', { jobId }), 'not_found');
    await rejects(o2.call('approval_list', {}), 'invalid_spec');
    await rejects(o2.call('approval_request', { jobId, question: 'x' }), 'not_found');
    const neighbour = new McpClient(`${f.hubUrl}/mcp`, f.hub.bootstrapTenant('n', 'n@example.com').token);
    await rejects(neighbour.call('approval_answer', { approvalId: ap.id, text: 'x' }), 'not_found');
    assert.deepEqual(await neighbour.call('approval_list', {}), []);
  });

  it('reports: the orchestrator publishes, the owner reads; limits and scope', async () => {
    await orch.call('report_publish', { jobId, kind: 'interim', title: 'Halfway', body: '# Progress\n- step 1 done' });
    await orch.call('report_publish', { jobId, kind: 'final', title: 'Done', body: 'All good.' });
    const mine = await orch.call<any[]>('report_list', { jobId });
    assert.deepEqual(mine.map((r) => [r.kind, r.title, r.createdBy]), [['final', 'Done', `job:${jobId}`], ['interim', 'Halfway', `job:${jobId}`]]);
    assert.equal((await f.owner.call<any[]>('report_list', {})).length, 2);
    await rejects(orch.call('report_publish', { jobId, kind: 'other', title: 'x', body: 'x' }), 'invalid_spec');
    await rejects(orch.call('report_publish', { jobId, title: 'x', body: 'x'.repeat(64_001) }), 'invalid_spec');
    const j2 = (await f.owner.call('job_create', { title: 'r2' })).id;
    await rejects(new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(j2)).call('report_list', { jobId }), 'not_found');
  });
});

describe('orchestrator asks the owner, acts on the answer, reports (O4 + O5)', () => {
  it('end to end with the fake orchestrator CLI', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'ai', claudeCode: [FAKE, 'approve'] }] });
    try {
      const record = path.join(mkdtempSync(path.join(tmpdir(), 'fleet-orch-')), 'record.json');
      (f.agent('ai').opts.drivers['claude-code'] as ClaudeCodeDriver).binArgs = [FAKE, 'approve', `--record=${record}`];
      const { job, orchestrator } = await f.owner.call('orchestrate', { goal: 'Run a check, but ask me which runtime first.' });
      const pending = await f.waitFor(async () => (await f.owner.call<any[]>('approval_list', { status: 'pending' }))[0], 'question asked', 15_000);
      assert.equal(pending.jobId, job.id);
      assert.deepEqual(pending.options.map((o: any) => o.id), ['python', 'skip']);
      assert.equal((await f.owner.call('task_get', { taskId: orchestrator.id })).status, 'running', 'the orchestrator waits for the owner');
      await f.owner.call('approval_answer', { approvalId: pending.id, choices: ['python'], text: 'use the fleet' });
      const done = await f.waitFor(async () => {
        const t = await f.owner.call<any>('task_get', { taskId: orchestrator.id });
        return ['completed', 'failed'].includes(t.status) ? t : null;
      }, 'orchestrator done', 20_000);
      assert.equal(done.status, 'completed', done.error ?? '');
      assert.match(done.summary, /choice=python; check ok/);
      const [report] = await f.owner.call<any[]>('report_list', { jobId: job.id });
      assert.equal(report.kind, 'final');
      assert.match(report.body, /Owner chose \*\*python\*\*\. Outcome: check ok/);
    } finally {
      await f.teardown();
    }
  });
});
