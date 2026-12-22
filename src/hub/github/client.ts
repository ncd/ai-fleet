import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { normalizeRepo } from '../../shared/git.ts';

/**
 * O8d-2a: the Hub's read-only GitHub App client (D12, plan-o8 16.5).
 * - App JWT (RS256, 9 minutes) → installation token, held in memory only and refreshed 5 minutes
 *   before expiry. Only read permissions are ever requested.
 * - GET only. One request at a time per installation (a client is per installation).
 * - Typed errors; no key, JWT or token in any error, log or return value.
 * The private key comes from a KeyProvider; where it is stored is O8d-2b (owner decision DG-KEY).
 */

export type KeyProvider = () => string | Promise<string>;

export const READ_PERMISSIONS: Readonly<Record<string, 'read'>> = {
  metadata: 'read', contents: 'read', pull_requests: 'read', checks: 'read', statuses: 'read', administration: 'read',
};

export type GitHubErrorCode = 'not_found' | 'rate_limited' | 'auth' | 'forbidden' | 'unprocessable' | 'server' | 'malformed' | 'timeout' | 'network' | 'bad_request';

export class GitHubError extends Error {
  readonly code: GitHubErrorCode;
  readonly status: number | null;
  /** For `rate_limited`: when to try again (ms from now). */
  readonly retryAfterMs: number | null;
  constructor(code: GitHubErrorCode, message: string, status: number | null = null, retryAfterMs: number | null = null) {
    super(message);
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface GitHubClientOptions {
  appId: string;
  installationId: string;
  key: KeyProvider;
  /** Default `https://api.github.com`. */
  baseUrl?: string;
  now?: () => number;
  timeoutMs?: number;
  maxBodyBytes?: number;
  fetch?: typeof fetch;
}

export interface GitHubResponse<T> { data: T; status: number; link: string | null }

const API_VERSION = '2022-11-28';
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
export const TOKEN_FORMAT = /^[A-Za-z0-9_.-]{20,4096}$/;

export class GitHubClient {
  readonly appId: string;
  readonly installationId: string;
  private readonly key: KeyProvider;
  private readonly baseUrl: string;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly maxBodyBytes: number;
  private readonly fetchImpl: typeof fetch;
  private token: { value: string; expiresAt: number } | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(o: GitHubClientOptions) {
    if (!/^\d{1,20}$/.test(o.appId) || !/^\d{1,20}$/.test(o.installationId)) throw new GitHubError('bad_request', 'app and installation ids must be numeric');
    this.appId = o.appId;
    this.installationId = o.installationId;
    this.key = o.key;
    this.baseUrl = (o.baseUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    if (!/^https?:\/\/[^/?#]+$/.test(this.baseUrl)) throw new GitHubError('bad_request', 'invalid GitHub API base URL');
    this.now = o.now ?? Date.now;
    this.timeoutMs = o.timeoutMs ?? 15_000;
    this.maxBodyBytes = o.maxBodyBytes ?? 5 * 1024 * 1024;
    this.fetchImpl = o.fetch ?? fetch;
  }

  /** A GET on the installation's behalf, serialized with every other request of this client. */
  get<T>(path: string): Promise<GitHubResponse<T>> {
    const segments = path.split('?')[0]!.split('/').map((x) => { try { return decodeURIComponent(x); } catch { return '..'; } });
    if (!path.startsWith('/') || segments.some((x) => x === '..' || x === '.') || /[\s#]/.test(path)) return Promise.reject(new GitHubError('bad_request', 'invalid API path'));
    const run = this.queue.then(() => this.getNow<T>(path));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Forget the installation token (e.g. after a 401): the next request mints a new one. */
  dropToken(): void {
    this.token = null;
  }

  private async getNow<T>(path: string): Promise<GitHubResponse<T>> {
    const token = await this.installationToken();
    try {
      return await this.request<T>('GET', path, `Bearer ${token}`);
    } catch (err) {
      if (err instanceof GitHubError && err.code === 'auth') this.dropToken();
      throw err;
    }
  }

  private async installationToken(): Promise<string> {
    if (this.token && this.token.expiresAt - REFRESH_MARGIN_MS > this.now()) return this.token.value;
    const jwt = await this.appJwt();
    const res = await this.request<{ token?: unknown; expires_at?: unknown }>('POST', `/app/installations/${this.installationId}/access_tokens`, `Bearer ${jwt}`,
      JSON.stringify({ permissions: READ_PERMISSIONS }));
    const value = res.data.token;
    const expiresAt = Date.parse(String(res.data.expires_at));
    // G2RO-F1: real tokens are `ghs_` plus dot-separated base64url parts, 383 characters in 2026-12;
    // GitHub does not fix the length. Accept that alphabet only: nothing that could break a header.
    if (typeof value !== 'string' || !TOKEN_FORMAT.test(value) || !Number.isFinite(expiresAt)) throw new GitHubError('malformed', 'unexpected installation token response');
    this.token = { value, expiresAt };
    return value;
  }

  private async appJwt(): Promise<string> {
    let key: KeyObject;
    try {
      key = createPrivateKey(await this.key());
    } catch {
      throw new GitHubError('auth', 'the GitHub App private key could not be loaded');
    }
    const now = Math.floor(this.now() / 1000);
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const body = `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc({ iat: now - 60, exp: now + 540, iss: this.appId })}`;
    return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
  }

  private async request<T>(method: 'GET' | 'POST', path: string, authorization: string, body?: string): Promise<GitHubResponse<T>> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION, 'user-agent': 'ai-fleet-hub',
          authorization, ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body, redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const name = (err as Error)?.name;
      throw name === 'TimeoutError' || name === 'AbortError' ? new GitHubError('timeout', `GitHub ${method} timed out`) : new GitHubError('network', `GitHub ${method} failed to connect`);
    }
    const text = await this.readBody(res);
    if (res.status >= 200 && res.status < 300) {
      try {
        return { data: (text ? JSON.parse(text) : null) as T, status: res.status, link: res.headers.get('link') };
      } catch {
        throw new GitHubError('malformed', 'GitHub returned invalid JSON', res.status);
      }
    }
    throw this.errorFor(res);
  }

  private async readBody(res: Response): Promise<string> {
    const reader = res.body?.getReader();
    if (!reader) return '';
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > this.maxBodyBytes) {
          await reader.cancel();
          throw new GitHubError('malformed', 'GitHub response too large', res.status);
        }
        chunks.push(value);
      }
    } catch (err) {
      if (err instanceof GitHubError) throw err;
      const name = (err as Error)?.name;
      throw name === 'TimeoutError' || name === 'AbortError' ? new GitHubError('timeout', 'GitHub response timed out') : new GitHubError('network', 'GitHub response interrupted');
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  private errorFor(res: Response): GitHubError {
    const s = res.status;
    const retryAfter = Number(res.headers.get('retry-after'));
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    const limited = s === 429 || (s === 403 && (res.headers.get('x-ratelimit-remaining') === '0' || Number.isFinite(retryAfter) && retryAfter > 0));
    if (limited) {
      const ms = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : Number.isFinite(reset) && reset > 0 ? Math.max(0, reset * 1000 - this.now()) : 60_000;
      return new GitHubError('rate_limited', 'GitHub rate limit', s, ms);
    }
    if (s === 401) return new GitHubError('auth', 'GitHub refused the App credentials', s);
    if (s === 403) return new GitHubError('forbidden', 'GitHub refused the request (permission)', s);
    if (s === 404) return new GitHubError('not_found', 'not found on GitHub', s);
    if (s === 422) return new GitHubError('unprocessable', 'GitHub could not process the request', s);
    if (s >= 500) return new GitHubError('server', `GitHub server error ${s}`, s);
    return new GitHubError('bad_request', `GitHub returned ${s}`, s);
  }
}

/** `/repos/<owner>/<name>/<…segments>` for a canonical repo id; every segment is encoded. */
export function repoPath(repo: string, ...segments: string[]): string {
  const id = normalizeRepo(repo);
  if (!id) throw new GitHubError('bad_request', 'invalid repo id');
  const [, owner, name] = id.split('/');
  return `/repos/${owner}/${name}${segments.map((x) => `/${x.split('/').map(encodeURIComponent).join('/')}`).join('')}`;
}
