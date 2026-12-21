import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { applySignal, isAvailable, parseDurationMs, parseRateLimit, type QuotaState } from '../src/shared/quota.ts';
import { checkAssignment, isInsideRoots, type LocalPolicy } from '../src/agent/policy.ts';
import { handleMcpRequest, ToolError, type McpTool } from '../src/shared/mcp.ts';
import { looksRateLimited, parseStreamJsonLine, scrubbedEnv } from '../src/agent/drivers/claude-code.ts';
import { decryptSecret, encryptSecret } from '../src/hub/secrets.ts';
import { extractUsage } from '../src/hub/hub.ts';
import type { QuotaPolicy, SessionAssignment } from '../src/shared/types.ts';

const policy: QuotaPolicy = { windows: [], fallbackCooldownMs: 60_000, maxConcurrentSessions: 2 };
const avail: QuotaState = { status: 'available', resetAt: null, source: null };
const NOW = 1_000_000;

describe('quota state', () => {
  it('uses provider reset signals and only falls back to the configured cool-down', () => {
    assert.deepEqual(applySignal(avail, { kind: 'exhausted', resetAt: NOW + 5000, source: 'reset_header' }, policy, NOW),
      { status: 'exhausted', resetAt: NOW + 5000, source: 'reset_header' });
    assert.equal(applySignal(avail, { kind: 'exhausted', retryAfterMs: 2000, source: 'retry_after' }, policy, NOW).resetAt, NOW + 2000);
    const guessed = applySignal(avail, { kind: 'exhausted', source: 'body_text' }, policy, NOW);
    assert.deepEqual(guessed, { status: 'exhausted', resetAt: NOW + 60_000, source: 'policy_fallback' });
    // A different configured window, a different fallback: nothing is hardcoded.
    assert.equal(applySignal(avail, { kind: 'exhausted', source: 'body_text' }, { ...policy, fallbackCooldownMs: 5 * 3_600_000 }, NOW).resetAt, NOW + 5 * 3_600_000);
  });

  it('merges reports from several nodes without letting a guess override a stated reset', () => {
    const stated = applySignal(avail, { kind: 'exhausted', resetAt: NOW + 5000, source: 'reset_header' }, policy, NOW);
    assert.equal(applySignal(stated, { kind: 'exhausted', source: 'policy_fallback' }, policy, NOW).resetAt, NOW + 5000);
    const guessed = applySignal(avail, { kind: 'exhausted', source: 'policy_fallback' }, policy, NOW);
    assert.equal(applySignal(guessed, { kind: 'exhausted', resetAt: NOW + 3000, source: 'reset_header' }, policy, NOW).resetAt, NOW + 3000);
    const later = applySignal(stated, { kind: 'exhausted', resetAt: NOW + 9000, source: 'retry_after' }, policy, NOW);
    assert.equal(later.resetAt, NOW + 9000);
    const budget = applySignal(stated, { kind: 'exhausted', resetAt: null, source: 'hub_budget' }, policy, NOW);
    assert.equal(budget.resetAt, null);
    assert.equal(isAvailable(budget, NOW + 10 ** 9), false);
    assert.equal(isAvailable(stated, NOW + 5000), true);
  });

  it('parses common rate-limit signal formats', () => {
    const h = (o: Record<string, string>) => new Headers(o);
    assert.equal(parseRateLimit(200, h({}), '', NOW), null);
    assert.deepEqual(parseRateLimit(429, h({ 'retry-after': '30' }), '', NOW)?.retryAfterMs, 30_000);
    const iso = new Date(NOW + 60_000).toISOString();
    assert.equal(parseRateLimit(429, h({ 'anthropic-ratelimit-requests-reset': iso }), '', NOW)?.resetAt, NOW + 60_000);
    assert.equal(parseRateLimit(429, h({ 'x-ratelimit-reset-requests': '6m0s' }), '', NOW)?.retryAfterMs, 360_000);
    assert.equal(parseRateLimit(429, h({}), `Usage limit reached. Your limit resets at ${iso}`, NOW)?.source, 'body_text');
    assert.equal(parseRateLimit(429, h({}), 'Too many requests', NOW)?.source, 'policy_fallback');
    assert.equal(parseDurationMs('1h2m3.5s'), 3_723_500);
  });
});

