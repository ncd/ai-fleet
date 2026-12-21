// Shared by test/claude-stream.test.ts (mode A) and test/ext/ (mode B extension).
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCodeDriver } from '../../src/agent/drivers/claude-code.ts';
import type { DriverContext } from '../../src/agent/driver.ts';
import type { ExecutionMode, QuotaStatus } from '../../src/shared/types.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const fixture = (name: string) => path.join(here, '..', 'fixtures', 'claude-stream', `${name}.jsonl`);

// ───────── driver end-to-end against a fake CLI that replays fixtures ─────────
const fakeCli = path.join(here, '..', 'fixtures', 'fake-claude.mjs');

export function runDriver(fix: string, mode: ExecutionMode, cliOpts: string[] = [], extra: Partial<DriverContext> = {}) {
  const workspace = mkdtempSync(path.join(tmpdir(), 'fleet-drv-'));
  const seen = { progress: [] as string[], usage: [] as unknown[], quota: [] as QuotaStatus[] };
  const ctx: DriverContext = {
    sessionId: 's1', mode, spec: { agent: 'claude-code', workspace, prompt: 'test' }, checkpoint: undefined,
    access: { baseUrl: '', headers: {}, env: {}, viaHub: mode === 'hub_api' }, fetch,
    progress: (t) => seen.progress.push(t), usage: (u) => seen.usage.push(u), quotaStatus: (q) => seen.quota.push(q),
    stopRequested: () => null, pauseReason: () => 'user', ...extra,
  };
  const driver = new ClaudeCodeDriver({ bin: process.execPath, binArgs: [fakeCli, fix, ...cliOpts] });
  return driver.run(ctx).then((outcome) => ({ outcome, seen }));
}

