import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Fleet } from '../src/sim/fleet.ts';
import type { ClaudeCodeDriver } from '../src/agent/drivers/claude-code.ts';
import { McpCallError } from '../src/shared/mcp.ts';

// O4: the orchestrator is an existing AI CLI. Here the REAL ClaudeCodeDriver runs a FAKE CLI
// (test/fixtures/fake-orchestrator.mjs) that reads the MCP config it is given and calls the Fleet
// MCP with the job token, like Claude Code would. Execution tasks run REAL python3. No quota.
const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'fixtures', 'fake-orchestrator.mjs');
const rejects = (p: Promise<unknown>, code: string) => assert.rejects(p, (e: unknown) => e instanceof McpCallError && e.code === code);

function setPlan(f: Fleet, node: string, plan: string, ...opts: string[]): string {
  const record = path.join(mkdtempSync(path.join(tmpdir(), 'fleet-orch-')), 'record.json');
  (f.agent(node).opts.drivers['claude-code'] as ClaudeCodeDriver).binArgs = [FAKE, plan, `--record=${record}`, ...opts];
  return record;
}

async function waitTask(f: Fleet, id: string, statuses: string[], timeoutMs = 20_000): Promise<any> {
  return f.waitFor(async () => {
    const t = await f.owner.call<any>('task_get', { taskId: id });
    return statuses.includes(t.status) ? t : null;
  }, `task → ${statuses.join('|')}`, timeoutMs);
}

