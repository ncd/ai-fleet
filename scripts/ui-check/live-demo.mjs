// The 8-step LIVE demo, driven through the real PWA in headless Chrome (CDP, no dependencies).
// Usage: FLEET_TOKEN=… node scripts/ui-check/live-demo.mjs <hub-app-url> <evidence-dir>
// Real Hub + real agents (Mac process + Docker container) + real python3. The token is typed into
// the sign-in form and never printed. Docker commands are async (never block anything).
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const [appUrl, outDir] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const CH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9500 + Math.floor(Math.random() * 300);
const chrome = spawn(CH, ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(path.join(tmpdir(), 'cdp-'))}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const docker = (...a) => new Promise((res, rej) => { const p = spawn('docker', a); let e = ''; p.stderr.on('data', (d) => (e += d)); p.on('close', (c) => (c === 0 ? res() : rej(new Error(e)))); });

let target; for (let i = 0; i < 50 && !target; i++) { await sleep(150); target = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page')).catch(() => null); }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener('open', r));
let id = 0; const pending = new Map(); const jsErrors = [];
ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } if (d.method === 'Runtime.exceptionThrown') jsErrors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true }); return r.result?.result?.value; };
const text = () => ev(`return document.body.innerText`);
const waitText = async (needle, ms = 30000) => { const t = Date.now(); while (Date.now() - t < ms) { if ((await text()).includes(needle)) return true; await sleep(300); } throw new Error(`timeout waiting for "${needle}"`); };
const waitEval = async (expr, what, ms = 30000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await ev(expr); if (v) return v; await sleep(300); } throw new Error(`timeout: ${what}`); };
const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(path.join(outDir, `${name}.png`), Buffer.from(r.result.data, 'base64')); };
const call = (tool, args = {}) => ev(`const r = await fetch('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionStorage.getItem('fleet-owner-token') }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: ${JSON.stringify(tool)}, arguments: ${JSON.stringify(args)} } }) }); return (await r.json()).result.structuredContent.result;`);
const go = async (hash) => { await ev(`location.hash = ${JSON.stringify(hash)}; return true`); await sleep(500); };