describe('local policy', () => {
  const p: LocalPolicy = { allowedModes: ['node_subscription'], agents: ['claude-code'], workspaceRoots: ['/work'], maxConcurrency: 1 };
  const a = (over: Partial<SessionAssignment['spec']> = {}, mode: SessionAssignment['mode'] = 'node_subscription'): SessionAssignment => ({
    sessionId: 's', mode, provider: 'anthropic', accountId: 'a', spec: { agent: 'claude-code', workspace: '/work/repo', prompt: 'x', ...over },
  });
  it('enforces mode, agent, workspace, concurrency and pause', () => {
    assert.equal(checkAssignment(p, a(), 0), null);
    assert.equal(checkAssignment(p, a({}, 'hub_api'), 0), 'policy:mode');
    assert.equal(checkAssignment(p, a({ agent: 'shell' }), 0), 'policy:agent');
    assert.equal(checkAssignment(p, a({ workspace: '/work/../etc' }), 0), 'policy:workspace');
    assert.equal(checkAssignment(p, a({ workspace: '/workshop' }), 0), 'policy:workspace');
    assert.equal(checkAssignment(p, a(), 1), 'policy:concurrency');
    assert.equal(checkAssignment({ ...p, paused: true }, a(), 0), 'policy:paused');
    assert.equal(isInsideRoots('relative/path', ['/']), false);
  });
});

describe('mcp server', () => {
  const tools: McpTool<{ user: string }>[] = [
    { name: 'echo', description: 'echo', inputSchema: { type: 'object' }, handler: (args, ctx) => ({ said: args.text, by: ctx.user }) },
    { name: 'deny', description: 'deny', inputSchema: { type: 'object' }, handler: () => { throw new ToolError('forbidden', 'no'); } },
  ];
  const call = (msg: unknown) => handleMcpRequest(msg, tools, { user: 'u1' }, 'test');
  it('implements initialize, tools/list, tools/call and notifications', async () => {
    const init: any = await call({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(init.result.serverInfo.name, 'test');
    assert.equal(await call({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    const list: any = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual(list.result.tools.map((t: any) => t.name), ['echo', 'deny']);
    const ok: any = await call({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } });
    assert.deepEqual(ok.result.structuredContent.result, { said: 'hi', by: 'u1' });
    const denied: any = await call({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'deny' } });
    assert.equal(denied.result.isError, true);
    const unknown: any = await call({ jsonrpc: '2.0', id: 5, method: 'nope' });
    assert.equal(unknown.error.code, -32601);
  });
});

describe('claude code driver helpers', () => {
  it('parses stream-json lines', () => {
    assert.deepEqual(parseStreamJsonLine('{"type":"system","subtype":"init","session_id":"abc","apiKeySource":"none","model":"m"}'), { kind: 'init', sessionId: 'abc', apiKeySource: 'none', model: 'm' });
    assert.deepEqual(parseStreamJsonLine('{"type":"assistant","message":{"content":[{"type":"text","text":"Working on it"}]}}'), { kind: 'text', text: 'Working on it' });
    const r = parseStreamJsonLine('{"type":"result","subtype":"success","is_error":false,"result":"Done","session_id":"abc","total_cost_usd":0.12,"terminal_reason":"completed","usage":{"input_tokens":10,"output_tokens":5,"cache_creation_input_tokens":7,"cache_read_input_tokens":900}}');
    assert.deepEqual(r, { kind: 'result', isError: false, interrupted: false, terminalReason: 'completed', text: 'Done', sessionId: 'abc', costUsd: 0.12, usage: { inputTokens: 10, outputTokens: 5, cacheCreationTokens: 7, cacheReadTokens: 900 } });
    assert.equal(parseStreamJsonLine('not json'), null);
    assert.ok(looksRateLimited('Claude usage limit reached|1767000000'));
    assert.ok(!looksRateLimited('All tests pass'));
  });
  it('scrubs the environment down to an allowlist plus mode vars', () => {
    process.env.ANTHROPIC_API_KEY = 'should-not-leak';
    const env = scrubbedEnv({ ANTHROPIC_BASE_URL: 'http://hub/gateway/anthropic' });
    delete process.env.ANTHROPIC_API_KEY;
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.ANTHROPIC_BASE_URL, 'http://hub/gateway/anthropic');
  });
});

describe('hub internals', () => {
  it('encrypts credentials bound to their account id', () => {
    const key = randomBytes(32);
    const blob = encryptSecret(key, 'sk-ant-secret', 'acct-1');
    assert.ok(!blob.includes('sk-ant'));
    assert.equal(decryptSecret(key, blob, 'acct-1'), 'sk-ant-secret');
    assert.throws(() => decryptSecret(key, blob, 'acct-2'));
  });
  it('extracts usage from JSON and SSE responses', () => {
    assert.deepEqual(extractUsage('application/json', '{"usage":{"input_tokens":7,"output_tokens":3}}'), { input: 7, output: 3 });
    const sse = [
      'event: message_start', 'data: {"type":"message_start","message":{"usage":{"input_tokens":11,"output_tokens":1}}}',
      'event: message_delta', 'data: {"type":"message_delta","usage":{"output_tokens":42}}', '',
    ].join('\n');
    assert.deepEqual(extractUsage('text/event-stream', sse), { input: 11, output: 42 });
  });
});
