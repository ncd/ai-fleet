// Extension (mode B, simulated provider — no real API credits). Run with `npm run test:ext`.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../../src/sim/fleet.ts';

async function waitInstruction(f: Fleet, sessionId: string, id: string, state: string) {
  return f.waitFor(async () => (await f.session(sessionId)).instructions.find((i: any) => i.id === id && i.state === state), `instruction → ${state}`);
}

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
