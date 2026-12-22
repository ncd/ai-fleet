import { execFile } from 'node:child_process';
import { createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';

/**
 * O8d-1: a local stand-in for the GitHub REST API endpoints the Hub's read-only integration calls
 * (plan-o8 16.5, 16.13, 16.14). Test code only: loopback, no network, no real credential.
 * - App auth: RS256 JWT verified with the test App's public key (iss, iat, exp, 10-minute limit),
 *   exchanged for short-lived installation tokens scoped to the installation's repos.
 * - Repo data (commits, refs, compare) comes from real bare repos (the O8b-2 GitServer root),
 *   so SHAs match what nodes fetch. PRs, check runs and rulesets are set by the test.
 * - Faults can be injected per route: 5xx, rate limits with Retry-After, malformed JSON, hangs.
 * - Requests are recorded (method, path, auth kind, status); raw tokens are never kept.
 */

export interface TestAppKeys { privateKeyPem: string; publicKey: KeyObject }

/** A fresh RSA key pair for a test App (2048-bit, the size of the keys GitHub issues for Apps; test only). */
export function testAppKeys(): TestAppKeys {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { privateKeyPem: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString(), publicKey };
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** A GitHub App JWT (test helper; the Hub has its own implementation in O8d-2). */
export function signAppJwt(privateKeyPem: string, appId: string | number, nowSec = Math.floor(Date.now() / 1000), ttlSec = 540): string {
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat: nowSec - 30, exp: nowSec + ttlSec, iss: appId }));
  const sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKeyPem);
  return `${head}.${body}.${b64url(sig)}`;
}

export type Permission = 'read' | 'write';
export interface Installation { id: number; account: string; repos: string[]; permissions: Record<string, Permission> }
export interface PullRequest {
  number: number; state: 'open' | 'closed'; title: string;
  head: { ref: string; sha: string }; base: { ref: string; sha?: string };
  merged_at: string | null; merge_commit_sha: string | null; html_url?: string;
}
export interface CheckRun { name: string; status: 'queued' | 'in_progress' | 'completed'; conclusion: string | null }
export interface RecordedRequest { method: string; path: string; query: string; auth: 'jwt' | 'token' | 'none' | 'invalid'; installationId?: number; status: number }

export type Fault =
  | { status: number; message?: string }
  | { rateLimit: { retryAfterSec: number; secondary?: boolean } }
  | { malformed: true }
  | { hang: true };

/** What the read-only App is granted (D12, plan-o8 16.5). */
export const READ_ONLY_APP_PERMISSIONS: Record<string, Permission> = {
  metadata: 'read', contents: 'read', pull_requests: 'read', checks: 'read', statuses: 'read', administration: 'read',
};

export class FakeGitHub {
  readonly appId: string;
  private readonly publicKey: KeyObject;
  /** Root of bare repos `<owner>/<name>.git` (a GitServer's root), for repo-backed answers. */
  private readonly repoRoot: string | null;
  private server: http.Server | null = null;
  url = '';
  /** Injected clock (ms) for token expiry and JWT checks. */
  now: () => number = () => Date.now();
  tokenTtlMs = 60 * 60 * 1000;
  readonly requests: RecordedRequest[] = [];
  readonly installations = new Map<number, Installation>();
  /** Every access-token request body (to assert which permissions the Hub asked for). */
  readonly tokenRequests: { installationId: number; body: unknown }[] = [];
  private readonly tokens = new Map<string, { installationId: number; expiresAt: number }>();
  private readonly pulls = new Map<string, PullRequest[]>();
  private readonly checkRuns = new Map<string, CheckRun[]>();
  private readonly branchRules = new Map<string, unknown[]>();
  private readonly rulesets = new Map<string, Record<string, unknown>>();
  private readonly faults: { method?: string; path: RegExp; fault: Fault; times: number }[] = [];
  private readonly hung = new Set<http.ServerResponse>();

  private constructor(appId: string, publicKey: KeyObject, repoRoot: string | null) {
    this.appId = appId;
    this.publicKey = publicKey;
    this.repoRoot = repoRoot;
  }

  static async start(opts: { appId: string | number; publicKey: KeyObject | string; repoRoot?: string }): Promise<FakeGitHub> {
    const key = typeof opts.publicKey === 'string' ? createPublicKey(opts.publicKey) : opts.publicKey;
    const g = new FakeGitHub(String(opts.appId), key, opts.repoRoot ?? null);
    g.server = http.createServer((req, res) => { void g.handle(req, res); });
    await new Promise<void>((r) => g.server!.listen(0, '127.0.0.1', r));
    g.url = `http://127.0.0.1:${(g.server.address() as net.AddressInfo).port}`;
    return g;
  }

