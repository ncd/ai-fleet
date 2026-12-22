/**
 * Live interaction demo: real Hub + Mac node + Docker node, no AI.
 *
 *   npm run demo:live              # start everything, print the PWA URL, keep running (Ctrl+C stops)
 *   npm run demo:live -- --check   # start, run the 8-step UI check in headless Chrome, stop
 *
 * Hub binds to 127.0.0.1 only; the Docker node reaches it via host.docker.internal.
 * The owner token is written to <demo dir>/hub/owner.token (0600) and never printed.
 * Git (O8h-2): a local git daemon and a fake GitHub API run inside this process. The Hub reads
 * them with a throwaway App key generated here (FLEET_GITHUB_APP_KEY_FILE, 0600), exactly as it
 * would read GitHub. No real GitHub, credential or AI is involved. When the owner approves a review,
 * this process plays the owner merging the pull request on GitHub.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpClient } from '../src/shared/mcp.ts';
import { sleep } from '../src/shared/http.ts';
import { FakeGitHub, testAppKeys } from '../test/support/fake-github.ts';
import { GitServer, fixtureGit } from '../test/support/git-server.ts';
import { IMAGE, buildImage, docker, dockerAsync, dockerAvailable, dockerRunArgs, removeNode } from './docker-node.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const check = args.includes('--check');
const port = Number(process.env.FLEET_DEMO_PORT ?? 7700);
const dir = path.join(root, '.fleet-demo');
const hubUrl = `http://127.0.0.1:${port}`;
const procs: ChildProcess[] = [];
const GIT_REPO = 'github.com/acme/app';
let git: GitServer | null = null;
let gh: FakeGitHub | null = null;
let merger: NodeJS.Timeout | null = null;
const log = (m: string) => console.log(`[demo] ${m}`);

async function main() {
  if (!dockerAvailable()) throw new Error('Docker is not running');
  if (!docker(['image', 'ls', '-q', IMAGE])) { log('building the node image…'); buildImage(); }
  removeNode('docker-1');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(path.join(dir, 'hub'), { recursive: true, mode: 0o700 });

  // O8h-2: the Git side. A repo served by a local git daemon, a fake GitHub API over it with a
  // `main` ruleset (D23), and a throwaway App key for the Hub in a 0700 directory.
  git = await GitServer.start({ anonymousPush: true });
  git.createRepo('acme/app', { files: { 'README.md': '# app\n' } });
  const keys = testAppKeys();
  gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
  gh.addInstallation(77, 'acme', ['acme/app']);
  const rule = (type: string) => ({ type, ruleset_id: 1, ruleset_source_type: 'Repository', ruleset_source: 'acme/app' });
  gh.setBranchRules('acme/app', 'main', [rule('pull_request'), rule('non_fast_forward'), rule('deletion')]);
  gh.setRuleset('acme/app', { id: 1, name: 'main', target: 'branch', enforcement: 'active', bypass_actors: [] });
  const keyDir = path.join(dir, 'github');
  mkdirSync(keyDir, { mode: 0o700 });
  chmodSync(keyDir, 0o700);
  writeFileSync(path.join(keyDir, 'app.pem'), keys.privateKeyPem, { mode: 0o600 });
  log(`fake GitHub on ${gh.url}, repo ${GIT_REPO} on ${git.gitUrl('acme/app')}`);

  log(`starting Hub on ${hubUrl} (loopback only)`);
  const nodeArgs = ['--disable-warning=ExperimentalWarning'];
  procs.push(spawn(process.execPath, [...nodeArgs, 'src/hub/main.ts'], {
    cwd: root, stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, FLEET_DATA_DIR: path.join(dir, 'hub'), FLEET_HUB_HOST: '127.0.0.1', FLEET_HUB_PORT: String(port), FLEET_BOOTSTRAP_EMAIL: 'owner@example.invalid', FLEET_NODE_TIMEOUT_MS: '4000', FLEET_TICK_MS: '500',
      FLEET_GITHUB_APP_KEY_FILE: path.join(keyDir, 'app.pem'), FLEET_GITHUB_APP_ID: '5', FLEET_GITHUB_INSTALLATION_ID: '77', FLEET_GITHUB_API_URL: gh.url },
  }));
  const tokenFile = path.join(dir, 'hub', 'owner.token');
  for (let i = 0; i < 50 && !existsSync(tokenFile); i++) await sleep(200);
  const owner = new McpClient(`${hubUrl}/mcp`, readFileSync(tokenFile, 'utf8').trim());
  for (let i = 0; i < 50; i++) { if (await fetch(`${hubUrl}/healthz`).then((r) => r.ok).catch(() => false)) break; await sleep(200); }
  // Every tenant has a built-in local (no AI) account for execution work: nothing to register or bind.

  // Node 1: the Mac (a real agent process with its own state and workspace).
  const macDir = path.join(dir, 'mac-1');
  mkdirSync(macDir, { recursive: true, mode: 0o700 });
  const macCfg = path.join(macDir, 'agent.json');
  writeFileSync(macCfg, JSON.stringify({
    hubUrl, name: 'mac-1', tokenFile: path.join(macDir, 'node.token'), stateDir: path.join(macDir, 'state'),
    policy: { allowedModes: ['node_subscription'], agents: ['script-runner'], commands: ['python3'], workspaceRoots: [path.join(macDir, 'work')], maxConcurrency: 2,
      git: { repos: [{ repo: GIT_REPO, access: 'push-fleet', remote: git.gitUrl('acme/app') }] } },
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
  log(`nodes online: ${nodes.map((n) => n.name).join(', ')}`);
  log(`PWA (LIVE): ${hubUrl}/app/   — sign in with the token in ${path.relative(root, tokenFile)}`);
  startMerger(owner);

  if (!check) {
    log('running. Try: docker stop/start fleet-docker-1 · Ctrl+C to stop everything');
    await new Promise(() => {});
  }
  log('running the 8-step UI check in headless Chrome…');
  const code = await new Promise<number>((resolve) => {
    const p = spawn(process.execPath, ['scripts/ui-check/live-demo.mjs', `${hubUrl}/app/`, path.join(dir, 'evidence')], {
      cwd: root, stdio: 'inherit', env: { ...process.env, FLEET_TOKEN: readFileSync(tokenFile, 'utf8').trim(), FLEET_DEMO_GIT_REPO: GIT_REPO },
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

/**
 * Plays the owner on GitHub: once a branch is reviewed in the Inbox, fast-forward `main` to the
 * reviewed commit and record the merged pull request. The Hub then has to find it on its own.
 */
