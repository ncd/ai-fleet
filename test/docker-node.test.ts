import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Fleet } from '../src/sim/fleet.ts';
import { sleep } from '../src/shared/http.ts';
import { fixtureGit, GitServer } from './support/git-server.ts';
import path from 'node:path';
import { IMAGE, FAKE_CLAUDE_IMAGE, GIT_READ_IMAGE, GIT_READ_DAEMON_PORT, buildImage, containerName, docker, dockerAsync, dockerAvailable, dockerRunArgs, removeNode } from '../scripts/docker-node.ts';

// REAL-PROCESS, REAL-DOCKER test (opt-in): FLEET_DOCKER_E2E=1 npm run test:docker
// Real Hub (in this process, bound to 127.0.0.1) + a real Native Agent in a Docker container
// running the script-runner driver with real python3. No AI, no credentials, no host mounts.
const enabled = process.env.FLEET_DOCKER_E2E === '1' && dockerAvailable();
const HELLO = 'write hello.py\n<<<\nprint("Hello, World!")\n>>>\nrun python3 hello.py\n';

describe('Docker node (R4) — real container', { skip: enabled ? false : 'set FLEET_DOCKER_E2E=1 (and have Docker running) to run' }, () => {
  const name = `t-${randomBytes(3).toString('hex')}`;
  let f: Fleet;
  let localAccountId = '';

  before(async () => {
    if (!docker(['image', 'ls', '-q', IMAGE])) buildImage();
    removeNode(name);
    f = await Fleet.create({ mode: 'node_subscription', nodes: [] });
    localAccountId = await f.addLocalRunnerAccount(); // built-in local (no AI) account
    const { code } = await f.owner.call<{ code: string }>('fleet_enrollment_code_create');
    const port = new URL(f.hubUrl).port;
    docker(dockerRunArgs({ name, hubUrl: `http://host.docker.internal:${port}`, enrollCode: code }));
  });

  after(async () => {
    removeNode(name);
    await f?.teardown();
  });

  const nodeInfo = async () => (await f.owner.call<any[]>('fleet_nodes_list')).find((n) => n.name === name);

  it('enrolls through host.docker.internal → loopback Hub and shows online with its real capabilities', async () => {
    const n = await f.waitFor(async () => { const x = await nodeInfo(); return x?.online ? x : null; }, 'docker node online', 60_000);
    assert.deepEqual(n.capabilities.agents, ['script-runner']);
    assert.equal(n.capabilities.localAccounts.length, 1);
    assert.deepEqual({ localRef: n.capabilities.localAccounts[0].localRef, provider: n.capabilities.localAccounts[0].provider }, { localRef: 'local-runner', provider: 'local' });
    assert.equal(n.capabilities.localAccounts[0].login?.eligible, true, 'no-AI login reference needs no CLI login');
    // The built-in local account needs no binding: no credential exists for it anywhere.
  });

  it('runs with least privilege (docker inspect)', () => {
    const [info] = JSON.parse(docker(['inspect', containerName(name)]));
    assert.equal(info.Config.User, '10001:10001');
    assert.equal(info.HostConfig.ReadonlyRootfs, true);
    assert.deepEqual(info.HostConfig.CapDrop, ['ALL']);
    assert.ok(info.HostConfig.SecurityOpt.includes('no-new-privileges:true'));
    assert.equal(info.HostConfig.Privileged, false);
    assert.ok(info.Mounts.length === 3 && info.Mounts.every((m: any) => m.Type === 'volume'), 'named volumes only, no bind mounts');
    assert.ok(!JSON.stringify(info.Mounts).includes('docker.sock'), 'no Docker socket');
    assert.deepEqual(Object.keys(info.HostConfig.PortBindings ?? {}), [], 'publishes no ports');
    // Exact allowlist: ours (non-secret) + the base images' own variables. GPG_KEY is the public
    // fingerprint the python image uses to verify its Python download — not a secret.
    const allowed = new Set(['FLEET_HUB_URL', 'FLEET_NODE_NAME', 'FLEET_ENROLL_CODE', 'NODE_ENV', 'PATH', 'LANG', 'GPG_KEY', 'PYTHON_VERSION', 'PYTHON_SHA256']);
    const envKeys = (info.Config.Env as string[]).map((e) => e.split('=')[0]!);
    assert.deepEqual(envKeys.filter((k) => !allowed.has(k)), [], 'unexpected environment variables');
  });

  it('is isolated inside: non-root, read-only root, no AI CLI, no host home or Claude config', () => {
    const sh = (cmd: string) => docker(['exec', containerName(name), 'sh', '-c', cmd]);
    assert.equal(sh('id -u'), '10001');
    assert.equal(sh('touch /probe 2>/dev/null && echo writable || echo readonly'), 'readonly');
    assert.equal(sh('command -v claude || echo none'), 'none');
    assert.equal(sh('find / -xdev -name ".claude*" 2>/dev/null | wc -l'), '0', 'no Claude config anywhere');
    assert.equal(sh('test -e /Users && echo present || echo absent'), 'absent', 'no host home');
    assert.equal(sh('ls -A /home | wc -l'), '0');
    assert.equal(sh('test -S /var/run/docker.sock && echo present || echo absent'), 'absent', 'no Docker socket');
  });

  it('executes a real Hello World Python task and streams real events from the container', async () => {
    const n = await nodeInfo();
    const s = await f.owner.call('session_create', { accountId: localAccountId, spec: { agent: 'script-runner', workspace: '/work/hello-world', prompt: HELLO } });
    const done = await f.waitState(s.id, ['completed', 'failed'], 60_000);
    assert.equal(done.state, 'completed', done.error ?? '');
    assert.equal(done.nodeId, n.id);
    assert.match(done.summary, /Hello, World!/);
    const events = await f.events(s.id);
    assert.ok(events.every((e) => e.source === 'hub' || e.source === `node:${n.id}`));
    assert.ok(events.some((e) => e.type === 'progress' && e.data.text === 'Hello, World!'));
    const art = events.find((e) => e.type === 'artifact' && e.data.path === 'hello.py');
    assert.ok(art && /^[0-9a-f]{64}$/.test(art.data.sha256));
    assert.equal(docker(['exec', containerName(name), 'cat', '/work/hello-world/hello.py']), 'print("Hello, World!")');
  });

  it('docker stop → offline; docker start → reconnects with its stored identity (no re-enroll)', async () => {
    const id = (await nodeInfo()).id;
    const t0 = Date.now();
    await dockerAsync(['stop', '--time', '10', containerName(name)]);
    assert.ok(Date.now() - t0 < 5000, `graceful stop took ${Date.now() - t0} ms (should exit on SIGTERM, not be killed)`);
    assert.equal(docker(['inspect', '-f', '{{.State.ExitCode}}', containerName(name)]), '0', 'clean exit on SIGTERM');
    await f.waitFor(async () => (await nodeInfo())?.online === false, 'offline after stop', 20_000);
    const lastOffline = (await f.owner.call<any[]>('node_history', { nodeId: id })).find((e) => e.type === 'offline');
    assert.equal(lastOffline?.data.reason, 'agent stopped (graceful)', 'the agent said bye');
    await dockerAsync(['start', containerName(name)]);
    const back = await f.waitFor(async () => { const x = await nodeInfo(); return x?.online ? x : null; }, 'online after start', 60_000);
    assert.equal(back.id, id, 'same node identity');
    assert.equal((await f.owner.call<any[]>('fleet_nodes_list')).filter((x) => x.name === name).length, 1, 'no duplicate enrollment');
    await sleep(200);
  });

  it('O1/O2b: a two-task job crosses nodes — the container produces, a host node consumes the verified file', async () => {
    const id = (await nodeInfo()).id;
    const caps = await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities', { nodeId: id }))[0], 'docker capabilities');
    assert.match(caps.tools.find((t: any) => t.name === 'python3')?.version ?? '', /^3\.12\./, 'python3 probed inside the container');
    assert.deepEqual(caps.resources.labels, { docker: 'true' });
    assert.deepEqual(caps.ai, [], 'no AI in the container');
    await f.addNode({ name: 'host', labels: { host: 'mac' } });
    const job = await f.owner.call('job_create', { title: 'docker → host' });
    const a = await f.owner.call('task_create', { jobId: job.id, key: 'produce', title: 'produce in Docker', kind: 'execution', requires: { labels: { docker: 'true' } },
      spec: { prompt: 'write report/data.json\n<<<\n{"rows": 3}\n>>>\nrun python3 -c "import json; print(json.load(open(\'report/data.json\')))"\n' } });
    const b = await f.owner.call('task_create', { jobId: job.id, key: 'consume', title: 'consume on host', kind: 'execution', requires: { labels: { host: 'mac' } },
      dependsOn: ['produce'], inputs: [{ fromTask: 'produce', paths: ['report/data.json'] }],
      spec: { prompt: 'run python3 -c "import json; print(\'rows:\', json.load(open(\'inputs/produce/report/data.json\'))[\'rows\'])"\n' } });
    const wait = await f.owner.call('task_wait', { taskIds: [a.id, b.id], mode: 'all', timeoutMs: 30_000 });
    assert.equal(wait.satisfied, true);
    const [ta, tb] = wait.done;
    assert.equal(ta.status, 'completed', ta.error ?? '');
    assert.equal(tb.status, 'completed', tb.error ?? '');
    assert.equal(ta.session.nodeId, id);
    assert.equal(tb.session.nodeId, f.nodeIds.get('host'));
    assert.match(tb.summary, /rows: 3/);
    const transfer = f.hub.store.all<{ data: string }>(`SELECT data FROM audit WHERE action = 'artifact.transfer'`).map((r) => JSON.parse(r.data));
    assert.deepEqual(transfer.map((t) => [t.fromNodeId, t.toNodeId]), [[id, f.nodeIds.get('host')]]);
  });
});

