// O8.0 UI check (LIVE PWA, headless Chrome via CDP, no quota): the top bar is Orchestrate (goal
// plus an optional name and repo grant); manual sessions live under Sessions → Advanced and list only nodes that offer the chosen
// driver, with accounts matching the driver kind. Real Hub + in-process agents; the orchestrator
// is the fake CLI under the real ClaudeCodeDriver.
//   node --disable-warning=ExperimentalWarning scripts/ui-check/live-orchestrate.ts [<evidence-dir>]
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Fleet } from '../../src/sim/fleet.ts';
import { sleep } from '../../src/shared/http.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = process.argv[2] ?? mkdtempSync(path.join(tmpdir(), 'o8-0-'));
mkdirSync(out, { recursive: true });
const FAKE = path.join(root, 'test/fixtures/fake-orchestrator.mjs');
const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`); };

const REPO = 'github.com/acme/app';
const f = await Fleet.create({ mode: 'node_subscription', nodes: [
  // The repo is only advertised (the pipeline creates no Git task), so its remote is never contacted.
  { name: 'ai', claudeCode: [FAKE, 'pipeline'], policy: { git: { repos: [{ repo: REPO, access: 'push-fleet', remote: 'git://127.0.0.1:9/x.git' }] } } },
  { name: 'runner', loggedIn: false, policy: { agents: ['script-runner'] } },
] });
(f as any).hubOpts.uiDir = path.join(root, 'ui');
await f.restartHub();
await f.waitFor(async () => (await f.owner.call<any[]>('fleet_nodes_list').catch(() => [])).filter((n) => n.online).length === 2, 'nodes back');

const CH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9400 + Math.floor(Math.random() * 300);
const chrome = spawn(CH, ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(path.join(tmpdir(), 'cdp-'))}`, 'about:blank'], { stdio: 'ignore' });
try {
  let target: any;
  for (let i = 0; i < 50 && !target; i++) { await sleep(150); target = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l: any[]) => l.find((t) => t.type === 'page')).catch(() => null); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  let id = 0;
  const pend = new Map<number, (d: any) => void>();
  const errors: string[] = [];
  ws.addEventListener('message', (m: any) => {
    const d = JSON.parse(m.data);
    if (d.id && pend.has(d.id)) { pend.get(d.id)!(d); pend.delete(d.id); }
    if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text);
  });
  const send = (method: string, params = {}) => new Promise<any>((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr: string) => (await send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true })).result?.result?.value;
  const until = async (expr: string, what: string) => { for (let i = 0; i < 40; i++) { const v = await ev(expr); if (v) return v; await sleep(250); } throw new Error(`timeout: ${what}`); };
  const shot = async (n: string) => writeFileSync(path.join(out, n), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).result.data, 'base64'));
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `${f.hubUrl}/app/` });
  await sleep(1200);
  await ev(`const i = document.querySelector('#login [name=token]'); i.value = ${JSON.stringify(f.ownerToken)}; document.querySelector('#login').requestSubmit(); return true;`);
  await until(`return !document.body.classList.contains('signed-out') && !!document.querySelector('.topbar [data-live="orchestrate"]')`, 'signed in');

  // 1. Top bar: Orchestrate, not New task.
  const top = await ev(`const b = document.querySelector('.topbar .btn.primary'); return JSON.stringify({ live: b.dataset.live, text: b.innerText.trim(), aria: b.getAttribute('aria-label') })`);
  const t = JSON.parse(top);
  check('top bar shows Orchestrate (no New task)', t.live === 'orchestrate' && t.text === 'Orchestrate' && !(await ev(`return document.querySelector('.topbar').innerText.includes('New task')`)), top);

  // 2. Orchestrate dialog: the goal, the optional name and the optional repo grant.
  // The repo list comes from the polled capabilities, so reopen until the node's repos have arrived.
  await until(`document.querySelector('.topbar [data-live="orchestrate"]').click(); return !!document.querySelector('#or-form [name=repo]')`, 'orchestrate dialog with repos');
  const fields = JSON.parse(await ev(`return JSON.stringify([...document.querySelectorAll('#or-form input, #or-form select, #or-form textarea')].map((e) => e.name))`));
  check('Orchestrate takes only the name, goal and repo choices (no node, driver or other field)', JSON.stringify(fields) === '["name","goal","repo"]', JSON.stringify(fields));
  const repos = await ev(`return JSON.stringify([...document.querySelectorAll('#or-form [name=repo]')].map((e) => [e.value, e.checked]))`);
  check('the only push-fleet repo is offered and pre-checked', repos === JSON.stringify([[REPO, true]]), repos);
  await shot('orchestrate-dialog.png');
  await ev(`document.querySelector('#or-form [name=name]').value = '  Sum check  '; return true`);
  await ev(`document.querySelector('#or-form [name=goal]').value = 'Sum the numbers 1..4 using the fleet.'; document.querySelector('[data-live="orch-submit"]').click(); return true`);
  const jobId = await until(`return location.hash.startsWith('#/jobs/') ? location.hash.split('/')[2] : null`, 'navigated to the job');
  const job = await f.owner.call<any>('job_get', { jobId });
  check('submitting creates an orchestrated job and opens it', !!job.orchestratorTaskId && job.goal === 'Sum the numbers 1..4 using the fleet.', `job ${String(jobId).slice(0, 8)}`);
  check('the entered name is the job\u2019s title', job.title === 'Sum check', job.title);
  check('the checked repo is the job\u2019s Git grant', JSON.stringify(job.grant?.allowedRepos) === JSON.stringify([REPO]), JSON.stringify(job.grant));
  const orch = await f.waitFor(async () => { const x = await f.owner.call<any>('task_get', { taskId: job.orchestratorTaskId }); return ['completed', 'failed'].includes(x.status) ? x : null; }, 'orchestrator done', 20_000);
  check('the orchestrator ran and decided the work itself', orch.status === 'completed', String(orch.summary ?? orch.error).slice(0, 80));

  // 3. Sessions → Advanced: manual session, nodes filtered by driver.
  await ev(`location.hash = '#/tasks'; return true`);
  await until(`return !!document.querySelector('[data-live="advanced-run"]')`, 'Sessions → Advanced');
  await ev(`document.querySelector('[data-live="advanced-run"]').click(); return true`);
  await until(`return !!document.getElementById('nt-form')`, 'manual dialog');
  const pick = async (driver: string) => JSON.parse(await ev(`const f = document.getElementById('nt-form'); f.agent.value = ${JSON.stringify(driver)}; f.agent.dispatchEvent(new Event('change'));
    return JSON.stringify({ nodes: [...f.nodeId.options].map((o) => o.text.split(' · ')[0]), accounts: [...f.accountId.options].map((o) => o.text), aiNote: !f.querySelector('[data-nt="ai-note"]').hidden,
      submitDisabled: document.querySelector('[data-live="nt-submit"]').disabled, prompt: f.prompt.value.slice(0, 20) })`));
  const drivers = JSON.parse(await ev(`return JSON.stringify([...document.querySelectorAll('#nt-form [name=agent] option')].map((o) => o.value))`));
  check('driver list = drivers offered by online nodes', JSON.stringify(drivers) === JSON.stringify(['claude-code', 'script-runner', 'scripted']), JSON.stringify(drivers));
  const cc = await pick('claude-code');
  check('claude-code → only the node that has it, with its AI account, AI quota note', JSON.stringify(cc.nodes) === '["ai"]' && JSON.stringify(cc.accounts) === '["Claude Max (owner)"]' && cc.aiNote && cc.prompt === '', JSON.stringify(cc));
  await sleep(800);
  const onTop = await ev(`const r = document.querySelector('.modal').getBoundingClientRect(); const pts = [[r.left + 40, r.top + 60], [r.left + r.width / 2, r.top + 150], [r.right - 60, r.bottom - 30]];
    return pts.every(([x, y]) => document.elementFromPoint(x, y)?.closest('.modal'))`);
  check('the dialog is on top of the page (nothing overlaps it)', onTop === true);
  await shot('advanced-claude-code.png');
  const sr = await pick('script-runner');
  check('script-runner → both nodes, built-in local account only, script template', sr.nodes.length === 2 && sr.nodes.includes('runner') && JSON.stringify(sr.accounts) === '["Local execution (no AI) · no AI"]' && !sr.aiNote && sr.prompt.startsWith('write hello.py'), JSON.stringify(sr));
  const sc = await pick('scripted');
  check('scripted → never lists the runner (which does not offer it)', JSON.stringify(sc.nodes) === '["ai"]', JSON.stringify(sc));
  await pick('script-runner');
  await ev(`const f = document.getElementById('nt-form'); f.nodeId.value = ${JSON.stringify(f.nodeIds.get('runner'))}; f.nodeId.dispatchEvent(new Event('change')); f.interactive.checked = false; document.querySelector('[data-live="nt-submit"]').click(); return true`);
  const sessionId = await until(`return location.hash.startsWith('#/sessions/') ? location.hash.split('/')[2] : null`, 'navigated to the session');
  const s = await f.waitState(String(sessionId), ['completed', 'failed'], 15_000);
  check('manual session runs on the chosen node with the existing session API', s.state === 'completed' && s.nodeId === f.nodeIds.get('runner') && s.task === null, `${s.state} on runner`);
  const composer = JSON.parse(await until(`const c = document.querySelector('#instr-card'); return c?.innerText.includes('runs one turn on its own') && JSON.stringify({ controls: c.querySelectorAll('textarea, button').length })`, 'one-turn note'));
  check('a non-interactive session offers no instruction box', composer.controls === 0, JSON.stringify(composer));
  await shot('manual-session.png');
  check('no JS errors', errors.length === 0, errors.join(' | '));
  ws.close();
} finally {
  chrome.kill();
  await f.teardown();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} checks passed · screenshots: ${out}`);
process.exit(failed ? 1 : 0);
