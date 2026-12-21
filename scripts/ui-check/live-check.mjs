// CDP check of the LIVE PWA. Token comes from FLEET_TOKEN (never printed); typed into the login form.
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const [url, shot, waitText] = process.argv.slice(2);
const CH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9400 + Math.floor(Math.random() * 300);
const chrome = spawn(CH, ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(path.join(tmpdir(), 'cdp-'))}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target; for (let i = 0; i < 50 && !target; i++) { await sleep(150); target = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page')).catch(() => null); }
const ws = new WebSocket(target.webSocketDebuggerUrl); await new Promise((r) => ws.addEventListener('open', r));
let id = 0; const pending = new Map(); const errors = [];
ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); } if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const ev = async (expr) => (await send('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true })).result?.result?.value;
await send('Runtime.enable'); await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
await send('Page.navigate', { url }); await sleep(1500);
const login = await ev(`return !!document.querySelector('#login')`);
if (login) {
  await ev(`const i = document.querySelector('#login [name=token]'); i.value = ${JSON.stringify(process.env.FLEET_TOKEN ?? '')}; document.querySelector('#login').requestSubmit(); return true;`);
  await sleep(2500);
}
for (let i = 0; i < 20 && waitText && !(await ev(`return document.body.innerText.includes(${JSON.stringify(waitText)})`)); i++) await sleep(500);
const info = await ev(`return JSON.stringify({ badge: document.getElementById('mode-badge').textContent, loginShown: !!document.querySelector('#login'), tokenInUrl: location.href.includes('fus_'), storage: Object.keys(sessionStorage), local: Object.keys(localStorage), text: document.getElementById('content').innerText.slice(0, 700) })`);
const shotRes = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(shot, Buffer.from(shotRes.result.data, 'base64'));
console.log(info); console.log(errors.length ? 'JS ERRORS: ' + errors.join(' | ') : 'no JS errors');
ws.close(); chrome.kill();