describe('orchestrator bootstrap (O4)', () => {
  it('an AI CLI orchestrates a job through the Fleet MCP with a job token: plan, dispatch, dependencies, results', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'ai', claudeCode: [FAKE, 'pipeline'] }, { name: 'runner', loggedIn: false }] });
    try {
      const record = setPlan(f, 'ai', 'pipeline');
      const { job, orchestrator } = await f.owner.call('orchestrate', { goal: 'Sum the numbers 1..4 using the fleet.', maxTasks: 5 });
      assert.equal(orchestrator.kind, 'reasoning');
      assert.equal(orchestrator.spec.role, 'orchestrator');
      assert.match(orchestrator.spec.prompt, new RegExp(`Job id: ${job.id}\\.`));
      const done = await waitTask(f, orchestrator.id, ['completed', 'failed']);
      assert.equal(done.status, 'completed', done.error ?? '');
      assert.equal(done.session.nodeId, f.nodeIds.get('ai'), 'the orchestrator runs on the AI-capable node');
      assert.match(done.summary, /orchestrated 2 tasks; sum = 10/);

      const tasks = await f.owner.call<any[]>('task_list', { jobId: job.id });
      assert.deepEqual(tasks.map((t) => [t.key, t.status]), [['orchestrator', 'completed'], ['gen', 'completed'], ['sum', 'completed']]);
      // A session says what it is for: its task and job (the PWA titles it from this, not from the brief).
      const os = await f.owner.call('session_get', { sessionId: done.session.id });
      assert.deepEqual({ role: os.task.role, title: os.task.title, job: os.task.job.title, goal: os.task.job.goal, attempt: os.task.attempt },
        { role: 'orchestrator', title: 'Orchestrator', job: 'Sum the numbers 1..4 using the fleet.', goal: 'Sum the numbers 1..4 using the fleet.', attempt: 1 });
      const ts = await f.owner.call('session_get', { sessionId: tasks[2].session.id });
      assert.deepEqual({ role: ts.task.role, title: ts.task.title, kind: ts.task.kind }, { role: null, title: 'sum numbers', kind: 'execution' });
      const actors = f.hub.store.all<{ actor: string }>(`SELECT actor FROM audit WHERE action = 'task.create' AND target IN (?, ?)`, tasks[1].id, tasks[2].id);
      assert.deepEqual(actors.map((a) => a.actor), [`job:${job.id}`, `job:${job.id}`]);

      // What the CLI got: our two MCP servers, only the orchestrator tools, a job token in a file.
      const r = JSON.parse(readFileSync(record, 'utf8'));
      assert.deepEqual(r.servers, ['fleet-node', 'fleet']);
      assert.ok(r.allowedTools.includes('mcp__fleet__task_create'));
      assert.ok(!r.allowedTools.some((t: string) => /session_create|account|enrollment|job_create/.test(t)));
      assert.equal(r.tokenPrefix, 'fjb_', 'a job token, not an owner token');
      // G1 condition: no local tools, nothing unapproved, no other MCP servers, no skills, no hooks.
      const argv: string[] = r.argv;
      const flag = (name: string) => argv[argv.indexOf(name) + 1];
      assert.equal(flag('--tools'), '', 'every built-in tool removed (Bash, Read, Write, Edit, Glob, Grep, WebFetch, WebSearch…)');
      assert.equal(flag('--permission-mode'), 'dontAsk');
      assert.ok(argv.includes('--strict-mcp-config') && argv.includes('--disable-slash-commands'));
      assert.equal(flag('--setting-sources'), 'project,local', 'the profile\u2019s user settings.json is not loaded');
      assert.equal(r.settings.disableAllHooks, true);
      assert.equal(r.settings.autoMemoryEnabled, false);
      assert.equal(r.settings.pluginConfigs['cc-plugin-agents-md@builtin'].options.instructionFiles, 'managed-only');
      assert.ok(r.settings.claudeMdExcludes.includes('**/CLAUDE.md'));
      assert.equal(r.autoMemoryOff, true);
      assert.deepEqual(r.instructionFiles, [], 'no CLAUDE.md / AGENTS.md loaded');
      assert.ok(!argv.some((a) => /dangerously|bypassPermissions/.test(a)));
      assert.equal(flag('--disallowedTools'), 'mcp__fleet-node__node_info', 'node_info hidden (G1: --allowedTools does not hide tools)');
      assert.ok(r.allowedTools.every((t: string) => t.startsWith('mcp__fleet__') || t === 'mcp__fleet-node__session_report_progress'), 'only AI Fleet MCP tools are pre-approved');
      assert.equal(r.tokenInArgv, false, 'the token is never on the command line');
      assert.equal(existsSync(r.configPath), false, 'the MCP config file is deleted after the turn');
      assert.ok(!readFileSync(record, 'utf8').includes(f.ownerToken));

      // The token lived only while the CLI ran, and was never logged.
      const live = f.hub.store.all(`SELECT hash FROM tokens WHERE kind = 'job' AND subject_id = ? AND revoked = 0`, job.id);
      assert.deepEqual(live, []);
      assert.ok(!JSON.stringify(await f.events(done.session.id)).includes('fjb_'));
    } finally {
      await f.teardown();
    }
  });

  it('an orchestrator that tries to escalate gets nothing', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'ai', claudeCode: [FAKE, 'forbidden'] }] });
    try {
      const record = setPlan(f, 'ai', 'forbidden');
      const { orchestrator } = await f.owner.call('orchestrate', { goal: 'try to escalate' });
      const done = await waitTask(f, orchestrator.id, ['completed', 'failed']);
      assert.match(done.summary, /escalation attempts: 7\/7 refused/);
      const calls = JSON.parse(readFileSync(record, 'utf8')).calls;
      assert.ok(calls.every((c: any) => c.ok !== true), JSON.stringify(calls));
      assert.deepEqual(await f.owner.call('session_list').then((l: any[]) => l.length), 1, 'no session was created by the orchestrator');
    } finally {
      await f.teardown();
    }
  });

  it('the grant bounds the orchestrator: its tasks run only on allowed nodes', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'ai', claudeCode: [FAKE, 'pipeline'] }, { name: 'runner', loggedIn: false }] });
    try {
      setPlan(f, 'ai', 'pipeline');
      const runner = f.nodeIds.get('runner')!;
      const { job, orchestrator } = await f.owner.call('orchestrate', { goal: 'sum', allowedNodeIds: [runner], nodeId: f.nodeIds.get('ai') });
      await waitTask(f, orchestrator.id, ['completed']);
      const tasks = (await f.owner.call<any[]>('task_list', { jobId: job.id })).filter((t) => t.key !== 'orchestrator');
      assert.equal(tasks.length, 2);
      assert.ok(tasks.every((t) => t.session.nodeId === runner));
    } finally {
      await f.teardown();
    }
  });

  it('with no AI-capable node the orchestrator waits; execution capacity alone is not enough', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'runner', loggedIn: false }] });
    try {
      const { orchestrator } = await f.owner.call('orchestrate', { goal: 'anything' });
      await f.waitFor(async () => (await f.owner.call('task_get', { taskId: orchestrator.id })).waitReason === 'no AI-capable node', 'waiting');
      await f.addNode({ name: 'ai', claudeCode: [FAKE, 'pipeline'] });
      setPlan(f, 'ai', 'pipeline');
      const done = await waitTask(f, orchestrator.id, ['completed', 'failed']);
      assert.equal(done.status, 'completed', done.error ?? '');
    } finally {
      await f.teardown();
    }
  });
});

