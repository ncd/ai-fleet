/**
 * Real-CLI spike (Mode A): Hub + Native Agent + ClaudeCodeDriver against the local Claude Code login.
 * Consumes real subscription quota. Usage:
 *   node scripts/spike-claude.ts <CLAUDE_CONFIG_DIR> [model]
 * Raw stream-json is written to a temp dir (raw-<session>.jsonl) for fixture extraction.
 */
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Hub } from '../src/hub/hub.ts';
import { NodeAgent } from '../src/agent/agent.ts';
import { ClaudeCodeDriver } from '../src/agent/drivers/claude-code.ts';
import { McpClient } from '../src/shared/mcp.ts';
import { sleep } from '../src/shared/http.ts';

const configDir = process.argv[2];
const model = process.argv[3] ?? 'haiku';
if (!configDir) throw new Error('usage: spike-claude.ts <CLAUDE_CONFIG_DIR> [model]');

const dir = mkdtempSync(path.join(tmpdir(), 'ai-fleet-spike-'));
const repo = path.join(dir, 'repo');
mkdirSync(path.join(repo, 'notes'), { recursive: true });
writeFileSync(path.join(repo, 'README.md'), '# Garden planner\nA tiny tool that tells you when to water each plant.\n');
writeFileSync(path.join(repo, 'notes/a.md'), 'Tomatoes: water every 2 days, full sun.\n');
writeFileSync(path.join(repo, 'notes/b.md'), 'Basil: water daily, partial shade.\n');
writeFileSync(path.join(repo, 'notes/c.md'), 'Cactus: water every 3 weeks.\n');
execFileSync('git', ['init', '-q'], { cwd: repo });

