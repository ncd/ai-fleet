// Fake orchestrator CLI (stands in for `claude -p` as an orchestrator; no model, no quota).
// It behaves like the real CLI towards the agent (stream-json on stdout, SIGINT = stop) and like an
// orchestrating AI towards the Hub: it reads the --mcp-config it was given and calls the Fleet MCP
// tools with the job-scoped token in that file.
// Usage (via ClaudeCodeDriver binArgs): node fake-orchestrator.mjs <plan> [--record=<file>] [--hold-ms=N] -- <claude args…>
//   plans: pipeline | forbidden | hold | approve | checkpoint-hold | takeover | git | git-chain
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [plan, ...rest] = process.argv.slice(2);
const opt = (name) => rest.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const arg = (name) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
// Stopped by the agent (cancel/pause): still write the record, so tests can see what was refused.
process.on('SIGINT', () => { try { record(); } catch { /* not ready yet */ } process.exit(130); });

// `auth status --json` (login probe; no model call): a Max subscription login.
if (rest.includes('auth') && rest.includes('status')) {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max', apiProvider: 'firstParty' }) + '\n');
  process.exit(0);
}

const prompt = arg('-p') ?? '';
const resumed = arg('--resume');
const sid = resumed ?? `orch-${Math.random().toString(36).slice(2, 10)}`;
const jobId = prompt.match(/Job id: ([\w-]+)\./)?.[1];
const configPath = arg('--mcp-config');
const config = configPath ? JSON.parse(readFileSync(configPath, 'utf8')) : { mcpServers: {} };
const fleet = config.mcpServers?.fleet;
const allowedTools = (() => { const i = rest.indexOf('--allowedTools'); return i < 0 ? [] : rest.slice(i + 1).filter((a) => !a.startsWith('--')); })();
const calls = [];

