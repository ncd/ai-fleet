// Extension (mode B, simulated provider — no real API credits). Run with `npm run test:ext`.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../../src/sim/fleet.ts';
import { McpCallError } from '../../src/shared/mcp.ts';
import { sleep } from '../../src/shared/http.ts';

async function rejects(p: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(p, (err: unknown) => err instanceof McpCallError && err.code === code);
}

const post = (url: string, token: string, body: unknown) =>
  fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('hub_api least privilege (extension enabled)', () => {
  let f: Fleet;
  before(async () => {
    f = await Fleet.create({ mode: 'hub_api' });
  });
  after(async () => f.teardown());

  it('the gateway accepts only gateway tokens (user ≠ node ≠ gateway)', async () => {
    const nodeToken = f.agent('node-1').opts.token;
    assert.equal((await post(`${f.hubUrl}/gateway/anthropic/v1/messages`, f.ownerToken, {})).status, 401);
    assert.equal((await post(`${f.hubUrl}/gateway/anthropic/v1/messages`, nodeToken, {})).status, 401);
  });

  it('hub_api accounts need an API credential', async () => {
    await rejects(f.owner.call('account_register', { provider: 'anthropic', mode: 'hub_api', label: 'x' }), 'secret_required');
  });
});

describe('hub_api local policy (extension enabled)', () => {
  it('never offers a mode the node does not allow', async () => {
    const f = await Fleet.create({ mode: 'hub_api', nodes: [{ name: 'subs-only', policy: { allowedModes: ['node_subscription'] } }] }).catch((e) => e);
    // Fleet.create waits for modes to be reported; a node allowing only another mode still reports it.
    if (f instanceof Error) throw f;
    try {
      const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec() });
      await sleep(300);
      assert.equal((await f.session(s.id)).state, 'queued');
      assert.deepEqual(f.hub.store.all(`SELECT id FROM commands WHERE session_id = ?`, s.id), []);
    } finally {
      await f.teardown();
    }
  });
});

describe('hub_api budget', () => {
  it('pauses on budget exhaustion and does not auto-resume', async () => {
    const f = await Fleet.create({ mode: 'hub_api', quota: { budgetUsd: 0.0005 } });
    try {
      // Each simulated call costs (12*3 + 8*15)/1e6 = $0.000156 → the 4th call exceeds the budget.
      const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 10 }) });
      const paused = await f.waitState(s.id, 'paused');
      assert.equal(paused.pauseReason, 'quota');
      const acc = (await f.owner.call<any[]>('accounts_list')).find((a) => a.id === f.accountId);
      assert.equal(acc.quota.status, 'exhausted');
      assert.equal(acc.quota.resetAt, null);
      assert.equal(acc.quota.source, 'hub_budget');
      assert.ok(acc.spentUsd >= 0.0005 && acc.spentUsd < 0.001);
      await sleep(500);
      assert.equal((await f.session(s.id)).state, 'paused');
    } finally {
      await f.teardown();
    }
  });
});
