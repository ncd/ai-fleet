import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Fleet } from '../src/sim/fleet.ts';
import { NodeAgent } from '../src/agent/agent.ts';
import { ScriptedDriver } from '../src/agent/drivers/scripted.ts';
import { McpClient, McpCallError } from '../src/shared/mcp.ts';
import { sleep } from '../src/shared/http.ts';

async function rejects(p: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(p, (err: unknown) => err instanceof McpCallError && err.code === code);
}

const post = (url: string, token: string, body: unknown) =>
  fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('tenant isolation', () => {
  let f: Fleet;
  let other: McpClient;
  let otherNode: NodeAgent;
  let otherNodeToken: string;
  let sessionId: string;

  before(async () => {
    f = await Fleet.create({ mode: 'node_subscription' });
    const boot = f.hub.bootstrapTenant('neighbour', 'neighbour@example.com');
    other = new McpClient(`${f.hubUrl}/mcp`, boot.token);
    const { code } = await other.call('fleet_enrollment_code_create');
    const enrolled = await NodeAgent.enroll(f.hubUrl, code, 'neighbour-node');
    otherNodeToken = enrolled.token;
    // The neighbour node accepts everything tenant 1's sessions could need. It must still get nothing.
    otherNode = new NodeAgent({
      hubUrl: f.hubUrl, token: enrolled.token, name: 'neighbour-node',
      drivers: { scripted: new ScriptedDriver() },
      policy: { allowedModes: ['node_subscription'], agents: ['scripted'], workspaceRoots: ['/'], maxConcurrency: 8 },
      pollWaitMs: 100, retryMs: 50, flushMs: 20,
    });
    await otherNode.start();
    sessionId = (await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 2 }) })).id;
    await f.waitState(sessionId, 'completed');
  });

  after(async () => {
    await otherNode.stop();
    await f.teardown();
  });

  it('hides other tenants\u2019 nodes, accounts and sessions', async () => {
    assert.deepEqual((await other.call<any[]>('fleet_nodes_list')).map((n) => n.name), ['neighbour-node']);
    // Only the neighbour's own built-in local account, never tenant 1's accounts.
    const theirs = await other.call<any[]>('accounts_list');
    assert.deepEqual(theirs.map((a) => a.provider), ['local']);
    assert.ok(!theirs.some((a) => a.id === f.accountId || a.id === f.hub.localAccountId(f.tenantId)));
    assert.deepEqual(await other.call('session_list'), []);
    await rejects(other.call('session_get', { sessionId }), 'not_found');
    await rejects(other.call('session_events', { sessionId }), 'not_found');
    await rejects(other.call('session_cancel', { sessionId }), 'not_found');
  });

  it('refuses another tenant\u2019s account and never places work on another tenant\u2019s node', async () => {
    await rejects(other.call('session_create', { accountId: f.accountId, spec: f.spec() }), 'not_found');
    const nodeId = f.nodeIds.get('node-1');
    await rejects(other.call('account_bind_node', { accountId: f.accountId, nodeId, localRef: 'x' }), 'not_found');
    await f.agent('node-1').stop(); // tenant 1 has no live node now
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_nodes_list')).every((n) => !n.online), 'node-1 offline');
    const queued = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec() });
    await sleep(300);
    assert.equal((await f.session(queued.id)).state, 'queued');
    const leaked = f.hub.store.all(`SELECT id FROM commands WHERE session_id = ? AND node_id != ?`, queued.id, nodeId!);
    assert.deepEqual(leaked, []);
  });

  it('ignores events a node sends about another tenant\u2019s session', async () => {
    const r = await post(`${f.hubUrl}/node/v1/events`, otherNodeToken, {
      events: [{ sessionId, seq: 999, type: 'state', data: { state: 'failed', error: 'spoofed' }, ts: Date.now() }],
    });
    assert.equal((await r.json()).accepted, 0);
    assert.equal((await f.session(sessionId)).state, 'completed');
  });
});

