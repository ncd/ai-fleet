/**
 * Live interaction demo: real Hub + Mac node + Docker node, no AI.
 *
 *   npm run demo:live              # start everything, print the PWA URL, keep running (Ctrl+C stops)
 *   npm run demo:live -- --check   # start, run the 7-step UI check in headless Chrome, stop
 *
 * Hub binds to 127.0.0.1 only; the Docker node reaches it via host.docker.internal.
 * The owner token is written to <demo dir>/hub/owner.token (0600) and never printed.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpClient } from '../src/shared/mcp.ts';
import { sleep } from '../src/shared/http.ts';
import { IMAGE, buildImage, docker, dockerAsync, dockerAvailable, dockerRunArgs, removeNode } from './docker-node.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const check = args.includes('--check');
const port = Number(process.env.FLEET_DEMO_PORT ?? 7700);
const dir = path.join(root, '.fleet-demo');
const hubUrl = `http://127.0.0.1:${port}`;
const procs: ChildProcess[] = [];
const log = (m: string) => console.log(`[demo] ${m}`);

async function main() {
  if (!dockerAvailable()) throw new Error('Docker is not running');
  if (!docker(['image', 'ls', '-q', IMAGE])) { log('building the node image…'); buildImage(); }
  removeNode('docker-1');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, 'hub'), { recursive: true, mode: 0o700 });

  log(`starting Hub on ${hubUrl} (loopback only)`);
  const nodeArgs = ['--disable-warning=ExperimentalWarning'];
  procs.push(spawn(process.execPath, [...nodeArgs, 'src/hub/main.ts'], {
    cwd: root, stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, FLEET_DATA_DIR: path.join(dir, 'hub'), FLEET_HUB_HOST: '127.0.0.1', FLEET_HUB_PORT: String(port), FLEET_BOOTSTRAP_EMAIL: 'owner@example.invalid', FLEET_NODE_TIMEOUT_MS: '4000', FLEET_TICK_MS: '500' },
  }));
  const tokenFile = path.join(dir, 'hub', 'owner.token');
  for (let i = 0; i < 50 && !existsSync(tokenFile); i++) await sleep(200);
  const owner = new McpClient(`${hubUrl}/mcp`, readFileSync(tokenFile, 'utf8').trim());
  for (let i = 0; i < 50; i++) { if (await fetch(`${hubUrl}/healthz`).then((r) => r.ok).catch(() => false)) break; await sleep(200); }
  const local = await owner.call('account_register', { provider: 'local', mode: 'node_subscription', label: 'Local runner (no AI)', policy: { maxConcurrentSessions: 3 } });

  // Node 1: the Mac (a real agent process with its own state and workspace).
  const macDir = path.join(dir, 'mac-1');
  mkdirSync(macDir, { recursive: true, mode: 0o700 });
  const macCfg = path.join(macDir, 'agent.json');
  writeFileSync(macCfg, JSON.stringify({
    hubUrl, name: 'mac-1', tokenFile: path.join(macDir, 'node.token'), stateDir: path.join(macDir, 'state'),
    policy: { allowedModes: ['node_subscription'], agents: ['script-runner'], commands: ['python3'], workspaceRoots: [path.join(macDir, 'work')], maxConcurrency: 2 },
    localAccounts: { 'local-runner': { provider: 'local' } },
  }), { mode: 0o600 });
  const macCode = (await owner.call('fleet_enrollment_code_create')).code;
  log('starting Mac node "mac-1"');
  procs.push(spawn(process.execPath, [...nodeArgs, 'src/agent/main.ts', macCfg], { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, FLEET_ENROLL_CODE: macCode } }));

  // Node 2: Docker (least privilege; see scripts/docker-node.ts).
  log('starting Docker node "docker-1"');
  await dockerAsync(dockerRunArgs({ name: 'docker-1', hubUrl: `http://host.docker.internal:${port}`, enrollCode: (await owner.call('fleet_enrollment_code_create')).code }));

  const nodes = await waitFor(async () => {
    const list = await owner.call<any[]>('fleet_nodes_list');
    return list.filter((n) => n.online).length >= 2 ? list : null;
  }, 'both nodes online', 60_000);
  for (const n of nodes) await owner.call('account_bind_node', { accountId: local.id, nodeId: n.id, localRef: 'local-runner' });
  log(`nodes online: ${nodes.map((n) => n.name).join(', ')}`);
  log(`PWA (LIVE): ${hubUrl}/app/   — sign in with the token in ${path.relative(root, tokenFile)}`);

  if (!check) {
    log('running. Try: docker stop/start fleet-docker-1 · Ctrl+C to stop everything');
    await new Promise(() => {});
  }
  log('running the 7-step UI check in headless Chrome…');
  const code = await new Promise<number>((resolve) => {
    const p = spawn(process.execPath, ['scripts/ui-check/live-demo.mjs', `${hubUrl}/app/`, path.join(dir, 'evidence')], {
      cwd: root, stdio: 'inherit', env: { ...process.env, FLEET_TOKEN: readFileSync(tokenFile, 'utf8').trim() },
    });
    p.on('close', (c) => resolve(c ?? 1));
  });
  process.exitCode = code;
}

async function waitFor<T>(fn: () => Promise<T | null>, what: string, ms: number): Promise<T> {
  const t = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t > ms) throw new Error(`timeout: ${what}`);
    await sleep(300);
  }
}

async function cleanup() {
  for (const p of procs) p.kill('SIGTERM');
  removeNode('docker-1');
}
process.on('SIGINT', () => { cleanup().finally(() => process.exit(130)); });
main().catch((err) => { console.error(`[demo] ${err.message}`); process.exitCode = 1; }).finally(async () => { if (check || process.exitCode) await cleanup(); });
