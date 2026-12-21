// Extension (mode B, fake CLI — no real API credits). Run with `npm run test:ext`.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fixture, runDriver } from '../helpers/claude-driver.ts';

describe('ClaudeCodeDriver mode B (extension, fake CLI)', () => {
  it('mode B accepts an API key source (the hub gateway token is expected there)', async () => {
    const { outcome } = await runDriver(fixture('complete'), 'hub_api', ['--api-key-source=ANTHROPIC_AUTH_TOKEN']);
    assert.equal(outcome.kind, 'completed');
  });

  it('mode B runs the CLI with an empty per-session config dir and only the gateway token', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleet-env-'));
    const envB = path.join(dir, 'b.json');
    const b = await runDriver(fixture('complete'), 'hub_api', [`--record-env=${envB}`],
      { access: { baseUrl: 'http://hub/gateway/anthropic', headers: {}, env: { ANTHROPIC_BASE_URL: 'http://hub/gateway/anthropic', ANTHROPIC_AUTH_TOKEN: 'fgw_x' }, viaHub: true } });
    assert.equal(b.outcome.kind, 'completed');
    const rb = JSON.parse(readFileSync(envB, 'utf8'));
    assert.match(rb.CLAUDE_CONFIG_DIR, /\.fleet-claude-config$/);
    assert.equal(rb.hasAuthToken, true);
    assert.equal(rb.hasApiKey, false);
  });
});
