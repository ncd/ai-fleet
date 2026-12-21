import assert from 'node:assert/strict';
import { McpClient } from '../shared/mcp.ts';
import { sleep } from '../shared/http.ts';
import type { ExecutionMode } from '../shared/types.ts';
import { Fleet, TEST_TIMINGS } from './fleet.ts';

/**
 * A/B scenario suite. Every scenario runs unchanged against both execution modes, asserts the
 * required behaviour, and returns metrics for docs/ab-evaluation.md (scripts/ab-eval.ts).
 */
export type Metrics = Record<string, number | string | boolean | null>;
export interface Scenario {
  name: string;
  run(mode: ExecutionMode): Promise<Metrics>;
}

async function withFleet<T>(f: Fleet, fn: (f: Fleet) => Promise<T>): Promise<T> {
  try {
    return await fn(f);
  } finally {
    await f.teardown();
  }
}

const okCalls = (f: Fleet, from = 0, to = Infinity) =>
  f.provider.callsFor(f.providerAccount, 200).filter((c) => c.at >= from && c.at <= to).length;

/** Node events must arrive exactly once and in order: seq 1..n with no gaps or duplicates. */
function nodeSeqIntegrity(events: any[]): { contiguous: boolean; duplicates: number; count: number } {
  const seqs = events.filter((e) => e.seq !== null).map((e) => e.seq as number);
  const unique = new Set(seqs);
  const sorted = [...unique].sort((a, b) => a - b);
  return { contiguous: sorted.every((s, i) => s === i + 1), duplicates: seqs.length - unique.size, count: seqs.length };
}

async function progressStep(f: Fleet, id: string, min: number): Promise<void> {
  await f.waitFor(async () => ((await f.session(id)).latestProgress?.step ?? 0) >= min, `progress ≥ ${min}`);
}

