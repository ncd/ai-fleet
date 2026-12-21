import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../src/sim/fleet.ts';
import { NodeAgent } from '../src/agent/agent.ts';
import { ScriptRunnerDriver } from '../src/agent/drivers/script-runner.ts';
import { parseVersion } from '../src/agent/capabilities.ts';
import { McpCallError } from '../src/shared/mcp.ts';

// O1 capability registry. Real agents in this process; tools are probed with REAL `python3 --version`.
const post = (url: string, token: string, body: unknown) =>
  fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('capability registry (O1)', () => {
  let f: Fleet;
  before(async () => {
    f = await Fleet.create({
      mode: 'node_subscription',
      nodes: [{ name: 'ai-node', labels: { gpu: 'none', env: 'lab' } }, { name: 'runner', loggedIn: false, labels: { docker: 'true' } }],
    });
  });
  after(async () => f.teardown());

  const caps = async (name: string) => {
    const all = await f.owner.call<any[]>('fleet_capabilities');
    return f.waitFor(() => all.find((n) => n.name === name && n.tools.length > 0), `${name} capabilities`);
  };

  it('a real agent reports probed tools, resources, labels and permissions', async () => {
    const n = await caps('ai-node');
    const py = n.tools.find((t: any) => t.name === 'python3');
    assert.match(py.version, /^3\.\d+/, 'real python3 --version');
    assert.equal(n.resources.os, process.platform);
    assert.equal(n.resources.arch, process.arch);
    assert.ok(n.resources.cpus > 0 && n.resources.memMb > 0);
    assert.deepEqual(n.resources.labels, { gpu: 'none', env: 'lab' });
    assert.deepEqual(n.permissions, { commands: ['python3'], workspaceRoots: 1, network: 'unknown' });
    assert.deepEqual(n.drivers, [{ name: 'scripted', kind: 'ai' }, { name: 'script-runner', kind: 'execution' }]);
  });

  it('computes AI availability per node; a node without AI login is still listed for execution work', async () => {
    const ai = await caps('ai-node');
    assert.equal(ai.ai.length, 1);
    assert.deepEqual({ ...ai.ai[0], quota: undefined }, { accountId: f.accountId, provider: 'anthropic', label: 'Claude Max (owner)', drivers: ['scripted'], available: true, reason: null, quota: undefined });
    const runner = await caps('runner');
    assert.deepEqual(runner.ai, []);
    assert.ok(runner.drivers.some((d: any) => d.name === 'script-runner' && d.kind === 'execution'));

    // A quota-blocked account is reported as unavailable, with the reason.
    f.hub.onQuotaSignal(f.accountId, { kind: 'exhausted', resetAt: Date.now() + 60_000, source: 'retry_after' }, 'test');
    const blocked = (await f.owner.call<any[]>('fleet_capabilities', { nodeId: f.nodeIds.get('ai-node') }))[0];
    assert.equal(blocked.ai[0].available, false);
    assert.equal(blocked.ai[0].reason, 'exhausted');
    await f.owner.call('account_quota_reset', { accountId: f.accountId });
  });

  it('never exposes local refs, paths, emails or tokens', async () => {
    const text = JSON.stringify(await f.owner.call('fleet_capabilities'));
    for (const secret of ['claude-main', 'local-runner', f.workspaceRoot, 'owner@example.com', f.ownerToken, f.agent('ai-node').opts.token]) {
      assert.ok(!text.includes(secret), `leaked ${secret}`);
    }
  });

  it('sanitizes what a node claims; the old capability shape still works', async () => {
    const token = f.agent('runner').opts.token;
    const r = await post(`${f.hubUrl}/node/v1/hello`, token, {
      name: 'runner', sessions: [],
      capabilities: {
        agents: ['script-runner'], modes: ['node_subscription'], localAccounts: [], maxConcurrency: 1,
        tools: [{ name: '/usr/bin/python3', version: '3.12' }, { name: 'node', version: 'v26 <script>' }, { name: 'ok', version: '1.2.3' }],
        resources: { os: 'darwin', arch: 'arm64', cpus: 8, memMb: 1024, labels: { 'Owner Email': 'me@example.com', team: 'me@example.com', env: 'lab' } },
        permissions: { commands: ['/bin/sh', 'python3'], workspaceRoots: 2, network: 'everything' },
      },
    });
    assert.equal(r.status, 200);
    const n = (await f.owner.call<any[]>('fleet_capabilities', { nodeId: f.nodeIds.get('runner') }))[0];
    assert.deepEqual(n.tools, [{ name: 'node', version: null }, { name: 'ok', version: '1.2.3' }]);
    assert.deepEqual(n.resources.labels, { env: 'lab' });
    assert.deepEqual(n.permissions, { commands: ['python3'], workspaceRoots: 2, network: 'unknown' });

    const old = await post(`${f.hubUrl}/node/v1/hello`, token, { name: 'runner', sessions: [], capabilities: { agents: ['script-runner'], modes: ['node_subscription'], localAccounts: [], maxConcurrency: 1 } });
    assert.equal(old.status, 200);
    const legacy = (await f.owner.call<any[]>('fleet_capabilities', { nodeId: f.nodeIds.get('runner') }))[0];
    assert.deepEqual({ tools: legacy.tools, resources: legacy.resources, permissions: legacy.permissions }, { tools: [], resources: null, permissions: null });
    await f.restartAgent('runner'); // back to the real agent's report
  });

  it('is tenant-scoped', async () => {
    const other = f.hub.bootstrapTenant('neighbour', 'n@example.com');
    const { McpClient } = await import('../src/shared/mcp.ts');
    const c = new McpClient(`${f.hubUrl}/mcp`, other.token);
    assert.deepEqual(await c.call('fleet_capabilities'), []);
    await assert.rejects(c.call('fleet_capabilities', { nodeId: f.nodeIds.get('ai-node') }), (e: unknown) => e instanceof McpCallError && e.code === 'not_found');
  });
});

