// Extension (mode B helpers; no network). Run with `npm run test:ext`.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { decryptSecret, encryptSecret } from '../../src/hub/secrets.ts';
import { extractUsage } from '../../src/hub/hub.ts';

describe('hub_api internals (extension)', () => {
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