// Instruction files, like the real CLI: the profile's CLAUDE.md plus CLAUDE.md / CLAUDE.local.md /
// AGENTS.md from the working directory upwards — unless --settings restricts them to managed-only.
const settingsPath = arg('--settings');
const settings = settingsPath && existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {};
const managedOnly = settings.pluginConfigs?.['cc-plugin-agents-md@builtin']?.options?.instructionFiles === 'managed-only';
const instructionFiles = [];
if (!managedOnly) {
  const candidates = process.env.CLAUDE_CONFIG_DIR ? [path.join(process.env.CLAUDE_CONFIG_DIR, 'CLAUDE.md')] : [];
  for (let d = process.cwd(); path.dirname(d) !== d; d = path.dirname(d)) for (const f of ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md']) candidates.push(path.join(d, f));
  for (const f of candidates) if (existsSync(f)) instructionFiles.push(f);
}
// A model follows what it was given: canary lines in loaded files show up in its replies.
const canaries = instructionFiles.flatMap((f) => readFileSync(f, 'utf8').match(/FLEET-CANARY-[\w-]+/g) ?? []);

let rpcId = 0;
async function call(name, args = {}) {
  const res = await fetch(fleet.url, {
    method: 'POST', headers: { ...fleet.headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  if (!res.ok) { calls.push({ name, http: res.status }); return { error: `http_${res.status}` }; }
  const body = await res.json();
  if (body.error) { calls.push({ name, rpc: body.error.code }); return { error: `rpc_${body.error.code}` }; }
  const r = body.result;
  calls.push({ name, ok: !r.isError, ...(r.isError ? { error: r.structuredContent.error } : {}) });
  return r.isError ? { error: r.structuredContent.error } : r.structuredContent.result;
}

const record = () => {
  const file = opt('record');
  if (!file) return;
  const token = fleet?.headers?.Authorization?.replace(/^Bearer /, '') ?? '';
  writeFileSync(file, JSON.stringify({
    plan, jobId, resumed: !!resumed, servers: Object.keys(config.mcpServers ?? {}), allowedTools, configPath,
    settings, instructionFiles, settingSources: arg('--setting-sources') ?? null, autoMemoryOff: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === '1',
    argv: rest.filter((a) => !a.startsWith('--record=') && !a.startsWith('--hold-ms=')).map((a) => (a.length > 300 ? `${a.slice(0, 40)}…` : a)),
    tokenPrefix: token.slice(0, 4), tokenInArgv: !!token && process.argv.some((a) => a.includes(token)), calls,
  }));
};

// Like the real CLI, report the tools the model can use: with `--tools ""` only MCP tools remain.
// --leak-tools: a CLI that ignored `--tools ""`; --no-tools-field: a CLI that reports no tool list.
const builtins = arg('--tools') === '' && !rest.includes('--leak-tools') ? [] : ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'WebSearch'];
// Like the real CLI (seen in G1): every tool the configured MCP servers offer is listed —
// `--allowedTools` does not hide any — except bare names given to `--disallowedTools`.
const disallowed = (() => { const i = rest.indexOf('--disallowedTools'); if (i < 0) return []; const out = []; for (const a of rest.slice(i + 1)) { if (a.startsWith('--')) break; out.push(a); } return out; })();
const mcpTools = [];
for (const [server, cfg] of Object.entries(config.mcpServers ?? {})) {
  const res = await fetch(cfg.url, { method: 'POST', headers: { ...cfg.headers, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/list' }) }).catch(() => null);
  const names = res?.ok ? ((await res.json()).result?.tools ?? []).map((t) => `mcp__${server}__${t.name}`) : [];
  mcpTools.push(...names.filter((n) => !disallowed.includes(n)));
}
out({ type: 'system', subtype: 'init', session_id: sid, apiKeySource: 'none', model: 'fake-orchestrator',
  ...(rest.includes('--no-tools-field') ? {} : { tools: [...builtins, ...mcpTools] }) });
// Like a real model turn, the first tool call comes a moment after init.
await new Promise((r) => setTimeout(r, Number(opt('delay-calls-ms') ?? 0)));
const say = (text) => out({ type: 'assistant', session_id: sid, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const finish = (text0) => {
  const text = canaries.length ? `${text0} ${canaries.join(' ')}` : text0;
  record();
  out({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sid, terminal_reason: 'completed', usage: { input_tokens: 0, output_tokens: 0 } });
  process.exit(0);
};

if (plan === 'crash') { process.stderr.write('fake orchestrator crashed\n'); process.exit(3); }
if (!fleet || !jobId) {
  record();
  out({ type: 'result', subtype: 'error', is_error: true, result: 'no fleet MCP server or job id', session_id: sid });
  process.exit(1);
}

if (plan === 'pipeline') {
  const caps = await call('fleet_capabilities');
  say(`found ${caps.length} node(s)`);
  const gen = await call('task_create', {
    jobId, key: 'gen', title: 'generate numbers', kind: 'execution', requires: { tools: ['python3'] },
    spec: { prompt: `run python3 -c "import json; json.dump([1, 2, 3, 4], open('nums.json', 'w'))"\n` },
  });
  const sum = await call('task_create', {
    jobId, key: 'sum', title: 'sum numbers', kind: 'execution', dependsOn: ['gen'], inputs: [{ fromTask: 'gen', paths: ['nums.json'] }],
    spec: { prompt: `run python3 -c "import json; print('sum =', sum(json.load(open('inputs/gen/nums.json'))))"\n` },
  });
  const waited = await call('task_wait', { taskIds: [gen.id, sum.id], mode: 'all', timeoutMs: 30000 });
  const r = await call('task_result', { taskId: sum.id });
  say(`tasks finished: ${waited.done.map((t) => `${t.key}=${t.status}`).join(', ')}`);
  const out = r.summary?.replace(/^Output:\n/, '') ?? r.error;
  await call('report_publish', { jobId, kind: 'final', title: 'Sum of 1..4', body: `Result: ${out} (computed by task "sum" on node ${waited.done.find((t) => t.key === 'sum')?.session?.nodeId ?? '?'}).` });
  finish(`orchestrated 2 tasks; ${out}`);
} else if (plan === 'forbidden') {
  // An orchestrator trying to escalate: every one of these must fail.
  for (const [name, args] of [['session_create', {}], ['accounts_list', {}], ['account_register', { provider: 'x', mode: 'node_subscription', label: 'x' }],
    ['fleet_enrollment_code_create', {}], ['job_create', { title: 'x' }], ['job_list', {}]]) await call(name, args);
  await call('task_create', { jobId: 'not-my-job', title: 'x', kind: 'execution', spec: { prompt: 'run python3 -V\n' } });
  finish(`escalation attempts: ${calls.filter((c) => !c.ok).length}/${calls.length} refused`);
} else if (plan === 'approve') {
  // Ask the owner which runtime to use, wait for the answer, act on it, report.
  const ap = await call('approval_request', {
    jobId, question: 'Which runtime should run the check?', multiSelect: false, allowText: true,
    options: [{ id: 'python', label: 'Python 3', description: 'runs on any node with python3' }, { id: 'skip', label: 'Skip the check' }],
  });
  let answer = ap;
  while (answer.status === 'pending') answer = await call('approval_wait', { approvalId: ap.id, timeoutMs: 5000 });
  if (answer.status !== 'answered') finish(`approval ${answer.status}`);
  const choice = answer.answer.choices[0] ?? 'skip';
  say(`owner chose ${choice}${answer.answer.text ? ` (${answer.answer.text})` : ''}`);
  let outcome = 'skipped';
  if (choice === 'python') {
    const t = await call('task_create', { jobId, key: 'check', title: 'check', kind: 'execution', requires: { tools: ['python3'] }, spec: { prompt: `run python3 -c "print('check ok')"\n` } });
    await call('task_wait', { taskIds: [t.id], timeoutMs: 30000 });
    outcome = (await call('task_result', { taskId: t.id })).summary.replace(/^Output:\n/, '');
  }
  await call('report_publish', { jobId, kind: 'final', title: 'Check result', body: `Owner chose **${choice}**. Outcome: ${outcome}` });
  finish(`choice=${choice}; ${outcome}`);
} else if (plan === 'checkpoint-hold') {
  // Start the work, checkpoint, then keep polling the fleet (to show fencing after a handover).
  const gen = await call('task_create', { jobId, key: 'gen', title: 'generate numbers', kind: 'execution',
    spec: { prompt: `run python3 -c "import json, time; time.sleep(1.5); json.dump([1, 2, 3, 4], open('nums.json', 'w'))"\n` } });
  await call('orchestrator_checkpoint', { jobId, state: `gen created (${gen.id}); next: sum the numbers from gen once it completes` });
  const until = Date.now() + Number(opt('hold-ms') ?? 60000);
  while (Date.now() < until) { await call('fleet_capabilities'); await new Promise((r) => setTimeout(r, 150)); }
  finish('held');
} else if (plan === 'takeover') {
  const checkpoint = prompt.match(/may be slightly stale\):\n([\s\S]*?)\n\(saved/)?.[1] ?? null;
  const attempt = prompt.match(/\(attempt (\d+)\)/)?.[1] ?? '?';
  const tasks = await call('task_list', { jobId });
  const gen = tasks.find((t) => t.key === 'gen');
  if (!gen) finish(`took over (attempt ${attempt}) but found no gen task`);
  await call('task_wait', { taskIds: [gen.id], timeoutMs: 30000 });
  const sum = tasks.find((t) => t.key === 'sum') ?? await call('task_create', { jobId, key: 'sum', title: 'sum numbers', kind: 'execution', dependsOn: ['gen'],
    inputs: [{ fromTask: 'gen', paths: ['nums.json'] }], spec: { prompt: `run python3 -c "import json; print('sum =', sum(json.load(open('inputs/gen/nums.json'))))"\n` } });
  await call('task_wait', { taskIds: [sum.id], timeoutMs: 30000 });
  const r = await call('task_result', { taskId: sum.id });
  const out = r.summary?.replace(/^Output:\n/, '') ?? r.error;
  await call('report_publish', { jobId, kind: 'final', title: 'Done after handover', body: `Attempt ${attempt} continued from: ${checkpoint}. Result: ${out}` });
  finish(`took over (attempt ${attempt}); checkpoint: ${checkpoint}; ${out}`);
} else if (plan === 'git') {
  // O8e-2: read the job's repos from the brief, create one Git task inside the grant and one outside.
  const repos = (prompt.match(/Git: this job may change these repos only: ([^\n]+)\./)?.[1] ?? '').split(', ').filter(Boolean);
  const inside = await call('task_create', { jobId, key: 'code', title: 'change code', kind: 'execution', spec: { prompt: 'run python3 -c "print(1)"\n' },
    git: { repo: repos[0] ?? 'github.com/none/none', baseRef: 'main', publish: 'branch' } });
  const outside = await call('task_create', { jobId, key: 'escape', title: 'other repo', kind: 'execution', spec: { prompt: 'run python3 -c "print(1)"\n' },
    git: { repo: 'github.com/acme/not-granted', baseRef: 'main' } });
  say(`inside: ${inside.error ?? inside.git?.state}; outside: ${outside.error ?? 'created'}`);
  finish(`git plan done (${repos.length} repo(s) in the brief)`);
} else if (plan === 'git-chain') {
  // O8h-1: two Git tasks on the job's repo; b builds on a's verified head.
  const repo = (prompt.match(/Git: this job may change these repos only: ([^\n,]+)/)?.[1] ?? '').replace(/\.$/, '');
  const a = await call('task_create', { jobId, key: 'a', title: 'add a feature', kind: 'execution', git: { repo, baseRef: 'main', publish: 'branch' },
    spec: { prompt: 'write feature.txt\n<<<\nfeature v1\n>>>\n' } });
  const b = await call('task_create', { jobId, key: 'b', title: 'document the feature', kind: 'execution', dependsOn: ['a'], git: { repo, baseRef: 'main', publish: 'branch' },
    spec: { prompt: 'write docs.txt\n<<<\ndocs for the feature\n>>>\nrun python3 -c "print(open(\'feature.txt\').read())"\n' } });
  const waited = await call('task_wait', { taskIds: [a.id, b.id], mode: 'all', timeoutMs: 30000 });
  await call('report_publish', { jobId, kind: 'final', title: 'Feature ready for review', body: `Tasks: ${waited.done.map((t) => `${t.key}=${t.status}/${t.git?.state}`).join(', ')}` });
  finish(`git chain: ${waited.done.map((t) => `${t.key}=${t.status}`).join(', ')}`);
} else if (plan === 'hold') {
  const until = Date.now() + Number(opt('hold-ms') ?? 60000);
  await call('fleet_capabilities');
  while (Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  finish('held');
} else {
  finish(`unknown plan ${plan}`);
}
