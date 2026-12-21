import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Fleet } from '../src/sim/fleet.ts';
import { sleep } from '../src/shared/http.ts';
import { EXECUTION_MODES, type ExecutionMode } from '../src/shared/types.ts';

const STEPS = 10;
const okCalls = (f: Fleet) => f.provider.callsFor(f.providerAccount, 200).length;
const progressStep = async (f: Fleet, id: string, min: number) =>
  f.waitFor(async () => ((await f.session(id)).latestProgress?.step ?? 0) >= min, `progress ≥ ${min}`);

/** Node events must be exactly once and in order: seq 1..n, no gaps, no duplicates. */
async function assertExactlyOnce(f: Fleet, id: string) {
  const seqs = (await f.events(id)).filter((e) => e.seq !== null).map((e) => e.seq as number);
  assert.equal(new Set(seqs).size, seqs.length, 'duplicate node events');
  const sorted = [...seqs].sort((a, b) => a - b);
  assert.ok(sorted.every((s, i) => s === i + 1), `gap in node events: ${sorted.join(',')}`);
  return seqs.length;
}

/** No token or credential may ever be written to the state directory (AC 6). */
function assertNoSecretsOnDisk(f: Fleet, name: string, secrets: string[]) {
  const dir = f.stateDir(name);
  const files = readdirSync(dir).map((x) => path.join(dir, x));
  assert.ok(files.length > 0);
  for (const file of files) {
    const bytes = readFileSync(file);
    for (const secret of secrets.filter((x) => x && x.length >= 8)) {
      assert.ok(!bytes.includes(Buffer.from(secret)), `${path.basename(file)} contains a secret`);
    }
  }
  assert.equal(statSync(dir).mode & 0o777, 0o700, 'state dir must be 0700');
  assert.equal(statSync(path.join(dir, 'agent.db')).mode & 0o777, 0o600, 'state db must be 0600');
}

function secretsOf(f: Fleet, name: string): string[] {
  const opts = f.agentOptions.get(name)!;
  const agent = f.agent(name) as any;
  const gatewayTokens = [...agent.sessions.values()].map((s: any) => s.assignment.gatewayToken).filter(Boolean);
  const mcpTokens = [...agent.sessions.values()].map((s: any) => s.localToken);
  return [opts.token, ...Object.values(opts.localAccounts ?? {}).map((a) => a.token ?? ''), f.apiKey, ...gatewayTokens, ...mcpTokens];
}

