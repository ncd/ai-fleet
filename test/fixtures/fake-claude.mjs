// Fake `claude` CLI for driver tests: replays a sanitized stream-json fixture (no quota used).
// Usage (via ClaudeCodeDriver binArgs): node fake-claude.mjs <fixture.jsonl> [--api-key-source=X] -- <claude args...>
// Real CLI arguments after the options are ignored. SIGINT ends the replay with exit code 130.
import { readFileSync } from 'node:fs';

const [fixture, ...rest] = process.argv.slice(2);
const opt = (name) => rest.find((a) => a.startsWith(`--${name}=`))?.split('=')[1];
const apiKeySource = opt('api-key-source');
const delayMs = Number(opt('delay-ms') ?? 5);
const recordArgs = opt('record-args');
if (recordArgs) (await import('node:fs')).writeFileSync(recordArgs, JSON.stringify(rest.filter((a) => !a.startsWith('--record-args=') && !a.startsWith('--delay-ms=') && !a.startsWith('--api-key-source='))));

const recordEnv = opt('record-env');
if (recordEnv) (await import('node:fs')).writeFileSync(recordEnv, JSON.stringify({
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null,
  ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? null,
  hasAuthToken: !!process.env.ANTHROPIC_AUTH_TOKEN,
  hasApiKey: !!process.env.ANTHROPIC_API_KEY,
}));

// `auth status --json`: mimics the real output INCLUDING personal fields, to prove the agent drops them.
// --auth-status=<authMethod>:<plan>:<loggedIn>, e.g. claude.ai:max:true or api_key::true
if (rest.includes('auth') && rest.includes('status')) {
  const [method = 'claude.ai', plan = 'max', logged = 'true'] = (opt('auth-status') ?? 'claude.ai:max:true').split(':');
  process.stdout.write(JSON.stringify({ loggedIn: logged === 'true', authMethod: method || null, subscriptionType: plan || null, apiProvider: 'firstParty',
    email: 'owner-personal@example.com', orgName: 'Personal Org', orgId: 'org_123' }) + '\n');
  process.exit(0);
}

process.on('SIGINT', () => process.exit(130));

// --call-api: behave like Claude Code in mode B — one real Messages API call to ANTHROPIC_BASE_URL
// with ANTHROPIC_AUTH_TOKEN, then report the response as a stream-json result.
if (rest.includes('--call-api')) {
  const sid = 'session-0001';
  const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  out({ type: 'system', subtype: 'init', session_id: sid, apiKeySource: process.env.ANTHROPIC_AUTH_TOKEN ? 'ANTHROPIC_AUTH_TOKEN' : 'none' });
  const res = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${process.env.ANTHROPIC_AUTH_TOKEN}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'fake', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
  }).catch((e) => ({ ok: false, status: 0, text: async () => String(e) }));
  const body = res.ok ? await res.json() : { error: await res.text() };
  out({ type: 'result', subtype: res.ok ? 'success' : 'error_during_execution', is_error: !res.ok, session_id: sid,
    result: res.ok ? `api ok: ${body.content?.[0]?.text ?? ''}` : `api failed ${res.status}`, usage: body.usage ?? {} });
  process.exit(res.ok ? 0 : 1);
}

const lines = readFileSync(fixture, 'utf8').split('\n').filter(Boolean);
for (const line of lines) {
  let out = line;
  if (apiKeySource) {
    const ev = JSON.parse(line);
    if (ev.type === 'system' && ev.subtype === 'init') out = JSON.stringify({ ...ev, apiKeySource });
  }
  process.stdout.write(out + '\n');
  await new Promise((r) => setTimeout(r, delayMs));
}
