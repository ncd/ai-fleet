import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Fleet } from '../src/sim/fleet.ts';
import type { ClaudeCodeDriver } from '../src/agent/drivers/claude-code.ts';
import { McpClient, McpCallError } from '../src/shared/mcp.ts';

// O6: orchestrator handover and the no-AI rule. The REAL ClaudeCodeDriver runs the FAKE orchestrator
// CLI; execution tasks run REAL python3. A node failure is simulated by partitioning the agent.
const FAKE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-orchestrator.mjs');
const rejects = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: unknown) => e instanceof McpCallError && e.code === code);

function setPlan(f: Fleet, node: string, plan: string, ...opts: string[]): string {
  const record = path.join(mkdtempSync(path.join(tmpdir(), 'fleet-orch-')), 'record.json');
  (f.agent(node).opts.drivers['claude-code'] as ClaudeCodeDriver).binArgs = [FAKE, plan, `--record=${record}`, ...opts];
  return record;
}
const task = (f: Fleet, id: string) => f.owner.call<any>('task_get', { taskId: id });
const until = (f: Fleet, id: string, pred: (t: any) => boolean, what: string, ms = 20_000) => f.waitFor(async () => { const t = await task(f, id); return pred(t) ? t : null; }, what, ms);

describe('orchestrator handover (O6)', () => {
  it('a lost orchestrator is replaced on another AI node from its checkpoint; the stale one is fenced out', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [
      { name: 'ai-1', claudeCode: [FAKE, 'checkpoint-hold'] }, { name: 'ai-2', claudeCode: [FAKE, 'takeover'] }, { name: 'runner', loggedIn: false },
    ] });
    try {
      const staleRecord = setPlan(f, 'ai-1', 'checkpoint-hold', '--hold-ms=30000');
      setPlan(f, 'ai-2', 'takeover');
      const runner = f.nodeIds.get('runner')!;
      const { job, orchestrator } = await f.owner.call('orchestrate', { goal: 'Sum 1..4', nodeId: f.nodeIds.get('ai-1'), allowedNodeIds: [runner] });
      const first = await until(f, orchestrator.id, (t) => t.status === 'running', 'orchestrator running');
      assert.equal(first.session.nodeId, f.nodeIds.get('ai-1'));
      await f.waitFor(async () => (await f.owner.call('job_get', { jobId: job.id })).checkpointAt, 'checkpoint saved', 20_000);

      f.agent('ai-1').setPartitioned(true); // ai-1 drops off the network; its CLI keeps running
      const done = await until(f, orchestrator.id, (t) => ['completed', 'failed'].includes(t.status), 'handed-over orchestrator done', 25_000);
      assert.equal(done.status, 'completed', done.error ?? '');
      assert.equal(done.attempts, 2);
      assert.equal(done.session.nodeId, f.nodeIds.get('ai-2'), 'the pin does not survive a handover');
      assert.match(done.summary, /took over \(attempt 2\); checkpoint: gen created \([\w-]+\); next: sum the numbers from gen once it completes; sum = 10/);
      const spec = JSON.parse(f.hub.store.get<{ spec: string }>('SELECT spec FROM sessions WHERE id = ?', done.session.id)!.spec);
      assert.match(spec.prompt, /^HANDOVER: .*attempt 2.*on node ai-1/);
      assert.match(spec.prompt, /- gen \([\w-]+\) "generate numbers": (running|completed|queued)/);

      // Execution work was never interrupted: one attempt each, on the allowed node.
      const tasks = (await f.owner.call<any[]>('task_list', { jobId: job.id })).filter((t) => t.key !== 'orchestrator');
      assert.deepEqual(tasks.map((t) => [t.key, t.status, t.attempts, t.session.nodeId]), [['gen', 'completed', 1, runner], ['sum', 'completed', 1, runner]]);
      const reports = await f.owner.call<any[]>('report_list', { jobId: job.id });
      assert.deepEqual(reports.map((r) => r.title), ['Done after handover', 'Orchestrator handover']);
      assert.ok(f.hub.store.get(`SELECT id FROM audit WHERE action = 'orchestrator.handover' AND target = ?`, job.id));

      // Fencing: the stale CLI on ai-1 lost its token when its attempt was declared lost.
      f.agent('ai-1').setPartitioned(false); // it comes back: the Hub cancels the zombie attempt
      await f.waitFor(() => existsSync(staleRecord) && readFileSync(staleRecord, 'utf8').length > 0, 'stale CLI stopped', 15_000);
      const calls = JSON.parse(readFileSync(staleRecord, 'utf8')).calls as any[];
      assert.ok(calls.some((c) => c.http === 401), 'the stale orchestrator was refused after the handover');
      const firstRefused = calls.findIndex((c) => c.http === 401);
      assert.ok(calls.slice(firstRefused).every((c) => c.http === 401), 'never accepted again once refused');
      await f.waitFor(() => f.agent('ai-1').sessionState(first.session.id) === 'done', 'stale attempt done on ai-1', 10_000);
    } finally {
      await f.teardown();
    }
  });

  it('with no AI node left, the handover waits while execution tasks finish; it resumes when an AI node joins', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'ai-1', claudeCode: [FAKE, 'checkpoint-hold'] }, { name: 'runner', loggedIn: false }] });
    try {
      setPlan(f, 'ai-1', 'checkpoint-hold', '--hold-ms=30000');
      const runner = f.nodeIds.get('runner')!;
      const { job, orchestrator } = await f.owner.call('orchestrate', { goal: 'Sum 1..4', allowedNodeIds: [runner] });
      await until(f, orchestrator.id, (t) => t.status === 'running', 'running');
      await f.waitFor(async () => (await f.owner.call('job_get', { jobId: job.id })).checkpointAt, 'checkpoint saved', 20_000);
      f.agent('ai-1').setPartitioned(true);
      const waiting = await until(f, orchestrator.id, (t) => t.waitReason === 'no AI-capable node', 'handover waiting for AI', 15_000);
      assert.deepEqual([waiting.status, waiting.session, waiting.attempts], ['queued', null, 1]);
      const gen = (await f.owner.call<any[]>('task_list', { jobId: job.id })).find((t) => t.key === 'gen');
      assert.equal((await until(f, gen.id, (t) => t.status === 'completed', 'gen done')).status, 'completed', 'execution continues without any AI node');

      await f.addNode({ name: 'ai-2', claudeCode: [FAKE, 'takeover'] });
      setPlan(f, 'ai-2', 'takeover');
      const done = await until(f, orchestrator.id, (t) => ['completed', 'failed'].includes(t.status), 'done after AI returns', 25_000);
      assert.equal(done.status, 'completed', done.error ?? '');
      assert.match(done.summary, /took over \(attempt 2\).*sum = 10/);
    } finally {
      await f.teardown();
    }
  });

  it('a crashed orchestrator is not retried blindly; maxHandovers 0 means no handover', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'ai-1', claudeCode: [FAKE, 'crash'] }, { name: 'ai-2', claudeCode: [FAKE, 'takeover'] }] });
    try {
      setPlan(f, 'ai-1', 'crash');
      const { orchestrator } = await f.owner.call('orchestrate', { goal: 'x', nodeId: f.nodeIds.get('ai-1') });
      const failed = await until(f, orchestrator.id, (t) => t.status === 'failed', 'failed');
      assert.equal(failed.attempts, 1);

      setPlan(f, 'ai-1', 'checkpoint-hold', '--hold-ms=30000');
      const b = await f.owner.call('orchestrate', { goal: 'y', nodeId: f.nodeIds.get('ai-1'), maxHandovers: 0 });
      await until(f, b.orchestrator.id, (t) => t.status === 'running', 'running');
      f.agent('ai-1').setPartitioned(true);
      const lost = await until(f, b.orchestrator.id, (t) => t.status === 'failed', 'lost, no handover', 15_000);
      assert.equal(lost.attempts, 1);
      assert.match(lost.error, /attempt lost/);
      f.agent('ai-1').setPartitioned(false);
    } finally {
      await f.teardown();
    }
  });

  it('checkpoints are validated and scoped to the job', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const j1 = (await f.owner.call('job_create', { title: 'one' })).id;
      const j2 = (await f.owner.call('job_create', { title: 'two' })).id;
      const c1 = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(j1));
      await c1.call('orchestrator_checkpoint', { jobId: j1, state: 'step 1 done' });
      assert.ok((await f.owner.call('job_get', { jobId: j1 })).checkpointAt);
      await rejects(c1.call('orchestrator_checkpoint', { jobId: j2, state: 'x' }), 'not_found');
      await rejects(c1.call('orchestrator_checkpoint', { jobId: j1, state: '' }), 'invalid_spec');
      await rejects(c1.call('orchestrator_checkpoint', { jobId: j1, state: 'x'.repeat(16_001) }), 'invalid_spec');
    } finally {
      await f.teardown();
    }
  });
});