export const scenarios: Scenario[] = [
  {
    name: 'concurrent_sessions',
    run: async (mode) =>
      withFleet(await Fleet.create({ mode, nodes: [{ name: 'node-1' }, { name: 'node-2' }], quota: { maxConcurrentSessions: 2 } }), async (f) => {
        const t0 = Date.now();
        const ids: string[] = [];
        for (let i = 0; i < 6; i++) {
          ids.push((await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 3, stepDelayMs: 40 }) })).id);
        }
        let maxAccount = 0;
        let maxNode = 0;
        for (;;) {
          const a = f.hub.store.get<{ c: number }>(`SELECT COUNT(*) c FROM sessions WHERE account_id = ? AND state IN ('assigned','running','resuming')`, f.accountId)!.c;
          const n = f.hub.store.get<{ c: number }>(`SELECT MAX(c) c FROM (SELECT COUNT(*) c FROM sessions WHERE state IN ('assigned','running','resuming') GROUP BY node_id)`)!.c ?? 0;
          maxAccount = Math.max(maxAccount, a);
          maxNode = Math.max(maxNode, n);
          const done = f.hub.store.get<{ c: number }>(`SELECT COUNT(*) c FROM sessions WHERE state IN ('completed','failed','cancelled','lost')`)!.c;
          if (done === ids.length) break;
          if (Date.now() - t0 > 15_000) throw new Error('timeout: concurrent sessions');
          await sleep(5);
        }
        const states = await Promise.all(ids.map(async (id) => (await f.session(id)).state));
        assert.deepEqual(states, ids.map(() => 'completed'));
        assert.ok(maxAccount <= 2, `account concurrency cap violated: ${maxAccount}`);
        assert.ok(maxNode <= 2, `node concurrency cap violated: ${maxNode}`);
        return { completed: 6, maxActivePerAccount: maxAccount, maxActivePerNode: maxNode, durationMs: Date.now() - t0, humanSetupSteps2Nodes: f.setupSteps.length };
      }),
  },
  {
    name: 'quota_exhaustion',
    run: async (mode) => {
      // Provider allows 3 requests per 700 ms per ACCOUNT. hub_api additionally knows the window.
      const quota = mode === 'hub_api'
        ? { maxConcurrentSessions: 2, windows: [{ name: 'rolling', durationMs: 700, maxRequests: 3 }] }
        : { maxConcurrentSessions: 2 };
      const nodes = mode === 'node_subscription'
        ? [{ name: 'node-1', extraLogins: { 'claude-alt': 'acct-alt' } }, { name: 'node-2' }]
        : [{ name: 'node-1' }, { name: 'node-2' }];
      const f = await Fleet.create({ mode, nodes, quota, provider: { windowMs: 700, maxRequests: 3, resetSignal: 'retry_after' } });
      return withFleet(f, async () => {
        let altAccountId: string | null = null;
        if (mode === 'node_subscription') {
          // A second, healthy personal account exists on node-1. It must never be used implicitly.
          f.provider.addAccount('acct-alt', { windowMs: 60_000, maxRequests: 10_000 });
          altAccountId = (await f.owner.call('account_register', { provider: 'anthropic', mode: 'node_subscription', label: 'Second personal plan', policy: { fallbackCooldownMs: 300 } })).id;
          await f.owner.call('account_bind_node', { accountId: altAccountId, nodeId: f.nodeIds.get('node-1'), localRef: 'claude-alt' });
        }
        const t0 = Date.now();
        const ids = [
          (await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 4 }) })).id,
          (await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 4 }) })).id,
        ];
        await f.waitFor(async () => {
          const ss = await Promise.all(ids.map((id) => f.session(id)));
          return ss.every((s) => s.state === 'completed');
        }, 'both sessions complete across quota windows', 15_000);

        const all = await Promise.all(ids.map((id) => f.events(id)));
        const resumeGaps: number[] = [];
        let pauses = 0;
        for (const evs of all) {
          for (let i = 0; i < evs.length; i++) {
            const e = evs[i];
            if (e.type !== 'quota') continue;
            pauses++;
            const resetAt = typeof e.data.resetAt === 'number' ? e.data.resetAt : e.ts + (e.data.retryAfterMs ?? 0);
            const resumed = evs.slice(i).find((x: any) => x.type === 'state' && x.data.state === 'running');
            if (resumed) resumeGaps.push(Math.max(0, resumed.ts - resetAt));
          }
        }
        assert.ok(pauses > 0, 'expected at least one quota pause');
        assert.equal(okCalls(f), 8, 'steps lost or duplicated across quota pauses');
        const sessions = await Promise.all(ids.map((id) => f.session(id)));
        assert.ok(sessions.every((s) => s.accountId === f.accountId), 'session switched account');
        const altCalls = f.provider.callsFor('acct-alt').length;
        assert.equal(altCalls, 0, 'second personal account was used automatically');
        const signals = f.hub.store.all<{ source: string; reporter: string }>(`SELECT source, reporter FROM quota_signals WHERE account_id = ? AND kind = 'exhausted'`, f.accountId);
        assert.ok(signals.length > 0, 'no quota signal recorded');
        return {
          completed: 2,
          quotaPauses: pauses,
          provider429s: f.provider.callsFor(f.providerAccount, 429).length,
          avgResumeAfterResetMs: resumeGaps.length ? Math.round(resumeGaps.reduce((a, b) => a + b, 0) / resumeGaps.length) : null,
          signalSources: [...new Set(signals.map((s) => `${s.reporter.split(':')[0]}/${s.source}`))].join(' '),
          accountSwitches: 0,
          altAccountCalls: mode === 'node_subscription' ? altCalls : 'n/a',
          durationMs: Date.now() - t0,
        };
      });
    },
  },
  {
    name: 'pause_resume',
    run: async (mode) =>
      withFleet(await Fleet.create({ mode }), async (f) => {
        const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 6, stepDelayMs: 80 }) });
        await progressStep(f, s.id, 2);
        const tPause = Date.now();
        await f.owner.call('session_pause', { sessionId: s.id });
        const paused = await f.waitState(s.id, 'paused');
        const pauseLatency = Date.now() - tPause;
        assert.equal(paused.pauseReason, 'user');
        const callsAtPause = okCalls(f);
        await sleep(400);
        assert.equal((await f.session(s.id)).state, 'paused', 'user pause must not auto-resume');
        assert.equal(okCalls(f), callsAtPause, 'model calls while paused');
        const tResume = Date.now();
        await f.owner.call('session_resume', { sessionId: s.id });
        await f.waitFor(async () => (await f.session(s.id)).state === 'running' || (await f.session(s.id)).state === 'completed', 'resumed');
        const resumeLatency = Date.now() - tResume;
        await f.waitState(s.id, 'completed');
        assert.equal(okCalls(f), 6, 'steps redone after resume');
        return { pauseLatencyMs: pauseLatency, resumeLatencyMs: resumeLatency, redoneSteps: okCalls(f) - 6 };
      }),
  },
  {
    name: 'live_progress',
    run: async (mode) =>
      withFleet(await Fleet.create({ mode }), async (f) => {
        const t0 = Date.now();
        const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 5, stepDelayMs: 120 }) });
        // Orchestrator-style long-poll over the Hub MCP server.
        let cursor = 0;
        let firstProgressMs: number | null = null;
        let progressWhileInProgress = 0;
        for (;;) {
          const r = await f.owner.call('session_events', { sessionId: s.id, after: cursor, waitMs: 1000 });
          cursor = r.cursor;
          const progress = r.events.filter((e: any) => e.type === 'progress');
          if (progress.length && r.session.phase === 'IN_PROGRESS') {
            progressWhileInProgress += progress.length;
            firstProgressMs ??= Date.now() - t0;
            if (progressWhileInProgress === 2) {
              // The AI session itself reports an interim result through the node-level MCP server.
              const agent = f.agent('node-1');
              const nodeMcp = new McpClient(agent.mcpUrl, agent.sessionMcpToken(s.id)!);
              await nodeMcp.call('session_report_progress', { text: 'interim report: tests written, implementing', percent: 40 });
            }
          }
          if (r.session.state === 'completed') break;
          if (Date.now() - t0 > 10_000) throw new Error('timeout: live progress');
        }
        const events = await f.events(s.id);
        const viaMcp = events.some((e) => e.type === 'progress' && e.data.via === 'mcp');
        assert.ok(firstProgressMs !== null && progressWhileInProgress >= 2, 'no interim progress before completion');
        assert.ok(viaMcp, 'node MCP progress report not delivered');
        return { timeToFirstProgressMs: firstProgressMs, progressEventsBeforeCompletion: progressWhileInProgress, nodeMcpReportDelivered: viaMcp };
      }),
  },
  {
    name: 'node_disconnect',
    run: async (mode) =>
      withFleet(await Fleet.create({ mode }), async (f) => {
        const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 12, stepDelayMs: 60 }) });
        await progressStep(f, s.id, 2);
        const agent = f.agent('node-1');
        const tCut = Date.now();
        agent.setPartitioned(true);
        await f.waitState(s.id, 'disconnected', 3000);
        const detectMs = Date.now() - tCut;
        await sleep(Math.max(0, 900 - detectMs));
        const tHeal = Date.now();
        const stepsDuringPartition = okCalls(f, tCut, tHeal);
        agent.setPartitioned(false);
        await f.waitFor(async () => ['running', 'completed'].includes((await f.session(s.id)).state), 'reconnected');
        const recoverMs = Date.now() - tHeal;
        const done = await f.waitState(s.id, 'completed', 8000);
        const integrity = nodeSeqIntegrity(await f.events(s.id));
        assert.equal(done.state, 'completed');
        assert.ok(integrity.contiguous && integrity.duplicates === 0, 'event stream gap/duplicate');
        assert.equal(okCalls(f), 12, 'steps lost or duplicated');
        return { detectDisconnectMs: detectMs, stepsDoneDuringPartition: stepsDuringPartition, recoverAfterHealMs: recoverMs, eventGapsOrDuplicates: integrity.duplicates + (integrity.contiguous ? 0 : 1) };
      }),
  },
  {
    name: 'node_lost',
    run: async (mode) =>
      withFleet(await Fleet.create({ mode }), async (f) => {
        const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 200, stepDelayMs: 30 }) });
        await progressStep(f, s.id, 1);
        const agent = f.agent('node-1');
        const tCut = Date.now();
        agent.setPartitioned(true);
        const lost = await f.waitState(s.id, 'lost', 5000);
        const lostMs = Date.now() - tCut;
        agent.setPartitioned(false);
        await f.waitFor(() => agent.sessionState(s.id) === 'done', 'zombie stopped on node', 5000);
        const after = okCalls(f);
        await sleep(300);
        assert.equal(lost.state, 'lost');
        assert.equal(okCalls(f), after, 'zombie kept calling the model');
        assert.equal((await f.session(s.id)).state, 'lost');
        return { lostAfterMs: lostMs, zombieStopped: true, configuredGraceMs: TEST_TIMINGS.hub.lostAfterMs };
      }),
  },
  {
    name: 'hub_restart',
    run: async (mode) =>
      withFleet(await Fleet.create({ mode }), async (f) => {
        const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 12, stepDelayMs: 60 }) });
        await progressStep(f, s.id, 2);
        const tDown = Date.now();
        await f.stopHub();
        await sleep(800);
        const stepsDuringOutage = okCalls(f, tDown, Date.now());
        await f.startHub();
        const tUp = Date.now();
        f.owner = new McpClient(`${f.hubUrl}/mcp`, f.ownerToken);
        const done = await f.waitState(s.id, 'completed', 8000);
        const integrity = nodeSeqIntegrity(await f.events(s.id));
        assert.equal(done.state, 'completed');
        assert.ok(integrity.contiguous && integrity.duplicates === 0, 'event stream gap/duplicate after restart');
        assert.equal(okCalls(f), 12);
        return { stepsDoneDuringHubOutage: stepsDuringOutage, completeAfterRestartMs: Date.now() - tUp, eventGapsOrDuplicates: integrity.duplicates + (integrity.contiguous ? 0 : 1) };
      }),
  },
  {
    name: 'hub_restart_during_quota_wait',
    run: async (mode) =>
      withFleet(await Fleet.create({ mode, provider: { windowMs: 1200, maxRequests: 2, resetSignal: 'retry_after' } }), async (f) => {
        const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 3 }) });
        await f.waitState(s.id, 'paused');
        await f.restartHub(150);
        f.owner = new McpClient(`${f.hubUrl}/mcp`, f.ownerToken);
        const acc = (await f.owner.call<any[]>('accounts_list')).find((a) => a.id === f.accountId);
        const persisted = acc.quota.status === 'exhausted' && typeof acc.quota.resetAt === 'number';
        assert.ok(persisted, 'quota state lost on Hub restart');
        const done = await f.waitState(s.id, 'completed', 8000);
        assert.equal(done.state, 'completed');
        return { quotaStatePersisted: persisted, resumedByNewHubProcess: true };
      }),
  },
  {
    name: 'credential_exposure',
    run: async (mode) =>
      withFleet(await Fleet.create({ mode }), async (f) => {
        const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 2 }) });
        let gatewayToken: string | undefined;
        await f.waitFor(() => {
          gatewayToken = (f.agent('node-1') as any).sessions.get(s.id)?.assignment.gatewayToken;
          return f.agent('node-1').sessionState(s.id) !== undefined;
        }, 'assignment on node');
        await f.waitState(s.id, 'completed');
        const nodeCredential = Object.values((f.agent('node-1').opts.localAccounts)).map((a) => a.token).find(Boolean);
        const providerCredInHubDbPlaintext = mode === 'hub_api' ? f.hubDbContains(f.apiKey) : f.hubDbContains(nodeCredential!);
        const accounts = await f.owner.call<any[]>('accounts_list');
        const listLeaksSecret = JSON.stringify(accounts).includes(f.apiKey || 'sub-');
        const eventsLeak = JSON.stringify(await f.events(s.id)).match(/sk-ant|sub-node|fgw_/) !== null;
        let gatewayTokenAfterCompletion: number | 'n/a' = 'n/a';
        if (mode === 'hub_api') {
          assert.ok(gatewayToken, 'no gateway token issued');
          const r = await fetch(`${f.hubUrl}/gateway/anthropic/v1/messages`, {
            method: 'POST', headers: { authorization: `Bearer ${gatewayToken}`, 'content-type': 'application/json' }, body: '{}',
          });
          gatewayTokenAfterCompletion = r.status;
          assert.equal(r.status, 401, 'gateway token still valid after session ended');
        }
        assert.equal(providerCredInHubDbPlaintext, false);
        assert.equal(listLeaksSecret, false);
        assert.equal(eventsLeak, false);
        return {
          hubStoresProviderCredential: mode === 'hub_api' ? 'yes (AES-GCM)' : 'no',
          nodeHoldsProviderCredential: mode === 'hub_api' ? 'no (session token only)' : 'yes (owner login)',
          plaintextCredentialInHubDb: providerCredInHubDbPlaintext,
          credentialInEventsOrApi: listLeaksSecret || eventsLeak,
          gatewayTokenStatusAfterEnd: gatewayTokenAfterCompletion,
        };
      }),
  },
];
