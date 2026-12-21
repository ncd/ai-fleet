import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Hub } from '../src/hub/hub.ts';

// Real Hub HTTP server (in this process). No agents needed.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Raw request so `..` is sent as-is (fetch would normalize the path). */
function raw(url: string, rawPath: string, headers: Record<string, string> = {}, method = 'GET', body?: string) {
  const u = new URL(url);
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: u.hostname, port: u.port, path: rawPath, method, headers }, (res) => {
      let data = '';
      res.on('data', (d) => (data += d));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('Hub serves the LIVE PWA', () => {
  let hub: Hub;
  let url = '';
  before(async () => {
    hub = new Hub({ dbPath: path.join(mkdtempSync(path.join(tmpdir(), 'fleet-live-')), 'hub.db'), masterKey: randomBytes(32), uiDir: path.join(root, 'ui') });
    url = await hub.start();
  });
  after(async () => hub.stop());

  it('serves the app with security headers and a LIVE config', async () => {
    const page = await raw(url, '/app/');
    assert.equal(page.status, 200);
    assert.match(page.body, /js\/boot\.js/);
    assert.match(String(page.headers['content-security-policy']), /script-src 'self'/);
    assert.equal(page.headers['x-frame-options'], 'DENY');
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    const cfg = await raw(url, '/app/config.json');
    assert.deepEqual(JSON.parse(cfg.body).mode, 'live');
    assert.deepEqual(JSON.parse(cfg.body).extensions, [], 'mode B extension is off by default');
    assert.equal((await raw(url, '/')).headers.location, '/app/');
  });

  it('never serves files outside ui/', async () => {
    for (const p of ['/app/../package.json', '/app/%2e%2e/package.json', '/app/..%2fsrc%2fhub%2fhub.ts', '/app/js/../../.fleet/owner.token']) {
      const r = await raw(url, p);
      assert.notEqual(r.status, 200, p);
      assert.ok(!r.body.includes('"name": "ai-fleet"') && !r.body.includes('class Hub'), p);
    }
  });

  it('control endpoints still require a token (static files do not grant access)', async () => {
    const rpc = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'fleet_nodes_list', arguments: {} } });
    assert.equal((await raw(url, '/mcp', { 'content-type': 'application/json' }, 'POST', rpc)).status, 401);
    assert.equal((await raw(url, '/mcp', { 'content-type': 'application/json', authorization: 'Bearer nope' }, 'POST', rpc)).status, 401);
    assert.equal((await raw(url, '/node/v1/commands')).status, 401);
    const { token } = hub.bootstrapTenant('t', 'owner@example.com');
    assert.equal((await raw(url, '/mcp', { 'content-type': 'application/json', authorization: `Bearer ${token}` }, 'POST', rpc)).status, 200);
  });
});

describe('MOCK and LIVE are separated in the PWA code', () => {
  it('the live app never imports mock data, the simulator or the mock store', () => {
    const dir = path.join(root, 'ui', 'js', 'live');
    for (const f of readdirSync(dir)) {
      const src = readFileSync(path.join(dir, f), 'utf8');
      const imports = [...src.matchAll(/(?:import|from)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      for (const i of imports) assert.ok(!/(mock|sim|store|main)\.js$/.test(i), `${f} imports ${i}`);
    }
    const boot = readFileSync(path.join(root, 'ui', 'js', 'boot.js'), 'utf8');
    assert.match(boot, /cfg\?\.mode === 'live'\) await import\('\.\/live\/app\.js'\)/);
  });
});
