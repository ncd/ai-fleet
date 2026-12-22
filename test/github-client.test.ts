import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { GitHubClient, GitHubError, READ_PERMISSIONS, repoPath } from '../src/hub/github/client.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { GitServer } from './support/git-server.ts';

// O8d-2a: the Hub's read-only GitHub App client, against the fake GitHub API only.
const APP_ID = '31337';

describe('O8D-2a GitHub client and App auth', () => {
  let git: GitServer;
  let gh: FakeGitHub;
  let keys: ReturnType<typeof testAppKeys>;
  let seed: string;
  let clock = Date.now();
  const client = (over: Partial<ConstructorParameters<typeof GitHubClient>[0]> = {}) =>
    new GitHubClient({ appId: APP_ID, installationId: '7', key: () => keys.privateKeyPem, baseUrl: gh.url, now: () => clock, timeoutMs: 5000, ...over });
  // T-5: 500 ms was too tight under full-suite load (the fake runs `git` per request); only the hang case needs it.
  const code = (c: string) => (e: unknown) => e instanceof GitHubError && e.code === c;

  before(async () => {
    git = await GitServer.start();
    seed = git.createRepo('acme/app');
    keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: APP_ID, publicKey: keys.publicKey, repoRoot: git.root });
    gh.now = () => clock;
    gh.addInstallation(7, 'acme', ['acme/app']);
  });
  after(async () => {
    await gh.stop();
    await git.stop();
  });

  it('mints an installation token with read permissions only, reuses it, and refreshes it before expiry', async () => {
    const c = client();
    const before = gh.tokenRequests.length;
    assert.equal((await c.get<any>(repoPath('github.com/acme/app', 'commits', 'main'))).data.sha, seed);
    await c.get(repoPath('github.com/acme/app', 'commits', seed));
    assert.equal(gh.tokenRequests.length, before + 1, 'one token for both requests');
    assert.deepEqual(gh.tokenRequests.at(-1)!.body, { permissions: READ_PERMISSIONS });
    assert.ok(Object.values(READ_PERMISSIONS).every((p) => p === 'read'));
    clock += gh.tokenTtlMs - 4 * 60 * 1000; // inside the 5-minute margin
    await c.get(repoPath('github.com/acme/app', 'commits', 'main'));
    assert.equal(gh.tokenRequests.length, before + 2, 'refreshed before expiry');
    assert.ok(gh.requests.filter((r) => r.path.startsWith('/repos/')).every((r) => r.auth === 'token' && r.status === 200));
  });

  it('maps GitHub failures to typed errors and recovers from a revoked token', async () => {
    const c = client();
    await assert.rejects(c.get(repoPath('github.com/acme/app', 'commits', 'nope')), code('not_found'));
    await assert.rejects(c.get(repoPath('github.com/acme/app', 'commits', 'f'.repeat(40))), code('unprocessable'));
    await assert.rejects(c.get(repoPath('github.com/acme/other', 'commits', 'main')), code('not_found'), 'outside the installation');
    gh.inject(/commits\/main$/, { status: 503 });
    await assert.rejects(c.get(repoPath('github.com/acme/app', 'commits', 'main')), code('server'));
    gh.inject(/commits\/main$/, { rateLimit: { retryAfterSec: 42 } });
    await assert.rejects(c.get(repoPath('github.com/acme/app', 'commits', 'main')), (e: unknown) => e instanceof GitHubError && e.code === 'rate_limited' && e.retryAfterMs === 42_000);
    gh.inject(/commits\/main$/, { rateLimit: { retryAfterSec: 3, secondary: true } });
    await assert.rejects(c.get(repoPath('github.com/acme/app', 'commits', 'main')), (e: unknown) => e instanceof GitHubError && e.code === 'rate_limited' && e.status === 429);
    gh.inject(/commits\/main$/, { malformed: true });
    await assert.rejects(c.get(repoPath('github.com/acme/app', 'commits', 'main')), code('malformed'));
    gh.inject(/commits\/main$/, { hang: true });
    await assert.rejects(client({ timeoutMs: 500 }).get(repoPath('github.com/acme/app', 'commits', 'main')), code('timeout'));
    // A revoked token: one auth error, then a fresh token works.
    gh.revokeTokens();
    await assert.rejects(c.get(repoPath('github.com/acme/app', 'commits', 'main')), code('auth'));
    assert.equal((await c.get<any>(repoPath('github.com/acme/app', 'commits', 'main'))).data.sha, seed);
    // Bounded bodies.
    await assert.rejects(client({ maxBodyBytes: 10 }).get(repoPath('github.com/acme/app', 'commits', 'main')), code('malformed'));
    await assert.rejects(client({ baseUrl: 'http://127.0.0.1:9' }).get('/installation/repositories'), code('network'));
  });

  it('accepts GitHub\'s current installation-token format and refuses anything header-unsafe (G2RO-F1)', async () => {
    const { TOKEN_FORMAT } = await import('../src/hub/github/client.ts');
    // The shape seen on real GitHub in G2-ro: 383 chars with dots. The fake issues the same.
    assert.ok(TOKEN_FORMAT.test(`ghs_${'a'.repeat(250)}.${'B_-'.repeat(28)}xx.${'9'.repeat(41)}`));
    assert.ok(TOKEN_FORMAT.test(`ghs_${'x'.repeat(36)}`), 'the older format still passes');
    for (const bad of ['ghs_short', `ghs_${'a'.repeat(30)} x`, `ghs_${'a'.repeat(30)}\r\nX-Evil: 1`, `ghs_${'a'.repeat(30)}:`, 'ghs_' + 'a'.repeat(4093)]) {
      assert.equal(TOKEN_FORMAT.test(bad), false, JSON.stringify(bad.slice(0, 40)));
    }
    assert.equal((await client().get<any>(repoPath('github.com/acme/app', 'commits', 'main'))).status, 200);
    assert.ok(gh.tokenRequests.length > 0);
    // A token GitHub would never send is refused before any use.
    const tampered = client({ fetch: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const res = await fetch(input, init);
      if (!/access_tokens$/.test(new URL(String(input)).pathname)) return res;
      const body = (await res.json()) as Record<string, unknown>;
      return new Response(JSON.stringify({ ...body, token: 'ghs_abc def ghi jkl mno pqr' }), { status: res.status, headers: res.headers });
    }) as typeof fetch });
    await assert.rejects(tampered.get('/installation/repositories'), code('malformed'));
  });

  it('never leaks the key, the JWT or a token through errors', async () => {
    const wrong = testAppKeys();
    const errs: GitHubError[] = [];
    for (const c of [client({ key: () => wrong.privateKeyPem }), client({ key: () => 'not a pem CANARY-KEY-TEXT' }), client({ appId: '999' })]) {
      await c.get('/installation/repositories').catch((e) => errs.push(e));
    }
    assert.deepEqual(errs.map((e) => e.code), ['auth', 'auth', 'auth']);
    for (const e of errs) {
      const text = `${e.message} ${e.stack} ${JSON.stringify(e)}`;
      assert.ok(!text.includes('CANARY-KEY-TEXT') && !text.includes('PRIVATE KEY') && !/eyJ[\w-]+\.[\w-]+\./.test(text) && !/ghs_/.test(text));
    }
  });

  it('serializes requests per installation and refuses unsafe paths and ids', async () => {
    const c = client();
    let inFlight = 0;
    let max = 0;
    const realFetch = fetch;
    const counting = client({ fetch: (async (...a: Parameters<typeof fetch>) => { inFlight++; max = Math.max(max, inFlight); try { return await realFetch(...a); } finally { inFlight--; } }) as typeof fetch });
    await Promise.all(Array.from({ length: 5 }, () => counting.get(repoPath('github.com/acme/app', 'commits', 'main'))));
    assert.equal(max, 1);
    for (const p of ['repos/x', '/repos/../app', '/repos/%2e%2e/app', '/repos/./x', '/repos/a b', '/x#y']) await assert.rejects(c.get(p), code('bad_request'), p);
    assert.throws(() => repoPath('https://github.com/acme/app'), code('bad_request'));
    assert.equal(repoPath('github.com/Acme/App', 'git/ref/heads', 'fleet/x y'), '/repos/acme/app/git/ref/heads/fleet/x%20y');
    assert.equal(repoPath('github.com/acme/app', 'compare', `${'a'.repeat(40)}...${'b'.repeat(40)}`), `/repos/acme/app/compare/${'a'.repeat(40)}...${'b'.repeat(40)}`);
    assert.throws(() => client({ appId: 'abc' }), code('bad_request'));
    assert.throws(() => client({ baseUrl: 'https://api.github.com/x' }), code('bad_request'));
  });
});
