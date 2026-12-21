import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Fleet } from '../src/sim/fleet.ts';
import { NodeAgent } from '../src/agent/agent.ts';
import { ClaudeCodeDriver } from '../src/agent/drivers/claude-code.ts';
import { parseAuthStatus, probeClaudeLogin } from '../src/agent/login-probe.ts';
import { sleep } from '../src/shared/http.ts';

// Mode A (Claude Max/Pro subscription on the node). FAKE Claude CLI only — no real CLI, no quota.
// Real Hub + real Native Agents (in this process) + the real ClaudeCodeDriver and login probe.
const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fixtures', 'fake-claude.mjs');
const FIXTURE = path.join(here, 'fixtures', 'claude-stream', 'complete.jsonl');
const PERSONAL = ['owner-personal@example.com', 'Personal Org', 'org_123'];

describe('login status parsing (no processes)', () => {
  it('keeps only non-secret fields; only the CLI subscription login is eligible', () => {
    const raw = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', apiProvider: 'firstParty', email: PERSONAL[0], orgName: PERSONAL[1] });
    const s = parseAuthStatus(raw, 1);
    assert.deepEqual(s, { loggedIn: true, authMethod: 'claude.ai', plan: 'max', apiProvider: 'firstParty', eligible: true, checkedAt: 1 });
    assert.ok(!JSON.stringify(s).includes('@'));
    assert.equal(parseAuthStatus(JSON.stringify({ loggedIn: true, authMethod: 'api_key' })).eligible, false, 'API key login is not mode A');
    assert.equal(parseAuthStatus(JSON.stringify({ loggedIn: true, authMethod: 'oauth_token' })).eligible, false, 'unverified method');
    assert.equal(parseAuthStatus(JSON.stringify({ loggedIn: false, authMethod: 'claude.ai' })).eligible, false);
    assert.equal(parseAuthStatus('not json').eligible, false);
  });
});

describe('login probe via the (fake) CLI', () => {
  it('runs `auth status --json` with the profile env and strips personal fields', async () => {
    const s = await probeClaudeLogin({ bin: process.execPath, binArgs: [FAKE, FIXTURE, '--auth-status=claude.ai:pro:true'], env: { CLAUDE_CONFIG_DIR: '/tmp/profile-x' } });
    assert.equal(s.eligible, true);
    assert.equal(s.plan, 'pro');
    for (const p of PERSONAL) assert.ok(!JSON.stringify(s).includes(p));
  });
  it('reports a missing CLI as not logged in (no crash)', async () => {
    const s = await probeClaudeLogin({ bin: '/nonexistent/claude' });
    assert.equal(s.loggedIn, false);
    assert.match(s.error ?? '', /cannot run/);
  });
});

/** A mode A node: real agent + real ClaudeCodeDriver + login probe, both backed by the fake CLI. */
async function subscriptionNode(f: Fleet, name: string, o: { auth: string; cliOpts?: string[] }) {
  const { code } = await f.owner.call('fleet_enrollment_code_create');
  const { nodeId, token } = await NodeAgent.enroll(f.hubUrl, code, name);
  const state = { auth: o.auth };
  const profile = mkdtempSync(path.join(tmpdir(), 'fleet-profile-'));
  const agent = new NodeAgent({
    hubUrl: f.hubUrl, token, name, pollWaitMs: 100, retryMs: 50, flushMs: 20, loginProbeIntervalMs: 200,
    drivers: { 'claude-code': new ClaudeCodeDriver({ bin: process.execPath, binArgs: [FAKE, FIXTURE, ...(o.cliOpts ?? [])] }) },
    localAccounts: { 'claude-personal': { provider: 'anthropic', env: { CLAUDE_CONFIG_DIR: profile } } },
    loginProbe: (_ref, acc) => probeClaudeLogin({ bin: process.execPath, binArgs: [FAKE, FIXTURE, `--auth-status=${state.auth}`], env: acc.env }),
    policy: { allowedModes: ['node_subscription'], agents: ['claude-code'], workspaceRoots: [f.workspaceRoot], maxConcurrency: 2 },
  });
  await agent.start();
  await f.owner.call('account_bind_node', { accountId: f.accountId, nodeId, localRef: 'claude-personal' });
  await f.waitFor(async () => (await f.owner.call<any[]>('fleet_nodes_list')).find((n) => n.name === name && n.online && n.capabilities.localAccounts[0]?.login), `${name} online with login`);
  return { agent, nodeId, state };
}

