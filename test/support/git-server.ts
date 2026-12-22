import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * O8B-2: a local stand-in for GitHub's Git transports (plan-o8 16.10, decision A-2). Test code only.
 * - fetch: `git daemon` on 127.0.0.1 (git://), read-only, fetch by SHA allowed (as on GitHub);
 * - push: a tiny HTTP server wrapping `git http-backend`, Basic auth with one test credential.
 * Real `git` binary, loopback only, no network beyond this machine.
 */

export const TEST_CREDENTIAL = { username: 'x-access-token', password: 'fleet-test-CANARY-credential-0123456789' };
const IDENT = { GIT_AUTHOR_NAME: 'Seed', GIT_AUTHOR_EMAIL: 'seed@example.invalid', GIT_COMMITTER_NAME: 'Seed', GIT_COMMITTER_EMAIL: 'seed@example.invalid' };

function fixtureEnv(cwd: string, env: Record<string, string>): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH!, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', ...IDENT, ...env };
}

/** Plain git for fixtures (never the code under test). Local only: it blocks the event loop, so it must never talk to the in-process HTTP server. */
export function fixtureGit(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: fixtureEnv(cwd, env) }).trim();
}

/** Plain git for fixtures that use the network transports of this server (async, so the HTTP server keeps serving). */
export function fixtureGitAsync(cwd: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, encoding: 'utf8', timeout: 30_000, env: fixtureEnv(cwd, env) }, (err, stdout) => (err ? reject(err) : resolve(stdout.trim())));
  });
}

