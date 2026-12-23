// DF-1 UI check (LIVE PWA, headless Chrome via CDP, no quota): on the job page the owner retries a
// failed task and cancels a running one. Real Hub + an in-process script-runner node.
//   node --disable-warning=ExperimentalWarning scripts/ui-check/live-retry.ts [<evidence-dir>]
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Fleet } from '../../src/sim/fleet.ts';
import { sleep } from '../../src/shared/http.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = process.argv[2] ?? mkdtempSync(path.join(tmpdir(), 'df-1-'));
mkdirSync(out, { recursive: true });
const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail = '') => { results.push({ name, ok, detail }); console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`); };

const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'runner', loggedIn: false, policy: { agents: ['script-runner'] } }] });
(f as any).hubOpts.uiDir = path.join(root, 'ui');
await f.restartHub();
await f.waitFor(async () => (await f.owner.call<any[]>('fleet_nodes_list').catch(() => [])).some((n) => n.online), 'node back');
const job = await f.owner.call<any>('job_create', { title: 'DF-1 retry check' });
const task = (title: string, prompt: string) => f.owner.call<any>('task_create', { jobId: job.id, title, kind: 'execution', maxAttempts: 1, spec: { agent: 'script-runner', prompt } });
const failing = await task('fails once', 'run python3 -c "import os,sys; p=\'flag\'; (open(p,\'w\').close(), sys.exit(1)) if not os.path.exists(p) else None"\n');
await f.waitFor(async () => (await f.owner.call<any>('task_get', { taskId: failing.id })).status === 'failed' || null, 'task failed', 20_000);
const slow = await task('runs long', 'run python3 -c "import time; time.sleep(60)"\n');
await f.waitFor(async () => (await f.owner.call<any>('task_get', { taskId: slow.id })).status === 'running' || null, 'task running', 20_000);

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
  await until(`return !document.body.classList.contains('signed-out') && !!document.querySelector('.topbar')`, 'signed in');
  await ev(`window.confirm = () => true; window.alert = (m) => { window.__alerts = [...(window.__alerts ?? []), String(m)]; }; location.hash = '#/jobs/${job.id}'; return true`);
  await until(`return !!document.querySelector('[data-live="task-retry"]') && !!document.querySelector('[data-live="task-cancel"]')`, 'job page with Retry and Cancel');
  await shot('job-controls.png');
  check('a failed task shows Retry, a running one Cancel', true);

  await ev(`document.querySelector('[data-live="task-retry"][data-id="${failing.id}"]').click(); return true`);
  const retried = await f.waitFor(async () => { const t = await f.owner.call<any>('task_get', { taskId: failing.id }); return t.attempts === 2 && t.status === 'completed' ? t : null; }, 'retried', 20_000).catch(() => null);
  check('Retry starts a new attempt that completes', !!retried, retried ? `attempt ${retried.attempts}, ${retried.status}` : 'no new attempt');

  await ev(`document.querySelector('[data-live="task-cancel"][data-id="${slow.id}"]').click(); return true`);
  const cancelled = await f.waitFor(async () => { const t = await f.owner.call<any>('task_get', { taskId: slow.id }); return t.status === 'cancelled' ? t : null; }, 'cancelled', 20_000).catch(() => null);
  check('Cancel ends the running task', !!cancelled, cancelled?.status ?? 'still running');
  await until(`return !document.querySelector('[data-live="task-cancel"]') && !document.querySelector('[data-live="task-retry"]')`, 'controls gone');
  await shot('job-after.png');
  const alerts = await ev(`return JSON.stringify(window.__alerts ?? [])`);
  check('no error dialogs and no JS errors', alerts === '[]' && errors.length === 0, `${alerts} ${errors.join(' | ')}`);
  ws.close();
} finally {
  chrome.kill();
  await f.teardown();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} checks passed · screenshots: ${out}`);
process.exit(failed ? 1 : 0);