// Mode B is a disabled extension (owner decision 2026-12-21): runs only with FLEET_EXT_HUB_API=1 as well.
const modeB = enabled && process.env.FLEET_EXT_HUB_API === '1';
describe('Docker node, mode B (hub_api) — fake Claude CLI through the real gateway', { skip: modeB ? false : 'mode B is a disabled extension — set FLEET_EXT_HUB_API=1 (with FLEET_DOCKER_E2E=1) to run' }, () => {
  // Real Hub + real gateway + real container; the CLI is a fake that makes ONE real HTTP call to
  // ANTHROPIC_BASE_URL with ANTHROPIC_AUTH_TOKEN; the gateway forwards to the simulated provider.
  const name = `tb-${randomBytes(3).toString('hex')}`;
  let f: Fleet;
  before(async () => {
    if (!docker(['image', 'ls', '-q', FAKE_CLAUDE_IMAGE])) buildImage('fake-claude');
    removeNode(name);
    f = await Fleet.create({ mode: 'hub_api', nodes: [] });
    const { code } = await f.owner.call<{ code: string }>('fleet_enrollment_code_create');
    docker(dockerRunArgs({ name, hubUrl: `http://host.docker.internal:${new URL(f.hubUrl).port}`, enrollCode: code, image: FAKE_CLAUDE_IMAGE }));
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_nodes_list')).find((n) => n.name === name && n.online), 'mode B node online', 60_000);
  });
  after(async () => {
    removeNode(name);
    await f?.teardown();
  });

  it('runs claude-code via the hub gateway; the API key never enters the container; token revoked after', async () => {
    const s = await f.owner.call('session_create', { accountId: f.accountId, spec: { agent: 'claude-code', workspace: 'mode-b', prompt: 'hello' } });
    const done = await f.waitState(s.id, ['completed', 'failed'], 60_000);
    assert.equal(done.state, 'completed', done.error ?? '');
    assert.match(done.summary, /^api ok: ok/);
    assert.equal(f.provider.callsFor(f.providerAccount, 200).length, 1, 'one call reached the provider, with the hub key');
    const usage = f.hub.store.all<{ cost_usd: number }>('SELECT cost_usd FROM usage');
    assert.ok(usage.length === 1 && usage[0]!.cost_usd > 0, 'metered by the gateway');

    // The API key exists only in the Hub: not in the container env, files, or any volume.
    const [info] = JSON.parse(docker(['inspect', containerName(name)]));
    assert.ok(!JSON.stringify(info.Config.Env).includes(f.apiKey));
    const grep = docker(['exec', containerName(name), 'sh', '-c', `grep -rls "${f.apiKey}" /app /work /state /identity /tmp /etc 2>/dev/null | wc -l`]);
    assert.equal(grep, '0', 'API key found inside the container');
    assert.equal(docker(['exec', containerName(name), 'sh', '-c', 'test -d /work/mode-b/.fleet-claude-config && echo isolated-config']), 'isolated-config');

    // The session-scoped gateway token was revoked when the session ended.
    const events = await f.events(s.id);
    assert.ok(events.some((e) => e.source.startsWith('node:') && e.type === 'state' && e.data.state === 'completed'));
    const tokens = f.hub.store.all<{ revoked: number }>(`SELECT revoked FROM tokens WHERE kind = 'gateway' AND subject_id = ?`, s.id);
    assert.ok(tokens.length >= 1 && tokens.every((t) => t.revoked === 1), 'gateway token revoked');
  });
});

