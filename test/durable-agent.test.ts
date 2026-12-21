import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Fleet } from '../src/sim/fleet.ts';
import type { ExecutionMode } from '../src/shared/types.ts';
import { STEPS, assertExactlyOnce, durableModeSuite, okCalls, progressStep } from './helpers/durable-suite.ts';

// Mode A only; the mode B variant of this suite is an extension test (test/ext/).
durableModeSuite('node_subscription');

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