describe('mode A subscription: Hub dispatches, node authenticates (fake CLI)', () => {
  it('reports the verified login as metadata only; the Hub never stores personal data or credentials', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [] });
    try {
      const a = await subscriptionNode(f, 'mac-a', { auth: 'claude.ai:max:true' });
      const node = (await f.owner.call<any[]>('fleet_nodes_list')).find((n) => n.name === 'mac-a');
      assert.deepEqual({ ...node.capabilities.localAccounts[0].login, checkedAt: 0 }, { loggedIn: true, authMethod: 'claude.ai', plan: 'max', eligible: true, checkedAt: 0 });
      const acc = (await f.owner.call<any[]>('accounts_list')).find((x) => x.id === f.accountId);
      assert.equal(acc.logins[0].login.eligible, true);
      for (const p of PERSONAL) assert.ok(!f.hubDbContains(p), `Hub DB contains ${p}`);
      await a.agent.stop();
    } finally {
      await f.teardown();
    }
  });

  it('places work only on nodes with a verified subscription login, and explains the wait', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [] });
    try {
      const good = await subscriptionNode(f, 'mac-good', { auth: 'claude.ai:max:true' });
      const bad = await subscriptionNode(f, 'mac-apikey', { auth: 'api_key::true' });
      const s1 = await f.owner.call('session_create', { accountId: f.accountId, spec: { agent: 'claude-code', workspace: 'a', prompt: 'hi' } });
      const d1 = await f.waitState(s1.id, ['completed', 'failed']);
      assert.equal(d1.nodeId, good.nodeId, 'only the verified node may run it');
      // Pinned to the node whose login is an API key: stays queued with a visible reason.
      const s2 = await f.owner.call('session_create', { accountId: f.accountId, nodeId: bad.nodeId, spec: { agent: 'claude-code', workspace: 'b', prompt: 'hi' } });
      await sleep(400);
      assert.equal((await f.session(s2.id)).state, 'queued');
      const wait = (await f.events(s2.id)).find((e) => e.type === 'waiting');
      assert.match(wait?.data.reason ?? '', /no online node with a verified subscription login/);
      // The owner signs in with the subscription on that node → the next login check unblocks it.
      bad.state.auth = 'claude.ai:pro:true';
      const d2 = await f.waitState(s2.id, ['completed', 'failed'], 8000);
      assert.equal(d2.state, 'completed');
      assert.equal(d2.nodeId, bad.nodeId);
      await good.agent.stop();
      await bad.agent.stop();
    } finally {
      await f.teardown();
    }
  });

  it('records per-turn evidence (apiKeySource=none) and resumes the same conversation on follow-ups', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [] });
    try {
      const n = await subscriptionNode(f, 'mac-1', { auth: 'claude.ai:max:true' });
      const s = await f.owner.call('session_create', { accountId: f.accountId, spec: { agent: 'claude-code', workspace: 'c', prompt: 'say pong', interactive: true } });
      await f.waitState(s.id, 'awaiting_input');
      await f.owner.call('session_send', { sessionId: s.id, text: 'say pong 2' });
      await f.waitFor(async () => (await f.events(s.id)).filter((e) => e.data?.action === 'auth').length >= 2, 'second turn started');
      await f.waitState(s.id, 'awaiting_input');
      const turns = (await f.events(s.id)).filter((e) => e.data?.action === 'auth').map((e) => e.data);
      assert.deepEqual(turns.map((t) => t.apiKeySource), ['none', 'none'], 'both turns on the subscription login');
      assert.deepEqual(turns.map((t) => t.resumed), [false, true]);
      assert.equal(turns[0].nativeSessionId, turns[1].nativeSessionId, 'follow-up resumed the same native session');
      await n.agent.stop();
    } finally {
      await f.teardown();
    }
  });

  it('a turn that would use an API key is stopped at runtime and the reason reaches the Hub', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [] });
    try {
      const n = await subscriptionNode(f, 'mac-misconfigured', { auth: 'claude.ai:max:true', cliOpts: ['--api-key-source=ANTHROPIC_API_KEY', '--delay-ms=30'] });
      const s = await f.owner.call('session_create', { accountId: f.accountId, spec: { agent: 'claude-code', workspace: 'd', prompt: 'hi' } });
      const d = await f.waitState(s.id, ['completed', 'failed']);
      assert.equal(d.state, 'failed');
      assert.match(d.error, /^api_key_in_use/);
      await n.agent.stop();
    } finally {
      await f.teardown();
    }
  });
});

describe('agent CLI helpers', () => {
  it('auth-status prints the non-secret login state and never personal fields', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleet-cfg-'));
    const cfg = path.join(dir, 'agent.json');
    (await import('node:fs')).writeFileSync(cfg, JSON.stringify({
      hubUrl: 'http://127.0.0.1:1', name: 'x', tokenFile: path.join(dir, 'node.token'),
      policy: { allowedModes: ['node_subscription'], agents: ['claude-code'], workspaceRoots: [dir], maxConcurrency: 1 },
      localAccounts: { 'claude-personal': { provider: 'anthropic', env: { CLAUDE_CONFIG_DIR: '~/.claude-test-profile' } } },
      drivers: { 'claude-code': { bin: process.execPath, binArgs: [FAKE, FIXTURE, '--auth-status=claude.ai:max:true'] } },
    }));
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(here, '..', 'src', 'agent', 'main.ts'), 'auth-status', cfg], { encoding: 'utf8' });
    assert.match(out, /claude-personal: .*"eligible":true/);
    for (const p of PERSONAL) assert.ok(!out.includes(p));
    assert.ok(!existsSync(path.join(dir, 'node.token')), 'auth-status does not enroll or connect');
    void readFileSync;
  });
});