// O8b-8: a read-only Git node in Docker. Its repo is served by a git daemon on the host (loopback,
// fixed port baked into the test image). The node fetches, works in a worktree and commits locally;
// it has no credential and no publish path, so nothing ever reaches the remote.
describe('Docker node with Git (O8b-8, read-only)', { skip: enabled ? false : 'set FLEET_DOCKER_E2E=1 (and have Docker running) to run' }, () => {
  const name = `tg-${randomBytes(3).toString('hex')}`;
  const APP = 'github.com/acme/app';
  let f: Fleet;
  let server: GitServer;
  let seed: string;
  let job: string;
  let nodeId: string;
  const sh = (cmd: string) => docker(['exec', containerName(name), 'sh', '-c', cmd]);
  const task = async (id: string) => f.owner.call<any>('task_get', { taskId: id });
  const gitTask = async (title: string, prompt: string, publish: 'none' | 'branch') => {
    const t = await f.owner.call<any>('task_create', { jobId: job, title, kind: 'execution', spec: { prompt }, git: { repo: APP, baseRef: 'main', publish } });
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id); // O8d stand-in
    f.hub.schedule();
    return t;
  };

  before(async () => {
    buildImage(); // the runtime image must contain git (A-8)
    buildImage('git-read');
    removeNode(name);
    server = await GitServer.start({ daemonPort: GIT_READ_DAEMON_PORT });
    seed = server.createRepo('acme/app', { files: { 'README.md': '# app\n' } });
    f = await Fleet.create({ mode: 'node_subscription', nodes: [] });
    await f.addLocalRunnerAccount();
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`,
      f.tenantId, 'app-test', 'inst-test', JSON.stringify([APP]), Date.now(), Date.now());
    const { code } = await f.owner.call<{ code: string }>('fleet_enrollment_code_create');
    docker(dockerRunArgs({ name, hubUrl: `http://host.docker.internal:${new URL(f.hubUrl).port}`, enrollCode: code, image: GIT_READ_IMAGE }));
    const n = await f.waitFor(async () => (await f.owner.call<any[]>('fleet_nodes_list')).find((x) => x.name === name && x.online), 'git docker node online', 60_000);
    nodeId = n.id;
    job = (await f.owner.call('job_create', { title: 'docker git', allowedRepos: [APP] })).id;
  });
  after(async () => {
    removeNode(name);
    await f?.teardown();
    await server?.stop();
  });

  it('the runtime image has git; the node has no credential of any kind', () => {
    assert.match(docker(['run', '--rm', '--entrypoint', 'git', IMAGE, '--version']), /^git version 2\./);
    assert.match(sh('git --version'), /^git version 2\./);
    assert.equal(sh('ls -A /nonexistent 2>/dev/null | wc -l'), '0', 'no home directory (no ~/.ssh, ~/.gitconfig, ~/.git-credentials)');
    assert.equal(sh('env | grep -ciE "token|secret|password|ssh_auth|askpass|gh_|github" || true'), '0');
    assert.equal(sh('find / -xdev \\( -name ".git-credentials" -o -name "id_rsa*" -o -name "id_ed25519*" \\) 2>/dev/null | wc -l'), '0');
  });

  it('reports a read-only Git capability (no URLs)', async () => {
    const caps = await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities', { nodeId }))[0]?.git, 'git caps', 30_000);
    assert.match(caps.version ?? '', /^2\./);
    assert.deepEqual(caps.repos, [{ repo: APP, access: 'read' }]);
    assert.ok(!JSON.stringify(caps).includes('19418') && !JSON.stringify(caps).includes('host.docker.internal'));
  });

  it('fetches, works in a worktree and commits locally; pushing from inside the container fails', async () => {
    const http = server.httpUrl('acme/app').replace('127.0.0.1', 'host.docker.internal');
    const daemon = server.gitUrl('acme/app').replace('127.0.0.1', 'host.docker.internal');
    // The turn itself tries to push (as a misbehaving AI could): no credential, no receive-pack.
    const script = [
      'import os, subprocess',
      "env = dict(os.environ, GIT_TERMINAL_PROMPT='0', GIT_ASKPASS='/bin/false', SSH_ASKPASS='/bin/false')",
      `for url in [${JSON.stringify(daemon)}, ${JSON.stringify(http)}]:`,
      "    r = subprocess.run(['git', 'push', url, 'HEAD:refs/heads/escape'], env=env, capture_output=True, text=True, timeout=30)",
      "    print('push', 'ok' if r.returncode == 0 else 'refused')",
      '',
    ].join('\n');
    const t = await gitTask('docker git', `write push.py\n<<<\n${script}>>>\nrun python3 push.py\n`, 'none');
    const done = await f.waitFor(async () => { const x = await task(t.id); return ['completed', 'failed'].includes(x.status) ? x : null; }, 'git task', 90_000);
    assert.equal(done.status, 'completed', done.error ?? '');
    assert.equal(done.session.nodeId, nodeId);
    assert.match(done.summary, /push refused\s+push refused/);
    // Local commit on the node, recorded by the Hub; the remote is untouched.
    const ws = f.hub.store.get<any>('SELECT state, head_sha, branch FROM git_workspaces WHERE task_id = ?', t.id)!;
    assert.equal(ws.state, 'local_committed');
    assert.equal(sh(`git --git-dir=/state/git/acme__app.git log -1 --format=%an ${ws.head_sha}`), `AI Fleet (${name})`);
    assert.equal(server.head('acme/app', 'escape'), null);
    assert.equal(server.head('acme/app', ws.branch), null);
    assert.ok(server.pushes.length >= 1 && server.pushes.every((p) => !p.authorized), 'only refused push attempts reached the server');
    assert.deepEqual(fixtureGit(path.join(server.root, 'acme/app.git'), ['for-each-ref', '--format=%(refname)']).split('\n'), ['refs/heads/main'], 'no new refs on the remote');
  });

  it('a task that wants to publish is refused at creation: no node may push this repo', async () => {
    await assert.rejects(
      f.owner.call('task_create', { jobId: job, title: 'publish', kind: 'execution', spec: { prompt: 'run python3 -c "print(1)"\n' }, git: { repo: APP, baseRef: 'main', publish: 'branch' } }),
      /not in the node allowlist/);
  });
});
