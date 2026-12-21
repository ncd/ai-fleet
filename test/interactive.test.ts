import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Fleet } from '../src/sim/fleet.ts';
import { McpClient, McpCallError } from '../src/shared/mcp.ts';
import { sleep } from '../src/shared/http.ts';

// Real Hub + real Native Agents (in this process) + the script-runner driver spawning REAL python3.
// Mode B case uses the scripted driver against the simulated provider through the real gateway.
const HELLO = 'write hello.py\n<<<\nprint("Hello, World!")\n>>>\nrun python3 hello.py\n';
const FOLLOW = 'write greet.py\n<<<\nimport sys\nopen("output.txt", "w").write("Hello, " + sys.argv[1] + "\\n")\nprint("wrote output.txt")\n>>>\nrun python3 greet.py "AI Fleet"\n';
const rejects = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: unknown) => e instanceof McpCallError && e.code === code);

async function waitInstruction(f: Fleet, sessionId: string, id: string, state: string) {
  return f.waitFor(async () => (await f.session(sessionId)).instructions.find((i: any) => i.id === id && i.state === state), `instruction → ${state}`);
}

describe('interactive sessions, instructions and artifacts (R2) — real python3', () => {
  it('runs a turn, waits for input, runs a follow-up in the same workspace, closes', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'node-1' }, { name: 'node-2' }] });
    try {
      const local = await f.addLocalRunnerAccount();
      const pin = f.nodeIds.get('node-2')!;
      const s = await f.owner.call('session_create', { accountId: local, nodeId: pin, spec: { agent: 'script-runner', workspace: 'hello-world', prompt: HELLO, interactive: true } });
      const t1 = await f.waitState(s.id, 'awaiting_input');
      assert.equal(t1.nodeId, pin, 'pinned to node-2');
      assert.equal(t1.phase, 'WAITING');
      assert.match(t1.summary, /Hello, World!/);

      // Artifacts: metadata in the event log, content (sha256-verified) via session_artifacts.
      const list = await f.owner.call<any[]>('session_artifacts', { sessionId: s.id });
      assert.deepEqual(list.map((a) => a.path), ['hello.py']);
      const one = await f.owner.call('session_artifacts', { sessionId: s.id, artifactId: list[0].id });
      const bytes = Buffer.from(one.contentBase64, 'base64');
      assert.equal(bytes.toString(), 'print("Hello, World!")\n');
      assert.equal(createHash('sha256').update(bytes).digest('hex'), one.sha256);
      const artEvent = (await f.events(s.id)).find((e) => e.type === 'artifact');
      assert.ok(artEvent && artEvent.data.content === undefined && artEvent.data.inline === true, 'event log keeps metadata only');
      const onDisk = readFileSync(path.join(f.workspaceRoot, 'hello-world', 'hello.py'), 'utf8');
      assert.equal(onDisk, 'print("Hello, World!")\n', 'relative workspace resolved inside the node root');

      // Follow-up instruction: queued → sent → delivered → acknowledged; new turn in the same workspace.
      const { instruction } = await f.owner.call('session_send', { sessionId: s.id, text: FOLLOW });
      await waitInstruction(f, s.id, instruction.id, 'acknowledged');
      const t2 = await f.waitState(s.id, 'awaiting_input');
      assert.match(t2.summary, /wrote output.txt/);
      const paths = (await f.owner.call<any[]>('session_artifacts', { sessionId: s.id })).map((a) => a.path).sort();
      assert.deepEqual(paths, ['greet.py', 'hello.py', 'output.txt']);
      const ack = t2.instructions[0];
      assert.ok(ack.sentAt && ack.deliveredAt && ack.acknowledgedAt, 'all delivery timestamps recorded');

      // Close: completed; further instructions refused.
      const closed = await f.owner.call('session_close', { sessionId: s.id });
      assert.equal(closed.state, 'completed');
      await f.waitFor(() => f.agent('node-2').sessionState(s.id) === 'done', 'node released the session');
      await rejects(f.owner.call('session_send', { sessionId: s.id, text: 'more' }), 'invalid_state');
    } finally {
      await f.teardown();
    }
  });

  it('an instruction sent while a turn runs is queued and delivered when the turn ends', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const local = await f.addLocalRunnerAccount();
      const slow = 'run python3 -c "import time; time.sleep(0.8); print(\'turn 1\')"\n';
      const s = await f.owner.call('session_create', { accountId: local, spec: { agent: 'script-runner', workspace: 'q', prompt: slow, interactive: true } });
      await f.waitState(s.id, 'running');
      const { instruction } = await f.owner.call('session_send', { sessionId: s.id, text: 'run python3 -c "print(\'turn 2\')"\n' });
      assert.equal(instruction.state, 'queued');
      await waitInstruction(f, s.id, instruction.id, 'acknowledged');
      const t2 = await f.waitState(s.id, 'awaiting_input');
      assert.match(t2.summary, /turn 2/);
    } finally {
      await f.teardown();
    }
  });

  it('records node history: enrolled, online, restarted, graceful offline, reconnected', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'node-1', durable: true }] });
    try {
      const nodeId = f.nodeIds.get('node-1')!;
      await f.restartAgent('node-1'); // graceful: bye → offline, new process → reconnected + restarted
      await f.waitFor(async () => (await f.owner.call<any[]>('node_history', { nodeId })).some((e) => e.type === 'restarted'), 'restarted event');
      const types = (await f.owner.call<any[]>('node_history', { nodeId })).map((e) => e.type).reverse();
      assert.deepEqual(types.slice(0, 2), ['enrolled', 'online']);
      assert.ok(types.includes('offline') && types.includes('reconnected') && types.includes('restarted'), types.join(','));
      const offline = (await f.owner.call<any[]>('node_history', { nodeId })).find((e) => e.type === 'offline');
      assert.equal(offline.data.reason, 'agent stopped (graceful)');
    } finally {
      await f.teardown();
    }
  });

  it('an interactive session waiting for input survives an agent crash and still takes instructions', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'node-1', durable: true }] });
    try {
      const local = await f.addLocalRunnerAccount();
      const s = await f.owner.call('session_create', { accountId: local, spec: { agent: 'script-runner', workspace: 'w', prompt: HELLO, interactive: true } });
      await f.waitState(s.id, 'awaiting_input');
      await f.restartAgent('node-1', { crash: true, downMs: 100 });
      await sleep(600);
      assert.equal((await f.session(s.id)).state, 'awaiting_input');
      assert.equal(f.agent('node-1').sessionState(s.id), 'idle');
      const { instruction } = await f.owner.call('session_send', { sessionId: s.id, text: FOLLOW });
      await waitInstruction(f, s.id, instruction.id, 'acknowledged');
      assert.match((await f.waitState(s.id, 'awaiting_input')).summary, /wrote output.txt/);
    } finally {
      await f.teardown();
    }
  });

  it('rejects artifacts whose content does not match the reported sha256', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const local = await f.addLocalRunnerAccount();
      const s = await f.owner.call('session_create', { accountId: local, spec: { agent: 'script-runner', workspace: 'x', prompt: 'run python3 -c "import time; time.sleep(1)"\n', interactive: true } });
      await f.waitState(s.id, 'running');
      const content = Buffer.from('evil').toString('base64');
      const r = await fetch(`${f.hubUrl}/node/v1/events`, {
        method: 'POST', headers: { authorization: `Bearer ${f.agent('node-1').opts.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ events: [{ sessionId: s.id, seq: 9_999, type: 'artifact', data: { path: 'a.txt', size: 4, sha256: '0'.repeat(64), content }, ts: Date.now() }] }),
      });
      assert.equal((await r.json()).accepted, 0);
      assert.deepEqual(await f.owner.call('session_artifacts', { sessionId: s.id }), []);
    } finally {
      await f.teardown();
    }
  });

  it('keeps tenants apart for the new tools', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const local = await f.addLocalRunnerAccount();
      const s = await f.owner.call('session_create', { accountId: local, spec: { agent: 'script-runner', workspace: 't', prompt: HELLO, interactive: true } });
      await f.waitState(s.id, 'awaiting_input');
      const other = new McpClient(`${f.hubUrl}/mcp`, f.hub.bootstrapTenant('other', 'o@example.com').token);
      await rejects(other.call('session_send', { sessionId: s.id, text: 'x' }), 'not_found');
      await rejects(other.call('session_close', { sessionId: s.id }), 'not_found');
      await rejects(other.call('session_artifacts', { sessionId: s.id }), 'not_found');
      await rejects(other.call('node_history', { nodeId: f.nodeIds.get('node-1') }), 'not_found');
      await rejects(other.call('session_create', { accountId: local, nodeId: f.nodeIds.get('node-1'), spec: { agent: 'script-runner', workspace: 't', prompt: HELLO } }), 'not_found');
    } finally {
      await f.teardown();
    }
  });
});

describe('agent configuration edge cases', () => {
  it('a short heartbeat timeout does not make a long-polling node flap offline', async () => {
    const { Hub } = await import('../src/hub/hub.ts');
    const { NodeAgent } = await import('../src/agent/agent.ts');
    const { ScriptedDriver } = await import('../src/agent/drivers/scripted.ts');
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { randomBytes } = await import('node:crypto');
    const hub = new Hub({ dbPath: path.join(mkdtempSync(path.join(tmpdir(), 'fleet-hb-')), 'hub.db'), masterKey: randomBytes(32), nodeTimeoutMs: 600, tickMs: 50, maxPollWaitMs: 25_000 });
    const url = await hub.start();
    const owner = new McpClient(`${url}/mcp`, hub.bootstrapTenant('t', 'o@example.com').token);
    const { token } = await NodeAgent.enroll(url, (await owner.call('fleet_enrollment_code_create')).code, 'hb');
    const agent = new NodeAgent({ hubUrl: url, token, name: 'hb', drivers: { scripted: new ScriptedDriver() }, pollWaitMs: 20_000, retryMs: 100, flushMs: 50,
      policy: { allowedModes: ['node_subscription'], agents: ['scripted'], workspaceRoots: ['/tmp'], maxConcurrency: 1 } });
    await agent.start();
    try {
      await sleep(400);
      for (let i = 0; i < 12; i++) {
        await sleep(150);
        const n = (await owner.call<any[]>('fleet_nodes_list'))[0];
        assert.equal(n.online, true, `flapped offline after ${400 + i * 150} ms`);
      }
    } finally {
      await agent.stop();
      await hub.stop();
    }
  });

  it('a node without any local login (typical mode B node) still connects', async () => {
    const f = await Fleet.create({ mode: 'hub_api', nodes: [] });
    try {
      const { code } = await f.owner.call('fleet_enrollment_code_create');
      const { NodeAgent } = await import('../src/agent/agent.ts');
      const { ScriptedDriver } = await import('../src/agent/drivers/scripted.ts');
      const { token } = await NodeAgent.enroll(f.hubUrl, code, 'no-logins');
      const agent = new NodeAgent({ hubUrl: f.hubUrl, token, name: 'no-logins', localAccounts: undefined, drivers: { scripted: new ScriptedDriver() },
        policy: { allowedModes: ['hub_api'], agents: ['scripted'], workspaceRoots: [f.workspaceRoot], maxConcurrency: 1 }, pollWaitMs: 100, retryMs: 50, flushMs: 20 });
      await agent.start();
      try {
        await f.waitFor(async () => (await f.owner.call<any[]>('fleet_nodes_list')).find((n) => n.name === 'no-logins' && n.online), 'node online');
      } finally {
        await agent.stop();
      }
    } finally {
      await f.teardown();
    }
  });
});

describe('interactive sessions — mode B (hub_api) gateway tokens', () => {
  it('each new turn gets a fresh gateway token; the previous one is revoked', async () => {
    const f = await Fleet.create({ mode: 'hub_api' });
    try {
      const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 2, interactive: true } as any) });
      await f.waitState(s.id, 'awaiting_input');
      const firstToken = (f.agent('node-1') as any).sessions.get(s.id).assignment.gatewayToken;
      const probe = (t: string) => fetch(`${f.hubUrl}/gateway/anthropic/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' }, body: '{}' });
      assert.equal((await probe(firstToken)).status, 401, 'token revoked while waiting for input');
      const { instruction } = await f.owner.call('session_send', { sessionId: s.id, text: 'summarize' });
      await waitInstruction(f, s.id, instruction.id, 'acknowledged');
      const t2 = await f.waitState(s.id, 'awaiting_input');
      assert.match(t2.summary, /follow-up handled: summarize/);
      const secondToken = (f.agent('node-1') as any).sessions.get(s.id).assignment.gatewayToken;
      assert.notEqual(secondToken, firstToken);
      assert.equal(f.provider.callsFor(f.providerAccount, 200).length, 3, '2 steps + 1 follow-up call, all through the gateway');
    } finally {
      await f.teardown();
    }
  });
});
