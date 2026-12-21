import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ClaudeCodeDriver, parseStreamJsonLine, type StreamJsonEvent } from '../src/agent/drivers/claude-code.ts';
import { fixture, runDriver } from './helpers/claude-driver.ts';

const parseAll = (name: string) =>
  readFileSync(fixture(name), 'utf8').split('\n').filter(Boolean).map(parseStreamJsonLine).filter((e): e is StreamJsonEvent => e !== null);

describe('stream-json parsing (fixtures sanitized from real Claude Code 2.1.353 output)', () => {
  it('reads init, proactive quota windows, text and a successful result with cache tokens', () => {
    const evs = parseAll('complete');
    const init = evs.find((e) => e.kind === 'init');
    assert.ok(init && init.kind === 'init');
    assert.equal(init.apiKeySource, 'none');
    const rl = evs.find((e) => e.kind === 'rate_limit');
    assert.ok(rl && rl.kind === 'rate_limit');
    assert.equal(rl.quota.status, 'allowed');
    assert.deepEqual(rl.quota.windows.map((w) => [w.name, w.utilization, w.resetsAt, w.status]), [
      ['five_hour', 0.22, 1797855600_000, 'allowed'],
      ['seven_day', 0.42, 1798027200_000, 'allowed'],
    ]);
    assert.ok(evs.some((e) => e.kind === 'text'));
    const result = evs.at(-1);
    assert.ok(result && result.kind === 'result');
    assert.equal(result.isError, false);
    assert.equal(result.interrupted, false);
    assert.deepEqual(result.usage, { inputTokens: 6, outputTokens: 411, cacheCreationTokens: 15904, cacheReadTokens: 66888 });
  });

  it('classifies an interrupted run as interrupted, not as a model failure', () => {
    const result = parseAll('interrupted').filter((e) => e.kind === 'result').at(-1);
    assert.ok(result && result.kind === 'result');
    assert.equal(result.isError, true);
    assert.equal(result.interrupted, true);
    assert.equal(result.terminalReason, 'aborted_streaming');
  });

  it('keeps the same native session id across pause and --resume', () => {
    const evs = parseAll('pause-resume');
    const inits = evs.filter((e) => e.kind === 'init').map((e) => (e.kind === 'init' ? e.sessionId : ''));
    assert.equal(inits.length, 2);
    assert.equal(inits[0], inits[1]);
    const results = evs.filter((e) => e.kind === 'result').map((e) => (e.kind === 'result' ? (e.interrupted ? 'interrupted' : e.isError ? 'error' : 'ok') : ''));
    assert.deepEqual(results, ['interrupted', 'ok']);
  });
});

describe('ClaudeCodeDriver end-to-end (fake CLI, no quota)', () => {
  it('completes, reports progress, cache-aware usage and proactive quota status', async () => {
    const { outcome, seen } = await runDriver(fixture('complete'), 'node_subscription');
    assert.equal(outcome.kind, 'completed');
    assert.ok(seen.progress.length >= 1);
    assert.deepEqual(seen.usage.at(-1), { inputTokens: 6, outputTokens: 411, cacheCreationTokens: 15904, cacheReadTokens: 66888 });
    assert.equal(seen.quota.length, 1);
    assert.equal(seen.quota[0]!.windows[0]!.name, 'five_hour');
  });

  it('mode A refuses a session when the CLI reports an API key source (no accidental billing)', async () => {
    const { outcome } = await runDriver(fixture('complete'), 'node_subscription', ['--api-key-source=ANTHROPIC_API_KEY', '--delay-ms=30']);
    assert.equal(outcome.kind, 'failed');
    assert.match(outcome.kind === 'failed' ? outcome.error : '', /^api_key_in_use: .*ANTHROPIC_API_KEY/);
  });

  it('an interactive follow-up resumes the same conversation with the instruction as the prompt', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleet-args-'));
    const argsFile = path.join(dir, 'args.json');
    const { outcome } = await runDriver(fixture('complete'), 'node_subscription', [`--record-args=${argsFile}`],
      { input: 'Now say goodbye', checkpoint: { nativeSessionId: 'session-0001' } });
    assert.equal(outcome.kind, 'completed');
    const argv = JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
    assert.equal(argv[argv.indexOf('-p') + 1], 'Now say goodbye');
    assert.equal(argv[argv.indexOf('--resume') + 1], 'session-0001');
    // An ordinary AI session (not an orchestrator) keeps its normal tools: no orchestrator lockdown.
    assert.ok(!argv.includes('--tools') && !argv.includes('--permission-mode') && !argv.includes('--setting-sources') && !argv.includes('--settings'));
  });

  it('a CLI that cannot be started fails the session instead of crashing the agent; missing workspace is created', async () => {
    const workspace = path.join(mkdtempSync(path.join(tmpdir(), 'fleet-ws-')), 'not', 'yet', 'there');
    const driver = new ClaudeCodeDriver({ bin: '/nonexistent/claude' });
    const out = await driver.run({
      sessionId: 's1', mode: 'node_subscription', spec: { agent: 'claude-code', workspace, prompt: 'x' }, checkpoint: undefined,
      access: { baseUrl: '', headers: {}, env: {}, viaHub: false }, fetch, progress: () => {}, usage: () => {},
      stopRequested: () => null, pauseReason: () => 'user',
    });
    assert.equal(out.kind, 'failed');
    assert.match(out.kind === 'failed' ? out.error : '', /cannot start \/nonexistent\/claude/);
    assert.ok(existsSync(workspace), 'workspace created before spawning');
  });

  it('mode A gives the CLI neither a config dir override, a base URL nor any API credential', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleet-env-'));
    const envA = path.join(dir, 'a.json');
    process.env.ANTHROPIC_API_KEY = 'sk-must-not-reach-the-cli';
    try {
      await runDriver(fixture('complete'), 'node_subscription', [`--record-env=${envA}`]);
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
    const ra = JSON.parse(readFileSync(envA, 'utf8'));
    assert.deepEqual(ra, { CLAUDE_CONFIG_DIR: null, ANTHROPIC_BASE_URL: null, hasAuthToken: false, hasApiKey: false });
  });

  it('a rejected rate_limit_event pauses the session for quota with the window reset time', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'fleet-fix-'));
    const file = path.join(dir, 'rejected.jsonl');
    const resetsAt = Math.floor(Date.now() / 1000) + 3600;
    writeFileSync(file, [
      { type: 'system', subtype: 'init', session_id: 'session-0001', apiKeySource: 'none' },
      { type: 'rate_limit_event', session_id: 'session-0001', rate_limit_info: { status: 'rejected', unifiedWindows: { five_hour: { utilization: 1, resetsAt, status: 'rejected' } } } },
      { type: 'result', subtype: 'success', is_error: true, result: 'Claude usage limit reached', session_id: 'session-0001' },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n');
    const { outcome } = await runDriver(file, 'node_subscription');
    assert.equal(outcome.kind, 'paused');
    if (outcome.kind !== 'paused') return;
    assert.equal(outcome.reason, 'quota');
    assert.equal(outcome.signal?.source, 'cli_status');
    assert.equal(outcome.signal?.resetAt, resetsAt * 1000);
    assert.deepEqual(outcome.checkpoint, { nativeSessionId: 'session-0001' });
  });
});