describe('least privilege', () => {
  let f: Fleet;
  before(async () => {
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'node-1' }, { name: 'node-2' }] });
  });
  after(async () => f.teardown());

  it('keeps token kinds apart (user ≠ node); the disabled gateway does not exist', async () => {
    const nodeToken = f.agent('node-1').opts.token;
    assert.equal((await post(`${f.hubUrl}/mcp`, nodeToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
    assert.equal((await fetch(`${f.hubUrl}/node/v1/commands`, { headers: { authorization: `Bearer ${f.ownerToken}` } })).status, 401);
    assert.equal((await post(`${f.hubUrl}/gateway/anthropic/v1/messages`, f.ownerToken, {})).status, 404);
    assert.equal((await post(`${f.hubUrl}/gateway/anthropic/v1/messages`, nodeToken, {})).status, 404);
  });

  it('restricts admin operations to owners and personal subscriptions to their owner', async () => {
    const member = f.hub.addUser(f.tenantId, 'member@example.com', 'member');
    const m = new McpClient(`${f.hubUrl}/mcp`, member.token);
    await rejects(m.call('fleet_enrollment_code_create'), 'forbidden');
    await rejects(m.call('account_register', { provider: 'anthropic', mode: 'node_subscription', label: 'x' }), 'forbidden');
    await rejects(m.call('session_create', { accountId: f.accountId, spec: f.spec() }), 'account_scope_violation');
  });

  it('never accepts subscription secrets and caps subscription concurrency', async () => {
    await rejects(f.owner.call('account_register', { provider: 'anthropic', mode: 'node_subscription', label: 'x', secret: 'oauth-token' }), 'secret_not_allowed');
    await rejects(f.owner.call('account_register', { provider: 'anthropic', mode: 'node_subscription', label: 'x', policy: { maxConcurrentSessions: 10 } }), 'policy_violation');
    await rejects(f.owner.call('account_register', { provider: 'anthropic', mode: 'hub_api', label: 'x', secret: 'sk' }), 'extension_disabled');
  });

  it('enrollment codes are single-use', async () => {
    const { code } = await f.owner.call('fleet_enrollment_code_create');
    await NodeAgent.enroll(f.hubUrl, code, 'n-a');
    await assert.rejects(NodeAgent.enroll(f.hubUrl, code, 'n-b'), /401/);
  });

  it('a node can only report on sessions assigned to it, and cannot declare quota available', async () => {
    const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 50, stepDelayMs: 20 }) });
    const running = await f.waitState(s.id, 'running');
    const owner = [...f.nodeIds.entries()].find(([, id]) => id === running.nodeId)![0];
    const intruder = owner === 'node-1' ? 'node-2' : 'node-1';
    const r = await post(`${f.hubUrl}/node/v1/events`, f.agent(intruder).opts.token, {
      events: [{ sessionId: s.id, seq: 10_000, type: 'state', data: { state: 'completed' }, ts: Date.now() }],
    });
    assert.equal((await r.json()).accepted, 0);
    const audit = f.hub.store.all<{ action: string }>(`SELECT action FROM audit WHERE action = 'event.rejected_foreign_session'`);
    assert.equal(audit.length, 1);

    // Even the assigned node cannot mark the account available: that is the Hub's call.
    f.hub.onQuotaSignal(f.accountId, { kind: 'exhausted', resetAt: Date.now() + 60_000, source: 'retry_after' }, 'test');
    await post(`${f.hubUrl}/node/v1/events`, f.agent(owner).opts.token, {
      events: [{ sessionId: s.id, seq: 20_000, type: 'quota', data: { kind: 'available', source: 'manual' }, ts: Date.now() }],
    });
    const acc = (await f.owner.call<any[]>('accounts_list')).find((a) => a.id === f.accountId);
    assert.equal(acc.quota.status, 'exhausted');
    await f.owner.call('session_cancel', { sessionId: s.id });
    await f.owner.call('account_quota_reset', { accountId: f.accountId });
  });

  it('redacts session credentials from progress reports', async () => {
    const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 30, stepDelayMs: 20 }) });
    const running = await f.waitState(s.id, 'running');
    const name = [...f.nodeIds.entries()].find(([, id]) => id === running.nodeId)![0];
    const agent = f.agent(name);
    const token = agent.sessionMcpToken(s.id)!;
    await new McpClient(agent.mcpUrl, token).call('session_report_progress', { text: `debug: my token is ${token}` });
    await f.waitFor(async () => (await f.events(s.id)).some((e) => e.data.via === 'mcp'), 'mcp progress');
    const text = JSON.stringify(await f.events(s.id));
    assert.ok(!text.includes(token));
    assert.ok(text.includes('[REDACTED]'));
    // A session token cannot report on behalf of another session.
    assert.equal((await post(agent.mcpUrl, 'not-a-session-token', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
    await f.owner.call('session_cancel', { sessionId: s.id });
  });
});

describe('local execution policy (enforced on the node)', () => {
  it('rejects disallowed workspaces and the Hub reschedules to a node that allows them', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'strict' }, { name: 'lenient' }] });
    try {
      const strict = f.agent('strict');
      const lenient = f.agent('lenient');
      strict.opts.policy.workspaceRoots = [path.join(f.workspaceRoot, 'only-this')];
      lenient.opts.policy.workspaceRoots = [f.workspaceRoot];
      // Make the strict node the preferred placement by loading the lenient one first.
      const ids = [];
      for (let i = 0; i < 3; i++) ids.push((await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 2 }) })).id);
      for (const id of ids) await f.waitState(id, 'completed');
      const rejections = f.hub.store.all<{ data: string }>(`SELECT data FROM events WHERE type = 'rejected_by_node'`);
      assert.ok(rejections.length > 0, 'strict node never rejected anything');
      assert.ok(rejections.every((r) => JSON.parse(r.data).reason === 'policy:workspace'));
      const strictId = f.nodeIds.get('strict');
      const ranOnStrict = f.hub.store.all(`SELECT id FROM sessions WHERE node_id = ?`, strictId!);
      assert.deepEqual(ranOnStrict, []);
    } finally {
      await f.teardown();
    }
  });

  it('fails a session no node is willing to run, and a paused node runs nothing', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      f.agent('node-1').opts.policy.paused = true;
      const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec() });
      const done = await f.waitState(s.id, 'failed');
      assert.equal(done.error, 'no_eligible_node_after_policy_rejections');
      assert.equal(f.provider.calls.length, 0);
    } finally {
      await f.teardown();
    }
  });
});
