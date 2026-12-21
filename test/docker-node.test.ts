import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Fleet } from '../src/sim/fleet.ts';
import { sleep } from '../src/shared/http.ts';
import { IMAGE, buildImage, containerName, docker, dockerAvailable, dockerRunArgs, removeNode } from '../scripts/docker-node.ts';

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
    localAccountId = (await f.owner.call('account_register', { provider: 'local', mode: 'node_subscription', label: 'Local runner (no AI)', policy: { maxConcurrentSessions: 2 } })).id;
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
    assert.deepEqual(n.capabilities.localAccounts, [{ localRef: 'local-runner', provider: 'local' }]);
    await f.owner.call('account_bind_node', { accountId: localAccountId, nodeId: n.id, localRef: 'local-runner' });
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
    docker(['stop', '--time', '10', containerName(name)]);
    await f.waitFor(async () => (await nodeInfo())?.online === false, 'offline after stop', 20_000);
    docker(['start', containerName(name)]);
    const back = await f.waitFor(async () => { const x = await nodeInfo(); return x?.online ? x : null; }, 'online after start', 60_000);
    assert.equal(back.id, id, 'same node identity');
    assert.equal((await f.owner.call<any[]>('fleet_nodes_list')).filter((x) => x.name === name).length, 1, 'no duplicate enrollment');
    await sleep(200);
  });
});