export function supportsSha256(): boolean {
  const d = mkdtempSync(path.join(tmpdir(), 'sha256-probe-'));
  try {
    fixtureGit(d, ['init', '-q', '--bare', '--object-format=sha256', 'x.git']);
    return true;
  } catch {
    return false;
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

async function freePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

async function waitForPort(port: number, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const ok = await new Promise<boolean>((r) => {
      const s = net.connect(port, '127.0.0.1', () => { s.destroy(); r(true); });
      s.on('error', () => r(false));
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`git server port ${port} did not open`);
}

export class GitServer {
  readonly root: string;
  private daemon: ChildProcess | null = null;
  private web: http.Server | null = null;
  private daemonPort = 0;
  private httpPort = 0;
  /** Push requests (discovery and pack upload) seen by the HTTP server, for assertions. */
  readonly pushes: { repo: string; authorized: boolean }[] = [];
  /** Repos served over HTTP with Git protocol v0 only, where `uploadpack.allowReachableSHA1InWant=false` refuses fetch by SHA. */
  readonly protocolV0 = new Set<string>();

  private constructor(root: string) {
    this.root = root;
  }

  /** `daemonPort`: a fixed port, for clients whose config is baked in (the Docker test image). */
  /** `anonymousPush`: the daemon also accepts pushes (receive-pack) with no credential — for push tests that are not about credentials. */
  static async start(opts: { daemonPort?: number; anonymousPush?: boolean } = {}): Promise<GitServer> {
    const s = new GitServer(mkdtempSync(path.join(tmpdir(), 'fleet-git-server-')));
    s.daemonPort = opts.daemonPort ?? await freePort();
    s.daemon = spawn('git', ['daemon', ...(opts.anonymousPush ? ['--enable=receive-pack'] : []), '--export-all', '--reuseaddr', '--informative-errors', `--base-path=${s.root}`,
      '--listen=127.0.0.1', `--port=${s.daemonPort}`, s.root], {
      // Its own process group: `git daemon` runs `git-daemon` as a child, and stop() must kill both.
      stdio: 'ignore', detached: true, env: { PATH: process.env.PATH!, HOME: s.root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    await waitForPort(s.daemonPort);
    s.web = http.createServer((req, res) => s.handle(req, res));
    await new Promise<void>((r) => s.web!.listen(0, '127.0.0.1', r));
    s.httpPort = (s.web.address() as net.AddressInfo).port;
    return s;
  }

  /** `git://127.0.0.1:<port>/<owner>/<name>.git` (fetch). */
  gitUrl(repo: string): string {
    return `git://127.0.0.1:${this.daemonPort}/${repo}.git`;
  }

  /** `http://127.0.0.1:<port>/<owner>/<name>.git` (fetch and push). */
  httpUrl(repo: string): string {
    return `http://127.0.0.1:${this.httpPort}/${repo}.git`;
  }

  /** A bare repo `<owner>/<name>.git` with one seed commit on `main`; returns the commit SHA. */
  createRepo(repo: string, opts: { objectFormat?: 'sha1' | 'sha256'; files?: Record<string, string> } = {}): string {
    const bare = path.join(this.root, `${repo}.git`);
    mkdirSync(path.dirname(bare), { recursive: true });
    fixtureGit(this.root, ['init', '-q', '--bare', '-b', 'main', ...(opts.objectFormat === 'sha256' ? ['--object-format=sha256'] : []), bare]);
    fixtureGit(bare, ['config', 'uploadpack.allowReachableSHA1InWant', 'true']);
    fixtureGit(bare, ['config', 'http.receivepack', 'true']);
    return this.commit(repo, 'main', opts.files ?? { 'README.md': `# ${repo}\n` }, 'seed');
  }

  /** Add a commit to `branch` of the bare repo (through a scratch clone); returns its SHA. A new branch starts at `from`. */
  commit(repo: string, branch: string, files: Record<string, string>, message = 'change', from?: string): string {
    const bare = path.join(this.root, `${repo}.git`);
    const work = mkdtempSync(path.join(tmpdir(), 'fleet-git-work-'));
    try {
      const fmt = fixtureGit(bare, ['rev-parse', '--show-object-format']);
      fixtureGit(work, ['init', '-q', '-b', branch, `--object-format=${fmt}`]);
      try {
        // A new branch starts from `from` (a branch of the same repo), else from nothing.
        const start = this.head(repo, branch) ? branch : from;
        if (!start) throw new Error('new branch');
        fixtureGit(work, ['-c', 'protocol.file.allow=always', 'fetch', '-q', bare, start]);
        fixtureGit(work, ['reset', '-q', '--hard', 'FETCH_HEAD']);
      } catch { /* new branch / empty repo */ }
      for (const [f, content] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
        writeFileSync(path.join(work, f), content);
      }
      fixtureGit(work, ['add', '-A']);
      fixtureGit(work, ['commit', '-q', '--allow-empty', '-m', message]);
      fixtureGit(work, ['-c', 'protocol.file.allow=always', 'push', '-q', bare, `HEAD:refs/heads/${branch}`]);
      return fixtureGit(work, ['rev-parse', 'HEAD']);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  /** The SHA of `refs/heads/<branch>` in the bare repo, or null. */
  head(repo: string, branch: string): string | null {
    try {
      return fixtureGit(path.join(this.root, `${repo}.git`), ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]);
    } catch {
      return null;
    }
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://x');
    const isPush = url.pathname.endsWith('/git-receive-pack') || url.searchParams.get('service') === 'git-receive-pack';
    const auth = req.headers.authorization ?? '';
    const expected = `Basic ${Buffer.from(`${TEST_CREDENTIAL.username}:${TEST_CREDENTIAL.password}`).toString('base64')}`;
    const authorized = auth.length === expected.length && timingSafeEqual(Buffer.from(auth), Buffer.from(expected));
    if (isPush) {
      const repo = url.pathname.replace(/^\//, '').replace(/\.git\/.*$/, '');
      this.pushes.push({ repo, authorized });
      if (!authorized) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fleet-test"' });
        res.end();
        return;
      }
    }
    const cgi = spawn('git', ['http-backend'], {
      env: {
        PATH: process.env.PATH!, HOME: this.root, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_PROJECT_ROOT: this.root, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? 'GET', CONTENT_TYPE: req.headers['content-type'] ?? '',
        ...(req.headers['content-encoding'] ? { HTTP_CONTENT_ENCODING: String(req.headers['content-encoding']) } : {}),
        ...(req.headers['git-protocol'] && !this.protocolV0.has(url.pathname.replace(/^\//, '').replace(/\.git\/.*$/, '')) ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {}),
        ...(authorized ? { REMOTE_USER: TEST_CREDENTIAL.username } : {}),
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    req.pipe(cgi.stdin!);
    let head = Buffer.alloc(0);
    let headersDone = false;
    cgi.stdout!.on('data', (chunk: Buffer) => {
      if (headersDone) return void res.write(chunk);
      head = Buffer.concat([head, chunk]);
      const sep = head.indexOf('\r\n\r\n');
      if (sep < 0) return;
      headersDone = true;
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.subarray(0, sep).toString().split('\r\n')) {
        const i = line.indexOf(':');
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim();
        if (k.toLowerCase() === 'status') status = parseInt(v, 10);
        else headers[k] = v;
      }
      res.writeHead(status, headers);
      res.write(head.subarray(sep + 4));
    });
    cgi.on('close', () => res.end());
  }

  async stop(): Promise<void> {
    if (this.daemon?.pid) {
      try {
        process.kill(-this.daemon.pid, 'SIGKILL');
      } catch { /* already gone */ }
    }
    if (this.web) {
      this.web.closeAllConnections();
      await new Promise<void>((r) => this.web!.close(() => r()));
    }
    rmSync(this.root, { recursive: true, force: true });
  }
}
