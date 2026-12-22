import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Fleet } from '../src/sim/fleet.ts';
import { NodeAgent } from '../src/agent/agent.ts';
import { applyLauncher, checkAiLauncher } from '../src/agent/policy.ts';
import type { ClaudeCodeDriver } from '../src/agent/drivers/claude-code.ts';

// O8b2-1 (D19): AI CLIs can run through a fixed launcher (e.g. sudo -u fleet-ai); env stays scrubbed.
const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fixtures', 'fake-orchestrator.mjs');

describe('O8B2-1 AI launcher', () => {
  it('validates the launcher and composes argv without a shell', () => {
    assert.equal(checkAiLauncher(undefined), null);
    const l = checkAiLauncher({ command: ['/usr/bin/sudo', '-n', '-u', 'fleet-ai', '/usr/local/libexec/fleet-ai-launch'] });
    assert.deepEqual(applyLauncher({ bin: 'claude', binArgs: ['--x'] }, l), { bin: '/usr/bin/sudo', binArgs: ['-n', '-u', 'fleet-ai', '/usr/local/libexec/fleet-ai-launch', 'claude', '--x'] });
    assert.deepEqual(applyLauncher({ bin: 'claude' }, null), { bin: 'claude', binArgs: [] }, 'default unchanged');
    for (const bad of [{ command: [] }, { command: ['sudo'] }, { command: ['/bin/x', 'a\nb'] }, { command: 'sudo -u x' as unknown as string[] }]) {
      assert.throws(() => checkAiLauncher(bad), /aiLauncher/, JSON.stringify(bad));
    }
  });

  it('a session runs through the launcher with the scrubbed env; an invalid launcher refuses to start', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'launcher-'));
    const log = path.join(dir, 'launcher.log');
    const launcher = path.join(dir, 'launch.sh');
    writeFileSync(launcher, `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\nenv | cut -d= -f1 | sort > "${log}.env"\nexec "$@"\n`, { mode: 0o755 });
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'ai', claudeCode: [FAKE, 'hold'] }] });
    try {
      const d = f.agent('ai').opts.drivers['claude-code'] as ClaudeCodeDriver;
      const record = path.join(dir, 'record.json');
      Object.assign(d, applyLauncher({ bin: process.execPath, binArgs: [FAKE, 'pipeline', `--record=${record}`] }, checkAiLauncher({ command: [launcher] })));
      process.env.FLEET_TEST_SECRET_FOR_LAUNCHER = 'must-not-pass';
      const { orchestrator } = await f.owner.call('orchestrate', { goal: 'sum', maxTasks: 5 });
      const done = await f.waitFor(async () => { const t = await f.owner.call<any>('task_get', { taskId: orchestrator.id }); return ['completed', 'failed'].includes(t.status) ? t : null; }, 'orchestrator', 30_000);
      assert.equal(done.status, 'completed', done.error ?? '');
      const argv = readFileSync(log, 'utf8').split('\n');
      assert.deepEqual(argv.slice(0, 3), [process.execPath, FAKE, 'pipeline'], 'the launcher received the CLI and its arguments');
      const envNames = readFileSync(`${log}.env`, 'utf8').split('\n');
      assert.ok(!envNames.includes('FLEET_TEST_SECRET_FOR_LAUNCHER'), 'the agent env is still scrubbed through the launcher');
      assert.throws(() => new NodeAgent({ ...f.agentOptions.get('ai')!, policy: { ...f.agentOptions.get('ai')!.policy, aiLauncher: { command: ['relative/launcher'] } } }), /absolute path/);
    } finally {
      delete process.env.FLEET_TEST_SECRET_FOR_LAUNCHER;
      await f.teardown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
