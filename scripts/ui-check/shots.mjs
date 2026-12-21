// CDP screenshots with true device emulation. Usage: node shots.mjs <outdir> <w>x<h>[@mobile] <route> [name] [query]
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const [outdir, size, ...jobsRaw] = process.argv.slice(2);
const CH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const port = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(CH, ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(path.join(tmpdir(), 'cdp-'))}`, 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let target;
for (let i = 0; i < 50 && !target; i++) { await sleep(150); target = await fetch(`http://127.0.0.1:${port}/json`).then((r) => r.json()).then((l) => l.find((t) => t.type === 'page')).catch(() => null); }
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r));
let id = 0; const pending = new Map(); const errors = [];
ws.addEventListener('message', (m) => { const d = JSON.parse(m.data); if (d.id && pending.has(d.id)) { pending.get(d.id)(d.result); pending.delete(d.id); }
  if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text);
  if (d.method === 'Runtime.consoleAPICalled' && d.params.type === 'error') errors.push(d.params.args.map((a) => a.value ?? a.description).join(' ')); });
const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
await send('Runtime.enable'); await send('Page.enable');
const [wh, mob] = size.split('@'); const [w, h] = wh.split('x').map(Number);
await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: mob ? 2 : 1, mobile: !!mob });
for (const job of jobsRaw) {
  const [route, name, query = ''] = job.split('|');
  await send('Page.navigate', { url: `http://127.0.0.1:5173/?nodemo${query}#/${route}` });
  await sleep(1800);
  const m = await send('Runtime.evaluate', { expression: 'JSON.stringify({sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth, h: document.documentElement.scrollHeight})', returnByValue: true });
  const dims = JSON.parse(m.result.value);
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: Math.min(dims.h, 2400), deviceScaleFactor: mob ? 2 : 1, mobile: !!mob });
  await sleep(300);
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(path.join(outdir, `${name}.png`), Buffer.from(shot.data, 'base64'));
  console.log(`${name}: scrollWidth=${dims.sw} clientWidth=${dims.cw}${dims.sw > dims.cw ? '  <-- HORIZONTAL OVERFLOW' : ''}`);
  await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: mob ? 2 : 1, mobile: !!mob });
}
console.log(errors.length ? `JS ERRORS:\n${errors.join('\n')}` : 'no JS errors');
ws.close(); chrome.kill();
