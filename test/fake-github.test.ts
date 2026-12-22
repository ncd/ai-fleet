import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { FakeGitHub, signAppJwt, testAppKeys } from './support/fake-github.ts';
import { GitServer } from './support/git-server.ts';

// O8d-1: smoke tests for the fake GitHub API (test support for the Hub's read-only integration).
const APP_ID = '424242';
const UA = { 'user-agent': 'ai-fleet-test' };

describe('O8D-1 fake GitHub API', () => {
  let git: GitServer;
  let gh: FakeGitHub;
  let keys: ReturnType<typeof testAppKeys>;
  let seed: string;
  let tip: string;
  const get = (p: string, token?: string) => fetch(`${gh.url}${p}`, { headers: { ...UA, ...(token ? { authorization: `Bearer ${token}` } : {}) } });
  const token = async (inst = 7, body?: unknown) => {
    const r = await fetch(`${gh.url}/app/installations/${inst}/access_tokens`, { method: 'POST', headers: { ...UA, authorization: `Bearer ${signAppJwt(keys.privateKeyPem, APP_ID)}` }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() as any };
  };

  before(async () => {
    git = await GitServer.start();
    seed = git.createRepo('acme/app');
    tip = git.commit('acme/app', 'main', { 'b.txt': 'b\n' });
    git.commit('acme/app', 'fleet/x', { 'c.txt': 'c\n' }, 'change', 'main');
    git.createRepo('acme/other');
    keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: APP_ID, publicKey: keys.publicKey, repoRoot: git.root });
    gh.addInstallation(7, 'acme', ['acme/app', 'acme/lib']);
  });
  after(async () => {
    await gh.stop();
    await git.stop();
  });

  it('exchanges a valid App JWT for a scoped installation token; refuses bad JWTs and write permissions', async () => {
    const ok = await token();
    assert.equal(ok.status, 201);
    assert.match(ok.body.token, /^ghs_[A-Za-z0-9_-]{250}\.[A-Za-z0-9_-]{86}\.[A-Za-z0-9_-]{41}$/, "the format real GitHub issued in G2-ro");
    assert.ok(Date.parse(ok.body.expires_at) > Date.now());
    assert.equal(ok.body.permissions.contents, 'read');
    const other = testAppKeys();
    for (const jwt of [signAppJwt(other.privateKeyPem, APP_ID), signAppJwt(keys.privateKeyPem, '999'), signAppJwt(keys.privateKeyPem, APP_ID, Math.floor(Date.now() / 1000) - 3600),
      signAppJwt(keys.privateKeyPem, APP_ID, undefined, 3600), 'not.a.jwt']) {
      const r = await fetch(`${gh.url}/app/installations/7/access_tokens`, { method: 'POST', headers: { ...UA, authorization: `Bearer ${jwt}` } });
      assert.equal(r.status, 401);
    }
    assert.equal((await token(7, { permissions: { contents: 'write' } })).status, 422, 'the read-only App cannot get write');
    assert.equal((await token(99)).status, 404);
    assert.deepEqual(gh.tokenRequests.at(-1)?.body, { permissions: { contents: 'write' } });
    assert.ok(!JSON.stringify(gh.requests).includes(ok.body.token), 'raw tokens are never recorded');
  });

  it('answers repo endpoints from the real bare repos, only for repos in the installation', async () => {
    const t = (await token()).body.token;
    const repos = await (await get('/installation/repositories?per_page=1', t)).json() as any;
    assert.equal(repos.total_count, 2);
    assert.deepEqual(repos.repositories.map((r: any) => r.full_name), ['acme/app']);
    const page2 = await get('/installation/repositories?per_page=1&page=2', t);
    assert.deepEqual(((await page2.json()) as any).repositories.map((r: any) => r.full_name), ['acme/lib']);
    assert.match((await get('/installation/repositories?per_page=1', t)).headers.get('link') ?? '', /rel="next"/);

    const c = await (await get('/repos/acme/app/commits/main', t)).json() as any;
    assert.equal(c.sha, tip);
    assert.deepEqual(c.parents, [{ sha: seed }]);
    assert.equal(((await (await get(`/repos/acme/app/commits/${seed}`, t)).json()) as any).sha, seed);
    assert.equal((await get(`/repos/acme/app/commits/${'e'.repeat(40)}`, t)).status, 422);
    assert.equal((await get('/repos/acme/app/commits/nope', t)).status, 404);
    const ref = await (await get('/repos/acme/app/git/ref/heads/fleet/x', t)).json() as any;
    assert.equal(ref.ref, 'refs/heads/fleet/x');
    assert.match(ref.object.sha, /^[0-9a-f]{40}$/);
    const cmp = await (await get(`/repos/acme/app/compare/${seed}...fleet/x`, t)).json() as any;
    assert.equal(cmp.status, 'ahead');
    assert.equal(cmp.ahead_by, 2);
    assert.equal(cmp.merge_base_commit.sha, seed);
    assert.deepEqual(cmp.files.map((f: any) => f.filename).sort(), ['b.txt', 'c.txt']);
    assert.equal(((await (await get(`/repos/acme/app/compare/${tip}...${seed}`, t)).json()) as any).status, 'behind');
    // Not in the installation: hidden, like GitHub.
    assert.equal((await get('/repos/acme/other/commits/main', t)).status, 404);
  });

  it('serves PRs, check runs, branch rules and rulesets set by the test', async () => {
    const t = (await token()).body.token;
    gh.addPull('acme/app', { number: 5, state: 'open', title: 'x', head: { ref: 'fleet/x', sha: tip }, base: { ref: 'main' }, merged_at: null, merge_commit_sha: null });
    const prs = await (await get('/repos/acme/app/pulls?head=acme:fleet/x&state=all', t)).json() as any[];
    assert.deepEqual(prs.map((p) => p.number), [5]);
    assert.deepEqual(await (await get('/repos/acme/app/pulls?head=acme:other&state=all', t)).json(), []);
    gh.setCheckRuns('acme/app', tip, [{ name: 'ci', status: 'completed', conclusion: 'success' }]);
    const runs = await (await get(`/repos/acme/app/commits/${tip}/check-runs`, t)).json() as any;
    assert.equal(runs.check_runs[0].conclusion, 'success');
    gh.setBranchRules('acme/app', 'main', [{ type: 'pull_request', ruleset_id: 11 }, { type: 'non_fast_forward', ruleset_id: 11 }]);
    gh.setRuleset('acme/app', { id: 11, name: 'protect main', target: 'branch', enforcement: 'active', bypass_actors: [], conditions: { ref_name: { include: ['~DEFAULT_BRANCH'], exclude: [] } } });
    assert.deepEqual(((await (await get('/repos/acme/app/rules/branches/main', t)).json()) as any[]).map((r) => r.type), ['pull_request', 'non_fast_forward']);
    assert.equal(((await (await get('/repos/acme/app/rulesets/11', t)).json()) as any).enforcement, 'active');
    assert.equal((await get('/repos/acme/app/rulesets/12', t)).status, 404);
  });

  it('enforces token expiry, User-Agent and read-only methods', async () => {
    const t = (await token()).body.token;
    // fetch() always sends a User-Agent; a raw request does not.
    const noUa = await new Promise<number>((resolve) => {
      http.get(`${gh.url}/repos/acme/app/commits/main`, { headers: { authorization: `Bearer ${t}` } }, (r) => { r.resume(); resolve(r.statusCode!); });
    });
    assert.equal(noUa, 403, 'GitHub requires a User-Agent');
    assert.equal((await fetch(`${gh.url}/repos/acme/app/pulls`, { method: 'POST', headers: { ...UA, authorization: `Bearer ${t}` }, body: '{}' })).status, 403);
    assert.equal((await get('/repos/acme/app/commits/main')).status, 401);
    const real = gh.now;
    gh.now = () => real() + gh.tokenTtlMs + 1;
    try {
      assert.equal((await get('/repos/acme/app/commits/main', t)).status, 401, 'expired');
    } finally {
      gh.now = real;
    }
    gh.revokeTokens();
    assert.equal((await get('/repos/acme/app/commits/main', t)).status, 401, 'revoked');
  });

  it('injects 5xx, rate limits with Retry-After, malformed JSON and hangs, then recovers', async () => {
    const t = (await token()).body.token;
    gh.inject(/\/commits\/main$/, { status: 502 });
    assert.equal((await get('/repos/acme/app/commits/main', t)).status, 502);
    gh.inject(/\/commits\/main$/, { rateLimit: { retryAfterSec: 30 } });
    const rl = await get('/repos/acme/app/commits/main', t);
    assert.equal(rl.status, 403);
    assert.equal(rl.headers.get('retry-after'), '30');
    assert.equal(rl.headers.get('x-ratelimit-remaining'), '0');
    gh.inject(/\/commits\/main$/, { rateLimit: { retryAfterSec: 5, secondary: true } });
    assert.equal((await get('/repos/acme/app/commits/main', t)).status, 429);
    gh.inject(/\/commits\/main$/, { malformed: true });
    await assert.rejects((await get('/repos/acme/app/commits/main', t)).json());
    gh.inject(/\/commits\/main$/, { hang: true });
    await assert.rejects(fetch(`${gh.url}/repos/acme/app/commits/main`, { headers: { ...UA, authorization: `Bearer ${t}` }, signal: AbortSignal.timeout(300) }), /timeout|abort/i);
    assert.equal((await get('/repos/acme/app/commits/main', t)).status, 200, 'faults are one-shot by default');
    const statuses = gh.requests.filter((r) => r.path === '/repos/acme/app/commits/main').map((r) => r.status);
    assert.ok(statuses.includes(502) && statuses.includes(429) && statuses.includes(-1));
  });
});