for (const mode of EXECUTION_MODES) {
  describe(`durable agent state (V3) — ${mode}`, () => {
    it('crash mid-run (kill -9 equivalent) → restart → resumes from the checkpoint and completes', async () => {
      const f = await Fleet.create({ mode, nodes: [{ name: 'node-1', durable: true }] });
      try {
        const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: STEPS, stepDelayMs: 60 }) });
        await progressStep(f, s.id, 3);
        const secrets = secretsOf(f, 'node-1');
        await f.restartAgent('node-1', { crash: true, downMs: 150 });
        const done = await f.waitState(s.id, 'completed', 10_000);
        assert.equal(done.state, 'completed');
        const calls = okCalls(f);
        assert.ok(calls >= STEPS && calls <= STEPS + 1, `model calls ${calls}: at most the in-flight step may be redone`);
        await assertExactlyOnce(f, s.id);
        const recovered = (await f.events(s.id)).some((e) => e.type === 'state' && e.data.reason === 'recovery');
        assert.ok(recovered, 'expected a paused(recovery) event after restart');
        assertNoSecretsOnDisk(f, 'node-1', [...secrets, ...secretsOf(f, 'node-1')]);
      } finally {
        await f.teardown();
      }
    });

    it('events are persisted before sending: unsent events survive a crash during a Hub partition', async () => {
      const f = await Fleet.create({ mode, nodes: [{ name: 'node-1', durable: true }] });
      try {
        const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: STEPS, stepDelayMs: 60 }) });
        await progressStep(f, s.id, 2);
        f.agent('node-1').setPartitioned(true);
        await sleep(500);
        const db = new DatabaseSync(path.join(f.stateDir('node-1'), 'agent.db'), { readOnly: true });
        const unsent = (db.prepare('SELECT seq, type, data FROM outbox WHERE session_id = ? ORDER BY seq').all(s.id) as { seq: number; type: string; data: string }[]);
        db.close();
        assert.ok(unsent.length > 0, 'events produced while partitioned must already be on disk');
        await f.restartAgent('node-1', { crash: true });
        await f.waitState(s.id, 'completed', 10_000);
        const delivered = new Set((await f.events(s.id)).filter((e) => e.seq !== null).map((e) => e.seq));
        assert.ok(unsent.every((u) => delivered.has(u.seq)), 'every event persisted before the crash reached the Hub');
        await assertExactlyOnce(f, s.id);
      } finally {
        await f.teardown();
      }
    });

    it('replayed events the Hub already accepted are ignored (effectively-once)', async () => {
      const f = await Fleet.create({ mode, nodes: [{ name: 'node-1', durable: true }] });
      try {
        const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 3 }) });
        await f.waitState(s.id, 'completed');
        await sleep(200);
        const before = await f.events(s.id);
        const accepted = before.filter((e) => e.seq !== null);
        await f.agent('node-1').stop();
        // Simulate a lost acknowledgement: put already-accepted events back into the outbox.
        const db = new DatabaseSync(path.join(f.stateDir('node-1'), 'agent.db'));
        const ins = db.prepare('INSERT OR IGNORE INTO outbox (session_id, seq, type, data, ts) VALUES (?,?,?,?,?)');
        for (const e of accepted) ins.run(s.id, e.seq, e.type, JSON.stringify(e.data), e.ts);
        db.close();
        await f.restartAgent('node-1');
        await f.waitFor(() => {
          const d = new DatabaseSync(path.join(f.stateDir('node-1'), 'agent.db'), { readOnly: true });
          const n = (d.prepare('SELECT COUNT(*) AS c FROM outbox').get() as { c: number }).c;
          d.close();
          return n === 0;
        }, 'outbox drained');
        const after = await f.events(s.id);
        assert.equal(after.length, before.length, 'the Hub must not store replayed events twice');
        assert.equal((await f.session(s.id)).state, 'completed');
        assert.equal(okCalls(f), 3, 'no duplicate side effects');
      } finally {
        await f.teardown();
      }
    });

    it('a user pause survives a crash and is not auto-resumed; resume continues without redoing steps', async () => {
      const f = await Fleet.create({ mode, nodes: [{ name: 'node-1', durable: true }] });
      try {
        const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 6, stepDelayMs: 60 }) });
        await progressStep(f, s.id, 2);
        await f.owner.call('session_pause', { sessionId: s.id });
        await f.waitState(s.id, 'paused');
        const callsAtPause = okCalls(f);
        await f.restartAgent('node-1', { crash: true });
        await sleep(1200);
        const after = await f.session(s.id);
        assert.equal(after.state, 'paused');
        assert.equal(after.pauseReason, 'user');
        assert.equal(f.agent('node-1').sessionState(s.id), 'paused', 'the restarted agent still holds the session');
        assert.equal(okCalls(f), callsAtPause, 'no model calls while user-paused');
        await f.owner.call('session_resume', { sessionId: s.id });
        await f.waitState(s.id, 'completed');
        assert.equal(okCalls(f), 6, 'resume continued from the checkpoint');
        await assertExactlyOnce(f, s.id);
      } finally {
        await f.teardown();
      }
    });

    it('graceful stop really stops: no work runs after stop() even though the Hub asks to resume', { skip: mode === 'hub_api' ? 'uses the script-runner with the local (mode A) account' : false }, async () => {
      // Real python3 steps of 0.5 s: stop() lands mid-step and has to wait for the step to end —
      // exactly the window in which the Hub sees the recovery pause and sends a resume.
      const f = await Fleet.create({ mode, nodes: [{ name: 'node-1', durable: true }] });
      try {
        const local = await f.addLocalRunnerAccount();
        const script = Array.from({ length: 8 }, (_, i) => `run python3 -c "import time; time.sleep(0.5); print('step ${i + 1}')"`).join('\n') + '\n';
        const s = await f.owner.call('session_create', { accountId: local, spec: { agent: 'script-runner', workspace: 'graceful', prompt: script } });
        const printed = async () => (await f.events(s.id)).filter((e) => /^step \d$/.test(e.data?.text ?? '')).map((e) => e.data.text as string);
        await f.waitFor(async () => (await printed()).length >= 2, 'two steps done');
        await sleep(150); // inside step 3
        await f.agent('node-1').stop();
        const atStop = (await printed()).length;
        await sleep(1200); // the Hub has seen the recovery pause and asked to resume by now
        assert.equal((await printed()).length, atStop, 'a stopped agent must not keep working');
        assert.ok(['paused', 'resuming'].includes((await f.session(s.id)).state), (await f.session(s.id)).state);
        await f.startAgent('node-1');
        await f.waitState(s.id, 'completed', 15_000);
        const all = await printed();
        assert.equal(new Set(all).size, 8, 'every step ran exactly once overall');
        await assertExactlyOnce(f, s.id);
      } finally {
        await f.teardown();
      }
    });

    it('graceful stop pauses running work (recovery) and resumes it after the restart', async () => {
      const f = await Fleet.create({ mode, nodes: [{ name: 'node-1', durable: true }] });
      try {
        const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: 8, stepDelayMs: 60 }) });
        await progressStep(f, s.id, 2);
        await f.restartAgent('node-1', { crash: false, downMs: 100 });
        await f.waitState(s.id, 'completed', 10_000);
        assert.equal(okCalls(f), 8, 'a graceful stop pauses at a boundary: nothing is redone');
        assert.ok((await f.events(s.id)).some((e) => e.type === 'state' && e.data.state === 'paused' && e.data.reason === 'recovery'));
        await assertExactlyOnce(f, s.id);
      } finally {
        await f.teardown();
      }
    });
  });
}

