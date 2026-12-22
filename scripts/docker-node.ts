/**
 * Run a Native Agent in Docker with least privilege. The single place that defines the container's
 * security flags (used by the demo and by the opt-in Docker e2e tests).
 *
 *   node scripts/docker-node.ts up   --name docker-1 --hub http://host.docker.internal:7700 [--code <enroll>]
 *   node scripts/docker-node.ts stop|start|kill|rm|logs|inspect --name docker-1
 *   node scripts/docker-node.ts build
 *
 * Isolation: non-root uid 10001, read-only root fs, tmpfs /tmp, all capabilities dropped,
 * no-new-privileges, pids/memory/CPU limits, named volumes only (/work, /state, /identity) —
 * no host bind mounts, no Docker socket, no host environment, no AI CLI or credentials.
 * Networking: the container only dials out to the Hub (host.docker.internal → the Mac's loopback);
 * it publishes no ports.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const IMAGE = 'ai-fleet/node-agent:dev';
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export interface DockerNodeOptions {
  name: string;
  hubUrl: string;
  enrollCode?: string;
  image?: string;
}

export const containerName = (name: string) => `fleet-${name}`;
export const volumeNames = (name: string) => ({ work: `fleet-${name}-work`, state: `fleet-${name}-state`, identity: `fleet-${name}-identity` });

/** `docker run` arguments. Only non-secret values are passed in the environment. */
export function dockerRunArgs(o: DockerNodeOptions): string[] {
  const v = volumeNames(o.name);
  const env = { FLEET_HUB_URL: o.hubUrl, FLEET_NODE_NAME: o.name, ...(o.enrollCode ? { FLEET_ENROLL_CODE: o.enrollCode } : {}) };
  return [
    'run', '--detach', '--name', containerName(o.name),
    '--user', '10001:10001',
    '--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
    '--pids-limit', '128', '--memory', '512m', '--cpus', '1',
    '--mount', `type=volume,source=${v.work},target=/work`,
    '--mount', `type=volume,source=${v.state},target=/state`,
    '--mount', `type=volume,source=${v.identity},target=/identity`,
    ...Object.entries(env).flatMap(([k, val]) => ['--env', `${k}=${val}`]),
    '--label', 'ai-fleet.node=true',
    o.image ?? IMAGE,
  ];
}

export function docker(args: string[], opts: { allowFail?: boolean; timeoutMs?: number } = {}): string {
  const r = spawnSync('docker', args, { encoding: 'utf8', timeout: opts.timeoutMs ?? 120_000 });
  if (r.status !== 0 && !opts.allowFail) throw new Error(`docker ${args[0]} failed: ${(r.stderr || r.stdout || '').trim()}`);
  return (r.stdout ?? '').trim();
}

/** Non-blocking variant: tests that host the Hub in-process must not block its event loop. */
export function dockerAsync(args: string[], timeoutMs = 120_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn('docker', args, { timeout: timeoutMs });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`docker ${args[0]} failed: ${err.trim() || out.trim()}`))));
    p.on('error', reject);
  });
}

export function dockerAvailable(): boolean {
  return spawnSync('docker', ['version', '--format', '{{.Server.Version}}'], { encoding: 'utf8', timeout: 15_000 }).status === 0;
}

export const FAKE_CLAUDE_IMAGE = 'ai-fleet/node-agent:fake-claude';

/** Test-only: a read-only Git node (O8b-8) whose repo is served by the test's git daemon on port 19418. */
export const GIT_READ_IMAGE = 'ai-fleet/node-agent:git-read';
export const GIT_READ_DAEMON_PORT = 19418;

export function buildImage(target?: 'fake-claude' | 'git-read'): void {
  const tag = target === 'fake-claude' ? FAKE_CLAUDE_IMAGE : target === 'git-read' ? GIT_READ_IMAGE : IMAGE;
  execFileSync('docker', ['build', '-q', '-f', 'docker/node-agent/Dockerfile', ...(target ? ['--target', target] : []), '-t', tag, '.'], { cwd: repoRoot, stdio: 'inherit', timeout: 900_000 });
}

export function removeNode(name: string): void {
  docker(['rm', '-f', containerName(name)], { allowFail: true });
  const v = volumeNames(name);
  docker(['volume', 'rm', '-f', v.work, v.state, v.identity], { allowFail: true });
}

// ───────── CLI ─────────
if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...rest] = process.argv.slice(2);
  const arg = (k: string) => { const i = rest.indexOf(`--${k}`); return i >= 0 ? rest[i + 1] : undefined; };
  const name = arg('name') ?? 'docker-1';
  switch (cmd) {
    case 'build': buildImage(); if (rest.includes('--fake-claude')) buildImage('fake-claude'); if (rest.includes('--git-read')) buildImage('git-read'); break;
    case 'up': console.log(docker(dockerRunArgs({ name, hubUrl: arg('hub') ?? 'http://host.docker.internal:7700', enrollCode: arg('code') }))); break;
    case 'stop': case 'start': case 'kill': console.log(docker([cmd, containerName(name)])); break;
    case 'rm': removeNode(name); break;
    case 'logs': console.log(docker(['logs', containerName(name)])); break;
    case 'inspect': console.log(docker(['inspect', containerName(name)])); break;
    default: console.error('usage: docker-node.ts build|up|stop|start|kill|rm|logs|inspect [--name n] [--hub url] [--code c]'); process.exit(2);
  }
}
