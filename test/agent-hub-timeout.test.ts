import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { NodeAgent } from '../src/agent/agent.ts';

// R2 (O8C-4 residual): a Hub that accepts the connection but never answers must not block the
// agent. Before the fix the events POST relied on fetch's ~300 s headers timeout, so the flush mutex —
// and the publish loop's pre-permit flush behind it — stalled for minutes before it saw a cancel.
describe('agent Hub request timeout (R2)', () => {
  it('a hung events POST gives up after hubTimeoutMs, keeps the events, and frees the flush mutex', async () => {
    const hung: http.ServerResponse[] = [];
    const server = http.createServer((_req, res) => { hung.push(res); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const agent = new NodeAgent({
      hubUrl: `http://127.0.0.1:${port}`, token: 'x', name: 'hung', mcp: false, drivers: {},
      policy: { allowedModes: ['node_subscription'], agents: [], workspaceRoots: ['/tmp'], maxConcurrency: 1 },
      hubTimeoutMs: 300,
    });
    const a = agent as any;
    try {
      a.outbox.push({ sessionId: 's1', seq: 1, type: 'status', ts: Date.now(), data: {} });
      a.helloDone = true;
      const t0 = Date.now();
      await a.flush();
      const first = Date.now() - t0;
      assert.ok(first >= 250 && first < 3_000, `first flush returned after ${first} ms`);
      assert.equal(a.outbox.length, 1, 'an unacknowledged event is kept for the next flush');
      assert.equal(a.helloDone, false, 'a failed flush makes the agent say hello again');
      // The mutex is free: two more flushes both finish instead of queuing behind a hung request.
      const t1 = Date.now();
      await Promise.all([a.flush(), a.flush()]);
      assert.ok(Date.now() - t1 < 3_000);
      assert.equal(a.outbox.length, 1);
      assert.ok(hung.length >= 3, 'every flush really reached the hung Hub');
    } finally {
      for (const res of hung) res.destroy();
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
