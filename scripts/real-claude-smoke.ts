/**
 * REAL AI smoke test (uses a little real quota). Mode A: the node's own Claude Code login.
 *   FLEET_REAL_AI=1 node scripts/real-claude-smoke.ts --approved [--profile ~/.claude-personal] [--model haiku]
 * Real Hub + real Native Agent + real ClaudeCodeDriver; 2 tiny interactive turns (≈ cents).
 * Refuses to run without BOTH the flag and the env var.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Hub } from '../src/hub/hub.ts';
import { NodeAgent } from '../src/agent/agent.ts';
import { ClaudeCodeDriver } from '../src/agent/drivers/claude-code.ts';
import { McpClient } from '../src/shared/mcp.ts';
import { sleep } from '../src/shared/http.ts';

const argv = process.argv.slice(2);
const arg = (k: string, d: string) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1]! : d; };
if (!argv.includes('--approved') || process.env.FLEET_REAL_AI !== '1') {
  console.error('Refusing: this uses real AI quota. Run with FLEET_REAL_AI=1 and --approved.');
  process.exit(2);
}
const expand = (p: string) => (p.startsWith('~/') ? path.join(homedir(), p.slice(2)) : p);
const profile = expand(arg('profile', '~/.claude-personal'));
const model = arg('model', 'haiku');
const bin = execFileSync('/bin/zsh', ['-c', 'whence -p claude'], { encoding: 'utf8' }).trim();

const dir = mkdtempSync(path.join(tmpdir(), 'fleet-real-'));
const t0 = Date.now();
const log = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

const hub = new Hub({ dbPath: path.join(dir, 'hub.db'), masterKey: randomBytes(32), tickMs: 200 });
const hubUrl = await hub.start();
const owner = new McpClient(`${hubUrl}/mcp`, hub.bootstrapTenant('smoke', 'owner@example.invalid').token);
const { code } = await owner.call('fleet_enrollment_code_create');
const { nodeId, token } = await NodeAgent.enroll(hubUrl, code, 'mac-1');
const raw: string[] = [];
const agent = new NodeAgent({
  hubUrl, token, name: 'mac-1', stateDir: path.join(dir, 'state'),
  drivers: { 'claude-code': new ClaudeCodeDriver({ bin, onRawLine: (_s, l) => raw.push(l) }) },
  localAccounts: { 'claude-personal': { provider: 'anthropic', env: { CLAUDE_CONFIG_DIR: profile } } },
  policy: { allowedModes: ['node_subscription'], agents: ['claude-code'], workspaceRoots: [path.join(dir, 'work')], maxConcurrency: 1 },
  pollWaitMs: 1000, retryMs: 500, flushMs: 100,
});
await agent.start();
const acc = await owner.call('account_register', { provider: 'anthropic', mode: 'node_subscription', label: 'Claude Max (personal)', policy: { maxConcurrentSessions: 1 } });
await owner.call('account_bind_node', { accountId: acc.id, nodeId, localRef: 'claude-personal' });

const waitState = async (id: string, states: string[], ms = 180_000) => {
  const start = Date.now();
  for (;;) {
    const s = await owner.call('session_get', { sessionId: id });
    if (states.includes(s.state)) return s;
    if (Date.now() - start > ms) throw new Error(`timeout → ${states} (now ${s.state})`);
    await sleep(300);
  }
};

let ok = false;
try {
  const s = await owner.call('session_create', { accountId: acc.id, spec: { agent: 'claude-code', workspace: 'smoke', prompt: 'Reply with exactly one word: pong', model, interactive: true } });
  const t1 = await waitState(s.id, ['awaiting_input', 'failed', 'completed']);
  log(`turn 1 → ${t1.state}: ${JSON.stringify(t1.summary ?? t1.error)}`);
  const { instruction } = await owner.call('session_send', { sessionId: s.id, text: 'Reply with exactly two words: pong 2' });
  const t2 = await waitState(s.id, ['awaiting_input', 'failed', 'completed']);
  log(`turn 2 → ${t2.state}: ${JSON.stringify(t2.summary ?? t2.error)} · instruction ${t2.instructions.find((i: any) => i.id === instruction.id)?.state}`);
  await owner.call('session_close', { sessionId: s.id });
  const inits = raw.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e?.type === 'system' && e.subtype === 'init');
  const quota = (await owner.call<any[]>('accounts_list'))[0].quota;
  const usage = hub.store.all<any>('SELECT input_tokens, output_tokens, cache_creation_tokens, cache_read_tokens FROM usage');
  log(`apiKeySource per turn: ${inits.map((i) => i.apiKeySource).join(', ')} · same native session: ${new Set(inits.map((i) => i.session_id)).size === 1}`);
  log(`quota windows from CLI: ${JSON.stringify(quota.windows.map((w: any) => [w.name, w.utilization, w.status]))}`);
  log(`usage rows: ${JSON.stringify(usage)}`);
  ok = t1.state === 'awaiting_input' && t2.state === 'awaiting_input' && /pong/i.test(t1.summary) && /pong 2/i.test(t2.summary);
} catch (err) {
  log(`ERROR ${(err as Error).message}`);
} finally {
  writeFileSync(path.join(dir, 'raw.jsonl'), raw.join('\n'));
  await agent.stop();
  await hub.stop();
  console.log(JSON.stringify({ ok, rawFile: path.join(dir, 'raw.jsonl') }));
  process.exit(ok ? 0 : 1);
}