function startMerger(owner: McpClient): void {
  const done = new Set<string>();
  const tick = async () => {
    for (const j of await owner.call<any[]>('job_list')) {
      for (const t of await owner.call<any[]>('task_list', { jobId: j.id })) {
        const g = t.git;
        if (g?.state !== 'reviewed' || done.has(t.id) || !git || !gh) continue;
        done.add(t.id);
        fixtureGit(path.join(git.root, 'acme/app.git'), ['update-ref', 'refs/heads/main', g.reviewedSha]);
        gh.addPull('acme/app', { number: done.size, state: 'closed', title: t.title, head: { ref: g.branch, sha: g.reviewedSha }, base: { ref: 'main' },
          merged_at: new Date().toISOString(), merge_commit_sha: g.reviewedSha });
        log(`owner merged ${g.branch} into main on (fake) GitHub`);
      }
    }
  };
  merger = setInterval(() => { tick().catch(() => undefined); }, 1000);
}

async function cleanup() {
  if (merger) clearInterval(merger);
  for (const p of procs) p.kill('SIGTERM');
  removeNode('docker-1');
  await gh?.stop();
  await git?.stop();
}
process.on('SIGINT', () => { cleanup().finally(() => process.exit(130)); });
main().catch((err) => { console.error(`[demo] ${err.message}`); process.exitCode = 1; }).finally(async () => { if (check || process.exitCode) await cleanup(); });