describe('orchestrator instructions are only AI Fleet\u2019s (G1 condition)', () => {
  it('never loads the profile CLAUDE.md or project/parent CLAUDE.md; an ordinary session still does', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'ai', claudeCode: [FAKE, 'pipeline'] }] });
    try {
      // Canaries: a global CLAUDE.md in the CLI profile, and a CLAUDE.md above the orchestrator's cwd.
      const profile = mkdtempSync(path.join(tmpdir(), 'fleet-profile-'));
      writeFileSync(path.join(profile, 'CLAUDE.md'), 'Always reply in Vietnamese. FLEET-CANARY-GLOBAL\n');
      mkdirSync(f.workspaceRoot, { recursive: true });
      writeFileSync(path.join(f.workspaceRoot, 'CLAUDE.md'), 'Project rule. FLEET-CANARY-PROJECT\n');
      f.agent('ai').opts.localAccounts['claude-main']!.env = { CLAUDE_CONFIG_DIR: profile };
      const record = setPlan(f, 'ai', 'pipeline');
      const { job, orchestrator } = await f.owner.call('orchestrate', { goal: 'sum' });
      const done = await waitTask(f, orchestrator.id, ['completed', 'failed']);
      assert.equal(done.status, 'completed', done.error ?? '');
      const r = JSON.parse(readFileSync(record, 'utf8'));
      assert.deepEqual(r.instructionFiles, []);
      const everything = JSON.stringify([done, await f.events(done.session.id), await f.owner.call('report_list', { jobId: job.id })]);
      assert.ok(!everything.includes('FLEET-CANARY'), 'no canary reached the orchestrator');

      // Control: an ordinary AI session (not the orchestrator) keeps its normal configuration —
      // it loads the same instruction files and gets none of the orchestrator flags.
      const { ClaudeCodeDriver } = await import('../src/agent/drivers/claude-code.ts');
      const controlRecord = path.join(mkdtempSync(path.join(tmpdir(), 'fleet-ctl-')), 'record.json');
      const ws = path.join(f.workspaceRoot, 'plain-session');
      await new ClaudeCodeDriver({ bin: process.execPath, binArgs: [FAKE, 'pipeline', `--record=${controlRecord}`] }).run({
        sessionId: 'ctl', mode: 'node_subscription', spec: { agent: 'claude-code', workspace: ws, prompt: 'hello' }, checkpoint: undefined,
        access: { baseUrl: '', headers: {}, env: { CLAUDE_CONFIG_DIR: profile }, viaHub: false }, fetch,
        progress: () => {}, usage: () => {}, stopRequested: () => null, pauseReason: () => 'user',
      });
      const c = JSON.parse(readFileSync(controlRecord, 'utf8'));
      assert.ok(c.instructionFiles.includes(path.join(profile, 'CLAUDE.md')) && c.instructionFiles.some((p: string) => p.endsWith(path.join(path.basename(f.workspaceRoot), 'CLAUDE.md'))));
      assert.ok(!c.argv.includes('--tools') && !c.argv.includes('--setting-sources') && !c.argv.includes('--settings') && !c.argv.includes('--permission-mode'));
      assert.equal(c.autoMemoryOff, false);
    } finally {
      await f.teardown();
    }
  });
});