const t0 = Date.now();
const log = (msg: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

const hub = new Hub({ dbPath: path.join(dir, 'hub.db'), masterKey: randomBytes(32), tickMs: 200, nodeTimeoutMs: 10_000 });
const hubUrl = await hub.start();
const boot = hub.bootstrapTenant('spike', 'owner@example.invalid');
const mcp = new McpClient(`${hubUrl}/mcp`, boot.token);
const { code } = await mcp.call('fleet_enrollment_code_create');
const { nodeId, token } = await NodeAgent.enroll(hubUrl, code, 'this-mac');

const driver = new ClaudeCodeDriver({
  onRawLine: (sid, line) => appendFileSync(path.join(dir, `raw-${sid.slice(0, 8)}.jsonl`), line + '\n'),
});
const agent = new NodeAgent({
  hubUrl, token, name: 'this-mac',
  drivers: { 'claude-code': driver },
  localAccounts: { 'claude-personal': { provider: 'anthropic', env: { CLAUDE_CONFIG_DIR: configDir } } },
  policy: { allowedModes: ['node_subscription'], agents: ['claude-code'], workspaceRoots: [repo], maxConcurrency: 1 },
  pollWaitMs: 1000, retryMs: 500, flushMs: 100,
});
await agent.start();
const account = await mcp.call('account_register', {
  provider: 'anthropic', mode: 'node_subscription', label: 'Claude Max (personal)',
  policy: { maxConcurrentSessions: 1, fallbackCooldownMs: 30 * 60_000 },
});
await mcp.call('account_bind_node', { accountId: account.id, nodeId, localRef: 'claude-personal' });
log(`hub ${hubUrl}, node MCP ${agent.mcpUrl}, workdir ${dir}`);

async function waitState(id: string, states: string[], timeoutMs = 180_000): Promise<any> {
  const start = Date.now();
  for (;;) {
    const s = await mcp.call('session_get', { sessionId: id });
    if (states.includes(s.state)) return s;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout: ${id} → ${states.join('|')} (now ${s.state})`);
    await sleep(250);
  }
}
async function waitProgress(id: string, timeoutMs = 120_000): Promise<any> {
  const start = Date.now();
  for (;;) {
    const ev = (await mcp.call('session_events', { sessionId: id, limit: 1000 })).events.find((e: any) => e.type === 'progress');
    if (ev) return ev;
    if (Date.now() - start > timeoutMs) throw new Error('timeout waiting for progress');
    await sleep(200);
  }
}
async function timeline(id: string): Promise<void> {
  const { events } = await mcp.call('session_events', { sessionId: id, limit: 1000 });
  for (const e of events) {
    const d = e.data;
    const detail = e.type === 'progress' ? JSON.stringify(String(d.text).slice(0, 90)) + (d.via ? ` via=${d.via}` : '')
      : e.type === 'state' ? `${d.state}${d.reason ? ` (${d.reason})` : ''}${d.error ? ` error=${String(d.error).slice(0, 120)}` : ''}${d.checkpoint ? ` checkpoint=${JSON.stringify(d.checkpoint)}` : ''}`
      : JSON.stringify(d).slice(0, 120);
    console.log(`    +${((e.ts - events[0].ts) / 1000).toFixed(1)}s ${e.source.split(':')[0]} ${e.type}: ${detail}`);
  }
}
const spec = (prompt: string) => ({ agent: 'claude-code', workspace: repo, prompt, model });
const results: Record<string, unknown> = {};

try {
  // S1: complete + live progress via the node MCP server.
  log('S1 complete + MCP progress');
  const s1 = await mcp.call('session_create', { accountId: account.id, spec: spec(
    'First call the session_report_progress tool with text "starting: reading README". ' +
    'Then read README.md and reply with exactly one sentence summarizing it.') });
  const r1 = await waitState(s1.id, ['completed', 'failed', 'paused']);
  log(`S1 → ${r1.state}: ${r1.summary ?? r1.error}`);
  await timeline(s1.id);
  results.s1 = r1.state;

  // S2: pause mid-run, resume via --resume, finish with context intact.
  log('S2 pause / resume');
  const s2 = await mcp.call('session_create', { accountId: account.id, spec: spec(
    'Read notes/a.md, then notes/b.md, then notes/c.md, one file per step. After reading EACH file, call ' +
    'session_report_progress with the file name. Finally reply with three lines, one per plant, with its watering rule.') });
  await waitProgress(s2.id);
  const tPause = Date.now();
  await mcp.call('session_pause', { sessionId: s2.id });
  const p2 = await waitState(s2.id, ['paused', 'completed', 'failed']);
  log(`S2 pause requested → ${p2.state} after ${Date.now() - tPause} ms`);
  if (p2.state === 'paused') {
    await sleep(1500);
    await mcp.call('session_resume', { sessionId: s2.id });
  }
  const r2 = await waitState(s2.id, ['completed', 'failed']);
  log(`S2 → ${r2.state}: ${String(r2.summary ?? r2.error).replace(/\n/g, ' | ')}`);
  await timeline(s2.id);
  results.s2 = r2.state;

  // S3: cancel mid-run.
  log('S3 cancel');
  const s3 = await mcp.call('session_create', { accountId: account.id, spec: spec(
    'Read every file in notes/ one by one, calling session_report_progress after each, then write a long, detailed watering calendar for a whole year.') });
  await waitProgress(s3.id);
  const tCancel = Date.now();
  await mcp.call('session_cancel', { sessionId: s3.id });
  const r3 = await waitState(s3.id, ['cancelled', 'completed', 'failed']);
  log(`S3 → ${r3.state} after ${Date.now() - tCancel} ms`);
  await timeline(s3.id);
  results.s3 = r3.state;

  const acc = (await mcp.call<any[]>('accounts_list'))[0];
  const usage = hub.store.all<any>('SELECT session_id, input_tokens, output_tokens FROM usage');
  log(`account quota: ${JSON.stringify(acc.quota)}; usage rows: ${JSON.stringify(usage.map((u) => [u.session_id.slice(0, 8), u.input_tokens, u.output_tokens]))}`);
} catch (err) {
  log(`SPIKE ERROR: ${(err as Error).message}`);
  process.exitCode = 1;
} finally {
  console.log(JSON.stringify({ results, workdir: dir }));
  await agent.stop();
  await hub.stop();
}
