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

process.on('SIGINT', () => process.exit(130));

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