describe('tool probing on the node (O1)', () => {
  it('probes only the commands the local policy allows', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [] });
    try {
      const { code } = await f.owner.call('fleet_enrollment_code_create');
      const { token } = await NodeAgent.enroll(f.hubUrl, code, 'probe');
      const probed: string[] = [];
      const agent = new NodeAgent({
        hubUrl: f.hubUrl, token, name: 'probe', mcp: false,
        drivers: { 'script-runner': new ScriptRunnerDriver({ allowedCommands: ['python3', '/usr/bin/env'] }) },
        policy: { allowedModes: ['node_subscription'], agents: ['script-runner'], commands: ['python3', '/usr/bin/env'], workspaceRoots: [f.workspaceRoot], maxConcurrency: 1 },
        toolProbe: async (cmd) => { probed.push(cmd); return cmd === 'python3' ? '3.99.1' : null; },
        pollWaitMs: 100, retryMs: 50, flushMs: 20,
      });
      await agent.start();
      try {
        const n = await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((x) => x.name === 'probe' && x.online), 'probe node');
        assert.deepEqual(probed, ['python3', '/usr/bin/env']);
        assert.deepEqual(n.tools, [{ name: 'python3', version: '3.99.1' }, { name: 'env', version: null }]);
        assert.deepEqual(n.permissions.commands, ['python3', 'env'], 'basenames only: no local paths');
      } finally {
        await agent.stop();
      }
    } finally {
      await f.teardown();
    }
  });

  it('parses versions from typical --version output', () => {
    assert.equal(parseVersion('Python 3.12.16'), '3.12.16');
    assert.equal(parseVersion('Docker version 29.9.1, build abc'), '29.9.1');
    assert.equal(parseVersion('v26.15.1'), '26.15.1');
    assert.equal(parseVersion('no version here'), null);
  });
});