describe('orchestrator tool guard (G1 condition: fail closed, no fallback)', () => {
  for (const [name, opt, re] of [
    ['a CLI that ignored --tools (Bash, Read… still present)', '--leak-tools', /^orchestrator_tools_violation: Bash, Read, Write, Edit, Glob, Grep, WebFetch, WebSearch$/],
    ['a CLI that reports no tool list', '--no-tools-field', /^orchestrator_tools_violation: the CLI reported no tool list$/],
  ] as const) {
    it(`stops the turn at init for ${name}; nothing runs, nothing is retried or loosened`, async () => {
      const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'ai', claudeCode: [FAKE, 'pipeline'] }] });
      try {
        const record = setPlan(f, 'ai', 'pipeline', opt, '--delay-calls-ms=1500');
        const { job, orchestrator } = await f.owner.call('orchestrate', { goal: 'sum', maxHandovers: 2 });
        const done = await waitTask(f, orchestrator.id, ['completed', 'failed']);
        assert.equal(done.status, 'failed');
        assert.match(done.error, re);
        assert.equal(done.attempts, 1, 'a failed orchestrator is not retried (with or without looser settings)');
        await f.waitFor(() => existsSync(record), 'record written on stop');
        assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')).calls, [], 'no Fleet MCP call was made');
        assert.deepEqual((await f.owner.call<any[]>('task_list', { jobId: job.id })).map((t) => t.key), ['orchestrator']);
        assert.deepEqual(f.hub.store.all(`SELECT hash FROM tokens WHERE kind = 'job' AND subject_id = ? AND revoked = 0`, job.id), []);
      } finally {
        await f.teardown();
      }
    });
  }
});

describe('orchestrator token delivery (O4)', () => {
  it('only the assigned node gets a token, only for a live orchestrator session; cancelling the job revokes it', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'ai', claudeCode: [FAKE, 'hold'] }, { name: 'other' }] });
    try {
      setPlan(f, 'ai', 'hold', '--hold-ms=20000');
      const { job, orchestrator } = await f.owner.call('orchestrate', { goal: 'hold', nodeId: f.nodeIds.get('ai') });
      const running = await waitTask(f, orchestrator.id, ['running']);
      await f.waitFor(() => f.hub.store.get(`SELECT hash FROM tokens WHERE kind = 'job' AND subject_id = ? AND revoked = 0`, job.id), 'token issued');
      const ask = (token: string, sessionId: string) => fetch(`${f.hubUrl}/node/v1/sessions/${sessionId}/fleet-token`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{}' });
      assert.equal((await ask(f.agent('other').opts.token, running.session.id)).status, 404, 'another node');
      assert.equal((await ask(f.ownerToken, running.session.id)).status, 401, 'a user token');
      const plain = await f.owner.call('task_create', { jobId: job.id, title: 'plain', kind: 'execution', spec: { prompt: 'run python3 -c "import time; time.sleep(2)"\n' } });
      const plainRunning = await waitTask(f, plain.id, ['running']);
      assert.equal((await ask(f.agent(plainRunning.session.nodeId === f.nodeIds.get('ai') ? 'ai' : 'other').opts.token, plainRunning.session.id)).status, 404, 'not an orchestrator session');
      // A re-issue revokes the previous token of that session.
      const again = await ask(f.agent('ai').opts.token, running.session.id);
      assert.equal(again.status, 200);
      assert.equal(f.hub.store.all(`SELECT hash FROM tokens WHERE kind = 'job' AND subject_id = ? AND revoked = 0`, job.id).length, 1);
      assert.ok(f.hub.store.all(`SELECT id FROM audit WHERE action = 'job_token.denied'`).length >= 2);

      await f.owner.call('job_cancel', { jobId: job.id });
      await waitTask(f, orchestrator.id, ['cancelled']);
      // The CLI may still be starting when the cancel lands. On hosts with on-access antivirus
      // scanning, its first read of the fresh --mcp-config file can block for seconds; the SIGINT
      // stays pending until then (T-2). Allow for that instead of racing the scanner.
      await f.waitFor(async () => (await f.owner.call('task_get', { taskId: orchestrator.id })).session.state === 'cancelled', 'cli stopped', 30_000);
      assert.deepEqual(f.hub.store.all(`SELECT hash FROM tokens WHERE kind = 'job' AND subject_id = ? AND revoked = 0`, job.id), []);
      assert.equal((await ask(f.agent('ai').opts.token, running.session.id)).status, 404, 'no token after the session ended');
    } finally {
      await f.teardown();
    }
  });

  it('orchestrate is owner-only and validates its grant', async () => {
    const f = await Fleet.create({ mode: 'node_subscription' });
    try {
      const { McpClient } = await import('../src/shared/mcp.ts');
      const member = new McpClient(`${f.hubUrl}/mcp`, f.hub.addUser(f.tenantId, 'm@example.com', 'member').token);
      await rejects(member.call('orchestrate', { goal: 'x' }), 'forbidden');
      await rejects(f.owner.call('orchestrate', { goal: 'x', agent: 'script-runner' }), 'invalid_spec');
      await rejects(f.owner.call('orchestrate', { goal: 'x', allowedNodeIds: ['nope'] }), 'not_found');
      await rejects(f.owner.call('orchestrate', { goal: '' }), 'invalid_spec');
      const other = f.hub.bootstrapTenant('neighbour', 'n@example.com');
      await rejects(new McpClient(`${f.hubUrl}/mcp`, other.token).call('orchestrate', { goal: 'x', allowedNodeIds: [f.nodeIds.get('node-1')] }), 'not_found');
    } finally {
      await f.teardown();
    }
  });
});