  async stop(): Promise<void> {
    for (const res of this.hung) res.destroy();
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server!.close(() => r()));
  }

  // ───────── test setup ─────────

  addInstallation(id: number, account: string, repos: string[], permissions: Record<string, Permission> = READ_ONLY_APP_PERMISSIONS): void {
    this.installations.set(id, { id, account, repos: repos.map((r) => r.toLowerCase()), permissions });
  }
  setRepos(id: number, repos: string[]): void {
    this.installations.get(id)!.repos = repos.map((r) => r.toLowerCase());
  }
  addPull(repo: string, pr: PullRequest): void {
    const k = repo.toLowerCase();
    this.pulls.set(k, [...(this.pulls.get(k) ?? []).filter((p) => p.number !== pr.number), pr]);
  }
  setCheckRuns(repo: string, sha: string, runs: CheckRun[]): void {
    this.checkRuns.set(`${repo.toLowerCase()}@${sha}`, runs);
  }
  /** The rules that apply to a branch (`GET /repos/:o/:r/rules/branches/:branch`). */
  setBranchRules(repo: string, branch: string, rules: unknown[]): void {
    this.branchRules.set(`${repo.toLowerCase()}#${branch}`, rules);
  }
  setRuleset(repo: string, ruleset: Record<string, unknown> & { id: number }): void {
    this.rulesets.set(`${repo.toLowerCase()}#${ruleset.id}`, ruleset);
  }
  /** Inject a fault on matching requests, `times` times (Infinity: until cleared). */
  inject(path: RegExp, fault: Fault, opts: { method?: string; times?: number } = {}): void {
    this.faults.push({ path, fault, method: opts.method, times: opts.times ?? 1 });
  }
  clearFaults(): void {
    this.faults.length = 0;
  }
  /** Revoke every installation token (as when the App is suspended or the token is revoked). */
  revokeTokens(): void {
    this.tokens.clear();
  }

  // ───────── HTTP ─────────

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    const rec: RecordedRequest = { method: req.method ?? 'GET', path: url.pathname, query: url.search, auth: 'none', status: 0 };
    this.requests.push(rec);
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      rec.status = status;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'x-github-request-id': randomBytes(6).toString('hex'), 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999', ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    const notFound = () => send(404, { message: 'Not Found', documentation_url: 'https://docs.github.com/rest' });
    const bodyText = await new Promise<string>((r) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => r(b)); });

    const fault = this.faults.find((f) => f.times > 0 && f.path.test(url.pathname) && (!f.method || f.method === rec.method));
    if (fault) {
      fault.times--;
      const fl = fault.fault;
      if ('hang' in fl) { rec.status = -1; this.hung.add(res); return; }
      if ('malformed' in fl) return send(200, '{"truncated": ');
      if ('rateLimit' in fl) {
        const reset = String(Math.floor(this.now() / 1000) + fl.rateLimit.retryAfterSec);
        return send(fl.rateLimit.secondary ? 429 : 403, { message: fl.rateLimit.secondary ? 'You have exceeded a secondary rate limit.' : 'API rate limit exceeded' },
          { 'retry-after': String(fl.rateLimit.retryAfterSec), 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset });
      }
      return send(fl.status, { message: fl.message ?? 'Server Error' });
    }
    if (!req.headers['user-agent']) return send(403, { message: 'Request forbidden by administrative rules. Please make sure your request has a User-Agent header.' });
    if (rec.method !== 'GET' && !(rec.method === 'POST' && /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname))) {
      // The read-only integration never writes; any other method is refused like a missing permission.
      return send(403, { message: 'Resource not accessible by integration' });
    }

    // App-level (JWT) endpoint.
    const tokenRoute = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname);
    if (tokenRoute) {
      const jwt = this.bearer(req);
      if (!jwt || !this.verifyJwt(jwt)) {
        rec.auth = jwt ? 'invalid' : 'none';
        return send(401, { message: 'A JSON web token could not be decoded' });
      }
      rec.auth = 'jwt';
      const inst = this.installations.get(Number(tokenRoute[1]));
      if (!inst) return notFound();
      rec.installationId = inst.id;
      let body: { permissions?: Record<string, string>; repositories?: string[] } = {};
      try { body = bodyText ? JSON.parse(bodyText) : {}; } catch { return send(400, { message: 'Problems parsing JSON' }); }
      this.tokenRequests.push({ installationId: inst.id, body });
      const asked = body.permissions ?? inst.permissions;
      for (const [k, v] of Object.entries(asked)) {
        const granted = inst.permissions[k];
        if (!granted || (v === 'write' && granted !== 'write')) return send(422, { message: 'The permissions requested are not granted to this installation.' });
      }
      // The format GitHub issued in G2-ro (G2RO-F1): `ghs_` + dot-separated base64url parts, 383 chars.
      const part = (n: number) => randomBytes(n).toString('base64url').slice(0, n);
      const token = `ghs_${part(250)}.${part(86)}.${part(41)}`;
      const expiresAt = this.now() + this.tokenTtlMs;
      this.tokens.set(token, { installationId: inst.id, expiresAt });
      return send(201, { token, expires_at: new Date(expiresAt).toISOString(), permissions: asked, repository_selection: 'selected' });
    }

    // Installation-token endpoints.
    const token = this.bearer(req);
    const t = token ? this.tokens.get(token) : undefined;
    if (!t || t.expiresAt <= this.now()) {
      rec.auth = token ? 'invalid' : 'none';
      return send(401, { message: 'Bad credentials' });
    }
    rec.auth = 'token';
    rec.installationId = t.installationId;
    const inst = this.installations.get(t.installationId)!;

    if (url.pathname === '/installation/repositories') {
      const perPage = Math.min(100, Number(url.searchParams.get('per_page') ?? 30) || 30);
      const page = Math.max(1, Number(url.searchParams.get('page') ?? 1) || 1);
      const all = inst.repos.map((full, i) => {
        const [owner, name] = full.split('/') as [string, string];
        return { id: 1000 + i, node_id: `R_${i}`, name, full_name: full, owner: { login: owner }, private: true, default_branch: 'main' };
      });
      const slice = all.slice((page - 1) * perPage, page * perPage);
      const last = Math.max(1, Math.ceil(all.length / perPage));
      const link: Record<string, string> = page < last ? { link: `<${this.url}/installation/repositories?per_page=${perPage}&page=${page + 1}>; rel="next", <${this.url}/installation/repositories?per_page=${perPage}&page=${last}>; rel="last"` } : {};
      return send(200, { total_count: all.length, repositories: slice }, link);
    }

    const repoRoute = /^\/repos\/([^/]+)\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (!repoRoute) return notFound();
    const full = `${repoRoute[1]}/${repoRoute[2]}`.toLowerCase();
    if (!inst.repos.includes(full)) return notFound(); // not in this installation: GitHub hides it
    const rest = repoRoute[3]!;
    let m: RegExpExecArray | null;

    if ((m = /^commits\/([0-9a-f]{40}|[0-9a-f]{64})\/check-runs$/.exec(rest))) {
      const runs = this.checkRuns.get(`${full}@${m[1]}`) ?? [];
      return send(200, { total_count: runs.length, check_runs: runs.map((r, i) => ({ id: i + 1, head_sha: m![1], ...r })) });
    }
    if ((m = /^commits\/(.+)$/.exec(rest))) {
      const ref = decodeURIComponent(m[1]!);
      const sha = await this.revParse(full, ref);
      if (!sha) return /^[0-9a-f]{7,64}$/.test(ref) ? send(422, { message: `No commit found for SHA: ${ref}` }) : notFound();
      const [tree, parents, an, ae, cn, ce, message] = (await this.git(full, ['show', '-s', '--format=%T%n%P%n%an%n%ae%n%cn%n%ce%n%B', sha])).split('\n');
      return send(200, { sha, commit: { tree: { sha: tree }, message: message ?? '', author: { name: an, email: ae }, committer: { name: cn, email: ce } },
        parents: (parents ?? '').split(' ').filter(Boolean).map((p) => ({ sha: p })) });
    }
    if ((m = /^git\/ref\/heads\/(.+)$/.exec(rest))) {
      const branch = decodeURIComponent(m[1]!);
      const sha = await this.revParse(full, `refs/heads/${branch}`);
      if (!sha) return notFound();
      return send(200, { ref: `refs/heads/${branch}`, object: { sha, type: 'commit' } });
    }
    if ((m = /^compare\/(.+)\.\.\.(.+)$/.exec(rest))) {
      const [base, head] = [decodeURIComponent(m[1]!), decodeURIComponent(m[2]!)];
      const [b, h] = [await this.revParse(full, base), await this.revParse(full, head)];
      if (!b || !h) return notFound();
      const mergeBase = (await this.git(full, ['merge-base', b, h]).catch(() => '')).trim();
      const ahead = Number((await this.git(full, ['rev-list', '--count', `${b}..${h}`])).trim());
      const behind = Number((await this.git(full, ['rev-list', '--count', `${h}..${b}`])).trim());
      const status = ahead && behind ? 'diverged' : ahead ? 'ahead' : behind ? 'behind' : 'identical';
      const commits = (await this.git(full, ['rev-list', '--reverse', `${b}..${h}`])).split('\n').filter(Boolean).map((sha) => ({ sha }));
      // GitHub's file status vocabulary: added / removed / modified (renames are off here).
      const kinds = new Map((await this.git(full, ['diff', '--name-status', '--no-renames', b, h])).split('\n').filter(Boolean)
        .map((l) => { const [k, f] = l.split('\t'); return [f, k === 'A' ? 'added' : k === 'D' ? 'removed' : 'modified'] as const; }));
      const files = (await this.git(full, ['diff', '--numstat', '--no-renames', b, h])).split('\n').filter(Boolean).map((l) => {
        const [add, del, filename] = l.split('\t');
        return { filename, additions: Number(add) || 0, deletions: Number(del) || 0, status: kinds.get(filename!) ?? 'modified' };
      });
      return send(200, { status, ahead_by: ahead, behind_by: behind, total_commits: ahead, merge_base_commit: { sha: mergeBase }, commits, files });
    }
    if (rest === 'pulls') {
      const head = url.searchParams.get('head'); // `owner:branch`
      const state = url.searchParams.get('state') ?? 'open';
      const [headOwner, headBranch] = head ? [head.slice(0, head.indexOf(':')).toLowerCase(), head.slice(head.indexOf(':') + 1)] : [null, null];
      const list = (this.pulls.get(full) ?? []).filter((p) => (state === 'all' || p.state === state)
        && (!head || (headOwner === full.split('/')[0] && p.head.ref === headBranch)));
      return send(200, list.map((p) => ({ html_url: `https://github.com/${full}/pull/${p.number}`, ...p })));
    }
    if ((m = /^rules\/branches\/(.+)$/.exec(rest))) {
      return send(200, this.branchRules.get(`${full}#${decodeURIComponent(m[1]!)}`) ?? []);
    }
    if ((m = /^rulesets\/(\d+)$/.exec(rest))) {
      const rs = this.rulesets.get(`${full}#${m[1]}`);
      return rs ? send(200, rs) : notFound();
    }
    return notFound();
  }

  private bearer(req: http.IncomingMessage): string | null {
    const m = /^(?:Bearer|token) (\S+)$/i.exec(req.headers.authorization ?? '');
    return m ? m[1]! : null;
  }

  /** RS256 with the App's public key; iss = app id; iat/exp sane; at most 10 minutes (GitHub's limit). */
  private verifyJwt(jwt: string): boolean {
    const parts = jwt.split('.');
    if (parts.length !== 3) return false;
    try {
      const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString());
      const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString());
      if (header.alg !== 'RS256') return false;
      if (!verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), this.publicKey, Buffer.from(parts[2]!, 'base64url'))) return false;
      const now = Math.floor(this.now() / 1000);
      return String(claims.iss) === this.appId && Number.isInteger(claims.iat) && Number.isInteger(claims.exp)
        && claims.iat <= now + 60 && claims.exp > now && claims.exp - claims.iat <= 600;
    } catch {
      return false;
    }
  }

  private git(full: string, args: string[]): Promise<string> {
    if (!this.repoRoot) return Promise.reject(new Error('no repo root'));
    const gitDir = path.join(this.repoRoot, `${full}.git`);
    return new Promise((resolve, reject) => {
      execFile('git', [`--git-dir=${gitDir}`, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH!, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: this.repoRoot! } },
        (err, out) => (err ? reject(err) : resolve(out)));
    });
  }

  private async revParse(full: string, ref: string): Promise<string | null> {
    if (!/^[\w./-]+$/.test(ref) || ref.startsWith('-')) return null;
    return (await this.git(full, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).catch(() => '')).trim() || null;
  }
}
