import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Fleet } from '../src/sim/fleet.ts';
import { Store } from '../src/hub/store.ts';
import { McpCallError } from '../src/shared/mcp.ts';
import { sleep } from '../src/shared/http.ts';

/** Report CLI quota windows for a session, as the node agent does for a `rate_limit_event`. */
let seq = 50_000;
async function reportWindows(f: Fleet, sessionId: string, windows: { name: string; utilization: number; resetsAt?: number; status: string }[]) {
  const node = f.agent('node-1').opts.token;
  const r = await fetch(`${f.hubUrl}/node/v1/events`, {
    method: 'POST',
    headers: { authorization: `Bearer ${node}`, 'content-type': 'application/json' },
    body: JSON.stringify({ events: [{ sessionId, seq: seq++, type: 'quota', data: { kind: 'status', status: windows.some((w) => w.status === 'rejected') ? 'rejected' : 'allowed', windows, source: 'cli_rate_limit_event' }, ts: Date.now() }] }),
  });
  assert.equal(r.status, 200);
  return (await r.json()) as { accepted: number };
}

const account = async (f: Fleet) => (await f.owner.call<any[]>('accounts_list')).find((a) => a.id === f.accountId);
const inHour = () => Date.now() + 3_600_000;

describe('proactive quota status from the CLI (mode A)', () => {
  it('holds NEW work at the utilization threshold, keeps running work, releases when it drops', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', quota: { maxConcurrentSessions: 2 } });
    try {
      const running = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 400, stepDelayMs: 20 }) });
      await f.waitState(running.id, 'running');
      assert.equal((await reportWindows(f, running.id, [{ name: 'five_hour', utilization: 0.96, resetsAt: inHour(), status: 'allowed' }, { name: 'seven_day', utilization: 0.4, resetsAt: inHour() * 2, status: 'allowed' }])).accepted, 1);

      const acc = await account(f);
      assert.deepEqual(acc.quota.windows.map((w: any) => [w.name, w.utilization]), [['five_hour', 0.96], ['seven_day', 0.4]]);
      assert.match(acc.quota.blockedForNewWork, /five_hour at 96% \(pause at 95%\)/);
      assert.equal(acc.quota.status, 'available', 'a high utilization is not an exhaustion');

      const queued = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 2 }) });
      await sleep(400);
      assert.equal((await f.session(queued.id)).state, 'queued', 'new work must wait');
      assert.equal((await f.session(running.id)).state, 'running', 'running work continues');

      await reportWindows(f, running.id, [{ name: 'five_hour', utilization: 0.4, resetsAt: inHour(), status: 'allowed' }]);
      await f.waitState(queued.id, ['running', 'completed']);
      assert.equal((await account(f)).quota.blockedForNewWork, null);
      await f.owner.call('session_cancel', { sessionId: running.id });
    } finally {
      await f.teardown();
    }
  });

  it('a rejected window exhausts the account and pauses running sessions until its reset time', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 400, stepDelayMs: 20 }) });
      await f.waitState(s.id, 'running');
      const resetsAt = inHour();
      await reportWindows(f, s.id, [{ name: 'five_hour', utilization: 1, resetsAt, status: 'rejected' }]);
      const acc = await account(f);
      assert.equal(acc.quota.status, 'exhausted');
      assert.equal(acc.quota.source, 'cli_status');
      assert.equal(acc.quota.resetAt, resetsAt);
      const paused = await f.waitState(s.id, 'paused');
      assert.equal(paused.pauseReason, 'quota');

      // A node cannot clear an exhaustion by reporting "allowed": only the reset time or the owner can.
      await reportWindows(f, s.id, [{ name: 'five_hour', utilization: 0.1, resetsAt, status: 'allowed' }]);
      assert.equal((await account(f)).quota.status, 'exhausted');
    } finally {
      await f.teardown();
    }
  });

  it('honours a configured threshold and ignores windows that have already reset', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', quota: { pauseAtUtilization: 0.8 } });
    try {
      const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 400, stepDelayMs: 20 }) });
      await f.waitState(s.id, 'running');
      await reportWindows(f, s.id, [{ name: 'five_hour', utilization: 0.85, resetsAt: inHour(), status: 'allowed' }]);
      assert.match((await account(f)).quota.blockedForNewWork, /pause at 80%/);
      await reportWindows(f, s.id, [{ name: 'five_hour', utilization: 0.99, resetsAt: Date.now() - 1000, status: 'allowed' }]);
      assert.equal((await account(f)).quota.blockedForNewWork, null, 'a window past its reset time is stale');
      await f.owner.call('session_cancel', { sessionId: s.id });
    } finally {
      await f.teardown();
    }
  });

  it('rejects an out-of-range threshold and malformed windows', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      await assert.rejects(
        f.owner.call('account_register', { provider: 'anthropic', mode: 'node_subscription', label: 'x', policy: { pauseAtUtilization: 0.3 } }),
        (e: unknown) => e instanceof McpCallError && e.code === 'policy_violation');
      const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 400, stepDelayMs: 20 }) });
      await f.waitState(s.id, 'running');
      await reportWindows(f, s.id, [{ name: 'bad name!', utilization: 5, status: 'allowed' }, { name: 'ok', utilization: Number.NaN, status: 'allowed' }]);
      assert.deepEqual((await account(f)).quota.windows, []);
      await f.owner.call('session_cancel', { sessionId: s.id });
    } finally {
      await f.teardown();
    }
  });
});

describe('hub database migration', () => {
  it('adds the new columns to a database created by the previous version (idempotent)', () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'fleet-mig-')), 'old.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE accounts (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, provider TEXT NOT NULL, mode TEXT NOT NULL, scope TEXT NOT NULL,
      owner_user_id TEXT, label TEXT NOT NULL, secret_enc TEXT, policy TEXT NOT NULL, quota_status TEXT NOT NULL DEFAULT 'available', quota_reset_at INTEGER,
      quota_source TEXT, quota_updated_at INTEGER, spent_usd REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE usage (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, session_id TEXT, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cost_usd REAL, ts INTEGER NOT NULL);
      INSERT INTO usage (account_id, input_tokens, output_tokens, ts) VALUES ('a', 1, 2, 3);`);
    old.close();
    new Store(file).close();
    const s = new Store(file); // second open must not fail
    const cols = (t: string) => (s.db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    assert.ok(cols('accounts').includes('quota_windows') && cols('accounts').includes('quota_windows_at'));
    assert.ok(cols('usage').includes('cache_read_tokens') && cols('usage').includes('cache_creation_tokens'));
    assert.deepEqual({ ...s.get<object>('SELECT input_tokens, cache_read_tokens FROM usage') }, { input_tokens: 1, cache_read_tokens: 0 });
    s.close();
  });
});