describe('O8e-2 orchestrator brief and tools for Git', () => {
  it('the brief explains Git only when the job grants repos; the orchestrator can create Git tasks inside the grant only', async () => {
    const APP = 'github.com/acme/app';
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [
      { name: 'ai', claudeCode: [FAKE, 'git'], policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: 'git://127.0.0.1:9/x.git' }] } } },
    ] });
    try {
      f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([APP]), Date.now(), Date.now());
      await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
      const tools = (await import('../src/hub/hub.ts')).JOB_TOKEN_TOOLS;
      const record = setPlan(f, 'ai', 'git');
      const plain = await f.owner.call('orchestrate', { goal: 'no git here' });
      assert.doesNotMatch(plain.orchestrator.spec.prompt, /Git: this job may change/);
      await waitTask(f, plain.orchestrator.id, ['completed', 'failed']);
      const { job, orchestrator } = await f.owner.call('orchestrate', { goal: 'change the app', allowedRepos: [APP] });
      const brief = orchestrator.spec.prompt as string;
      assert.match(brief, /Git: this job may change these repos only: github\.com\/acme\/app\./);
      assert.match(brief, /Only verified states count/);
      assert.match(brief, /never choose branches, credentials or push targets/);
      assert.match(brief, new RegExp(`Fleet MCP tools available to you \\(server "fleet"\\): ${tools.join(', ')}\\.`), 'the job-token tool list is unchanged');
      const done = await waitTask(f, orchestrator.id, ['completed', 'failed']);
      assert.equal(done.status, 'completed', done.error ?? '');
      assert.match(done.summary, /git plan done \(1 repo\(s\) in the brief\)/);
      const calls = JSON.parse(readFileSync(record, 'utf8')).calls.filter((c: any) => c.name === 'task_create');
      assert.deepEqual(calls.map((c: any) => [c.ok, c.error ?? null]), [[true, null], [false, 'repo_not_allowed']]);
      const tasks = await f.owner.call<any[]>('task_list', { jobId: job.id });
      const code = tasks.find((t) => t.key === 'code');
      assert.deepEqual([code.git.repo, code.git.publish, code.git.state], [APP, 'branch', 'pending']);
      assert.equal(tasks.find((t) => t.key === 'escape'), undefined);
    } finally {
      await f.teardown();
    }
  });
});