describe('durable agent state (V3) — real process kill', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = path.join(here, 'fixtures', 'agent-process.ts');
  const startProcess = (cfg: string): Promise<ChildProcess> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, cfg], { stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout!.once('data', () => resolve(child));
    child.once('error', reject);
  });

  it('SIGKILL the agent process mid-run → a new process resumes and completes', async (t) => {
    const mode: ExecutionMode = 'node_subscription';
    const f = await Fleet.create({ mode, nodes: [{ name: 'node-1', durable: true }], deferStart: ['node-1'] });
    let child: ChildProcess | null = null;
    t.after(() => child?.kill('SIGKILL'));
    try {
      const { drivers: _d, ...serializable } = f.agentOptions.get('node-1')!;
      const cfg = path.join(f.dir, 'agent.json');
      writeFileSync(cfg, JSON.stringify(serializable), { mode: 0o600 });
      child = await startProcess(cfg);
      const s = await f.owner.call('session_create', { accountId: f.accountId, spec: f.spec({ steps: STEPS, stepDelayMs: 60 }) });
      await progressStep(f, s.id, 3);
      child.kill('SIGKILL');
      await new Promise((r) => child!.once('exit', r));
      child = await startProcess(cfg);
      await f.waitState(s.id, 'completed', 12_000);
      const calls = okCalls(f);
      assert.ok(calls >= STEPS && calls <= STEPS + 1, `model calls ${calls}`);
      await assertExactlyOnce(f, s.id);
      assert.ok(existsSync(path.join(f.stateDir('node-1'), 'agent.db')));
    } finally {
      child?.kill('SIGKILL');
      await f.teardown();
    }
  });
});