await send('Runtime.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1366, height: 900, deviceScaleFactor: 1, mobile: false });
const evidence = {};
const step = async (n, name, fn) => {
  const t = Date.now();
  try { evidence[n] = { name, ok: true, ...(await fn()), ms: Date.now() - t }; console.log(`✔ ${n}. ${name} (${Date.now() - t} ms)`); }
  catch (err) { evidence[n] = { name, ok: false, error: err.message }; console.log(`✖ ${n}. ${name}: ${err.message}`); }
};

await send('Page.navigate', { url: appUrl }); await sleep(1500);
await ev(`const i = document.querySelector('#login [name=token]'); i.value = ${JSON.stringify(process.env.FLEET_TOKEN ?? '')}; document.querySelector('#login').requestSubmit(); return true;`);
await sleep(2000);

await step(1, 'Docker node registered and online in the PWA', async () => {
  await go('#/nodes');
  await waitText('docker-1');
  const nodes = await call('fleet_nodes_list');
  const d = nodes.find((n) => n.name === 'docker-1');
  if (!d?.online) throw new Error('docker-1 not online');
  const badge = await ev(`return document.getElementById('mode-badge').textContent`);
  if (!badge.startsWith('LIVE')) throw new Error(`badge ${badge}`);
  await shot('1-nodes');
  return { node: d.name, drivers: d.capabilities.agents, badge };
});

let sessionId = '';
await step(2, 'Dispatch Hello World (Python) from the PWA to docker-1', async () => {
  // Manual dispatch lives under Sessions → Advanced (O8.0); the top bar is Orchestrate.
  await ev(`location.hash = '#/tasks'; return true`);
  await waitEval(`return !!document.querySelector('[data-live="advanced-run"]')`, 'Sessions → Advanced');
  await ev(`document.querySelector('[data-live="advanced-run"]').click(); return true`);
  await waitEval(`return !!document.getElementById('nt-form')`, 'manual session dialog');
  const driver = await ev(`return document.querySelector('#nt-form [name=agent]').value`);
  if (driver !== 'script-runner') throw new Error(`driver ${driver}`);
  const nodeName = await ev(`const s = document.querySelector('#nt-form [name=nodeId]'); return s.options[s.selectedIndex].text`);
  if (!nodeName.startsWith('docker-1')) throw new Error(`target ${nodeName}`);
  await ev(`document.querySelector('[data-live="nt-submit"]').click(); return true`);
  sessionId = await waitEval(`return location.hash.startsWith('#/sessions/') ? location.hash.split('/')[2] : null`, 'navigated to the session');
  const s = await waitEval(`return (async () => { const r = await fetch('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionStorage.getItem('fleet-owner-token') }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_get', arguments: { sessionId: ${JSON.stringify('')} || location.hash.split('/')[2] } } }) }); const s = (await r.json()).result.structuredContent.result; return s.nodeId ? s : null; })()`, 'placed');
  const nodes = await call('fleet_nodes_list');
  return { sessionId, placedOn: nodes.find((n) => n.id === s.nodeId)?.name };
});

await step(3, 'Real-time events and logs stream into the PWA', async () => {
  await waitEval(`return document.getElementById('ev-console')?.innerText.includes('Hello, World!')`, 'output line in the live console');
  const lines = await ev(`return document.getElementById('ev-console').innerText.split('\\n').filter(Boolean).length`);
  const events = (await call('session_events', { sessionId, limit: 500 })).events;
  const node = events.filter((e) => e.seq !== null);
  const seqs = node.map((e) => e.seq);
  if (!seqs.every((s, i) => s === i + 1)) throw new Error('node events not seq-ordered 1..n');
  await shot('3-live-events');
  return { consoleLines: lines, nodeEvents: node.length, sources: [...new Set(node.map((e) => e.source.split(':')[0]))] };
});

await step(4, 'Actual output and generated files from the container', async () => {
  await waitText('turn finished · waiting for your instruction');
  const out = await ev(`return document.querySelector('[data-region="output"] pre')?.textContent ?? ''`);
  if (!out.includes('Hello, World!')) throw new Error(`output: ${out}`);
  await waitEval(`return document.querySelector('[data-region="files"]')?.innerText.includes('hello.py')`, 'hello.py listed');
  await ev(`document.querySelector('[data-live="artifact"]').click(); return true`);
  const content = await waitEval(`return document.querySelector('.modal pre')?.textContent`, 'file content');
  if (!content.includes('print("Hello, World!")')) throw new Error(`content: ${content}`);
  await shot('4-output-file');
  await ev(`document.querySelector('.modal [data-live="modal-close"]').click(); return true`);
  return { output: out.trim(), file: 'hello.py', content: content.trim() };
});

await step(5, 'Follow-up instruction runs as a new turn in the same workspace', async () => {
  await ev(`document.querySelector('[data-live="tpl-follow"]').click(); document.getElementById('instr-form').requestSubmit(); return true`);
  await waitEval(`return document.querySelector('[data-region="instructions"]')?.innerText.includes('acknowledged')`, 'instruction acknowledged');
  await waitEval(`return document.querySelector('[data-region="output"] pre')?.textContent.includes('wrote output.txt')`, 'turn 2 output');
  await waitEval(`return document.querySelector('[data-region="files"]')?.innerText.includes('output.txt')`, 'output.txt listed');
  const s = await call('session_get', { sessionId });
  await shot('5-follow-up');
  return { instruction: s.instructions[0].state, timestamps: { sent: !!s.instructions[0].sentAt, delivered: !!s.instructions[0].deliveredAt, acknowledged: !!s.instructions[0].acknowledgedAt }, state: s.state };
});

await step(6, 'Stop / kill and restart the Docker node mid-run → reconnect and recover', async () => {
  const nodes = await call('fleet_nodes_list');
  const docker1 = nodes.find((n) => n.name === 'docker-1');
  const accounts = await call('accounts_list');
  const local = accounts.find((a) => a.provider === 'local');
  const slow = Array.from({ length: 8 }, (_, i) => `run python3 -c "import time; time.sleep(0.7); print('step ${i + 1}')"`).join('\n') + '\n';
  const results = {};
  for (const mode of ['stop', 'kill']) {
    const s = await call('session_create', { accountId: local.id, nodeId: docker1.id, spec: { agent: 'script-runner', workspace: `recovery-${mode}`, prompt: slow } });
    await waitEval(`return (async () => { const r = await fetch('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionStorage.getItem('fleet-owner-token') }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_events', arguments: { sessionId: ${JSON.stringify(s.id)}, limit: 500 } } }) }); const e = (await r.json()).result.structuredContent.result.events; return e.some((x) => x.data?.text === 'step 2'); })()`, `${mode}: step 2 reached`);
    if (mode === 'stop') await docker('stop', '--time', '10', 'fleet-docker-1'); else await docker('kill', 'fleet-docker-1');
    await go(`#/nodes/${docker1.id}`);
    await waitEval(`return document.body.innerText.includes('offline')`, `${mode}: node shows offline`, 20000);
    if (mode === 'stop') await shot('6-node-offline');
    const during = await call('session_get', { sessionId: s.id });
    await docker('start', 'fleet-docker-1');
    await waitEval(`return (async () => { const r = await fetch('/mcp', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + sessionStorage.getItem('fleet-owner-token') }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_get', arguments: { sessionId: ${JSON.stringify(s.id)} } } }) }); const x = (await r.json()).result.structuredContent.result; return x.state === 'completed' ? x : null; })()`, `${mode}: session recovered and completed`, 60000);
    const events = (await call('session_events', { sessionId: s.id, limit: 500 })).events;
    const steps = events.filter((e) => /^step \d$/.test(e.data?.text ?? '')).map((e) => e.data.text);
    results[mode] = { stateWhileNodeDown: `${during.state}${during.pauseReason ? `/${during.pauseReason}` : ''}`, recoveryEvent: events.some((e) => e.data?.reason === 'recovery'), stepsPrinted: steps.length, uniqueSteps: new Set(steps).size };
  }
  return results;
});

await step(7, 'Node, session and event history in the PWA', async () => {
  const nodes = await call('fleet_nodes_list');
  const docker1 = nodes.find((n) => n.name === 'docker-1');
  await go(`#/nodes/${docker1.id}`);
  await waitText('reconnected');
  const history = (await call('node_history', { nodeId: docker1.id })).map((e) => e.type).reverse();
  await shot('7-node-history');
  await go(`#/sessions/${sessionId}`);
  await waitEval(`return document.getElementById('ev-console')?.innerText.length > 0`, 'events');
  await ev(`document.querySelector('#ev-tabs [data-v="log"]').click(); return true`);
  await sleep(400);
  await shot('7-session-log');
  const tasks = (await call('session_list')).length;
  return { nodeHistory: history, tasks };
});

await step(8, 'Git: a task publishes a branch, the Hub verifies it on (fake) GitHub, review in the Inbox, merge recorded', async () => {
  const repo = process.env.FLEET_DEMO_GIT_REPO ?? 'github.com/acme/app';
  const job = await call('job_create', { title: 'Git demo: add notes', allowedRepos: [repo] });
  const task = await call('task_create', { jobId: job.id, title: 'Add NOTES.md', kind: 'execution', spec: { prompt: 'write NOTES.md\n<<<\n# Notes\nWritten by a fleet task.\n>>>\n' }, git: { repo, baseRef: 'main', publish: 'branch' } });
  await go(`#/jobs/${job.id}`);
  // Node claims are shown as unverified; the line turns green only when the Hub found the commit on GitHub.
  await waitEval(`return !!document.querySelector('[data-git="remote_published"]')`, 'verified on GitHub', 90000);
  const t = await call('task_get', { taskId: task.id });
  if (!t.git.verified || t.git.remoteHeadSha !== t.git.headSha) throw new Error(`git ${JSON.stringify(t.git)}`);
  await ev(`document.querySelector('[data-live="git-details"]').click(); return true`);
  await waitEval(`const t = document.querySelector('[data-git-details]')?.innerText ?? ''; return t.includes('NOTES.md') && t.includes('added')`, 'diff from GitHub lists NOTES.md as added');
  await shot('8-git-verified');
  await go('#/inbox');
  await waitEval(`return !!document.querySelector('form[data-approval] [data-git-links]')`, 'review with SHA-bound links in the Inbox', 30000);
  const compare = await ev(`return document.querySelector('form[data-approval] [data-git-links] a').href`);
  if (!compare.endsWith(`${t.git.diffBaseSha}...${t.git.remoteHeadSha}`)) throw new Error(`compare link ${compare}`);
  await shot('8-git-review');
  await ev(`const f = document.querySelector('form[data-approval]'); f.querySelector('input[name=choice]').checked = true; f.querySelector('[data-live="answer"]').click(); return true`);
  // The demo plays the owner merging on GitHub; the Hub must find the merge on its own.
  await go(`#/jobs/${job.id}`);
  await waitEval(`return !!document.querySelector('[data-git="merged"]')`, 'merged (verified on GitHub)', 90000);
  const m = await call('task_get', { taskId: task.id });
  await shot('8-git-merged');
  return { repo, branch: m.git.branch, verifiedSha: t.git.remoteHeadSha.slice(0, 7), reviewedSha: m.git.reviewedSha?.slice(0, 7), mergeSha: m.git.mergeSha?.slice(0, 7), state: m.git.state };
});

writeFileSync(path.join(outDir, 'evidence.json'), JSON.stringify(evidence, null, 2));
const failed = Object.values(evidence).filter((e) => !e.ok).length;
console.log(`\n${8 - failed}/8 steps passed · ${jsErrors.length ? `JS errors: ${jsErrors.join(' | ')}` : 'no JS errors'} · evidence: ${outDir}`);
ws.close(); chrome.kill();
process.exit(failed || jsErrors.length ? 1 : 0);
