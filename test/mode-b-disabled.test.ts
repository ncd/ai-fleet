import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Fleet } from '../src/sim/fleet.ts';
import { McpCallError } from '../src/shared/mcp.ts';
import { sleep } from '../src/shared/http.ts';

// O0: mode B (Hub-owned API credentials + gateway) is a dormant extension, off by default.
// These tests run in the default suite and prove nothing in the Hub can use, mint or route it.
const rejects = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: unknown) => e instanceof McpCallError && e.code === code);

describe('mode B extension disabled by default (O0)', () => {
  let f: Fleet;
  before(async () => {
    f = await Fleet.create({ mode: 'node_subscription' });
  });
  after(async () => f.teardown());

  it('refuses to register hub_api accounts; mode A still works', async () => {
    await rejects(f.owner.call('account_register', { provider: 'anthropic', mode: 'hub_api', label: 'API', secret: 'sk-test' }), 'extension_disabled');
    assert.ok(!f.hubDbContains('sk-test'), 'a refused credential is never stored');
    const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 1 }) });
    await f.waitState(s.id, 'completed');
  });

  it('has no gateway route, with or without a token', async () => {
    for (const auth of [undefined, `Bearer ${f.ownerToken}`, 'Bearer fgw_forged']) {
      const r = await fetch(`${f.hubUrl}/gateway/anthropic/v1/messages`, { method: 'POST', headers: auth ? { authorization: auth } : {}, body: '{}' });
      assert.equal(r.status, 404);
    }
  });

  it('never schedules, resumes or mints a gateway token for hub_api work already in the database', async () => {
    // A database written while the extension was enabled.
    const accountId = randomUUID();
    const sessionId = randomUUID();
    const now = Date.now();
    f.hub.store.run(`INSERT INTO accounts (id, tenant_id, provider, mode, scope, label, policy, created_at) VALUES (?,?,'anthropic','hub_api','tenant','legacy API key',?,?)`,
      accountId, f.tenantId, JSON.stringify({ windows: [], fallbackCooldownMs: 1000, maxConcurrentSessions: 8 }), now);
    f.hub.store.run(`INSERT INTO sessions (id, tenant_id, created_by, account_id, mode, state, desired, spec, created_at, updated_at) VALUES (?,?,?,?,'hub_api','queued','running',?,?,?)`,
      sessionId, f.tenantId, f.userId, accountId, JSON.stringify(f.spec()), now, now);
    f.hub.schedule();
    await sleep(200);
    const s = await f.session(sessionId);
    assert.equal(s.state, 'queued');
    assert.deepEqual(f.hub.store.all('SELECT id FROM commands WHERE session_id = ?', sessionId), []);
    assert.deepEqual(f.hub.store.all(`SELECT hash FROM tokens WHERE kind = 'gateway'`), []);
    assert.ok((await f.events(sessionId)).some((e) => e.type === 'waiting' && e.data.reason === 'hub_api extension disabled'));
    await rejects(f.owner.call('session_create', { accountId, spec: f.spec() }), 'extension_disabled');
  });

  it('drops hub_api from what a node advertises', async () => {
    const agent = f.agent('node-1');
    agent.opts.policy.allowedModes = ['node_subscription', 'hub_api'];
    await f.restartAgent('node-1');
    const n = await f.waitFor(async () => (await f.owner.call<any[]>('fleet_nodes_list')).find((x) => x.name === 'node-1' && x.online), 'node online');
    assert.deepEqual(n.capabilities.modes, ['node_subscription']);
  });
});
