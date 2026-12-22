import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { guardedFetch, runProbe, type ProbeRequest } from '../scripts/g2ro-probe.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { GitServer } from './support/git-server.ts';

// G2RO-R2: the read-only probe, offline against the fake GitHub. Canary keys only.
const REPO = 'github.com/acme/app';
const rule = (type: string) => ({ type, ruleset_id: 1, ruleset_source_type: 'Repository', ruleset_source: 'acme/app' });

async function setup(opts: { repos?: string[]; ruleset?: boolean } = {}) {
  const git = await GitServer.start();
  git.createRepo('acme/app', { files: { 'README.md': '# app\n' } });
  const keys = testAppKeys();
  const gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
  gh.addInstallation(77, 'acme', opts.repos ?? ['acme/app']);
  if (opts.ruleset !== false) {
    gh.setBranchRules('acme/app', 'main', [rule('pull_request'), rule('non_fast_forward'), rule('deletion')]);
    gh.setRuleset('acme/app', { id: 1, name: 'main', target: 'branch', enforcement: 'active', bypass_actors: [] });
  }
  const root = mkdtempSync(path.join(tmpdir(), 'g2ro-probe-'));
  const dir = path.join(root, 'keys');
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  const keyFile = path.join(dir, 'app.pem');
  writeFileSync(keyFile, keys.privateKeyPem, { mode: 0o600 });
  const base = { repo: REPO, keyFile, appId: '5', installationId: '77', baseUrl: gh.url };
  const noKey = (text: string) => {
    for (const line of keys.privateKeyPem.split('\n').filter((l) => l.length >= 40 && !l.startsWith('-----'))) assert.ok(!text.includes(line), 'key material in the probe output');
  };
  const done = async () => { await gh.stop(); await git.stop(); rmSync(root, { recursive: true, force: true }); };
  return { gh, base, noKey, done, root, keyFile };
}

describe('G2RO-R2 read-only probe', () => {
  it('passes on a correctly set up read-only installation, with GET-only traffic and no secrets in the report', async () => {
    const s = await setup();
    try {
      const r = await runProbe(s.base);
      assert.equal(r.ok, true, JSON.stringify(r.checks, null, 2));
      assert.deepEqual(r.checks.map((c) => c.name), ['installation_repos (T3)', 'token_permissions (T2)', 'main_ref (T5 shape)', 'ruleset_shapes (T10)', 'ruleset_d23 (T10)',
        'compare_shape (T11)', 'commit_shape (T11)', 'pulls_shape (T11)', 'check_runs_shape (T11)', 'request_discipline (T16)']);
      assert.match(r.checks[1]!.detail, /administration:read,checks:read,contents:read,metadata:read,pull_requests:read,statuses:read; repository_selection=selected/);
      assert.deepEqual(r.requests.filter((x) => x.method !== 'GET').map((x) => x.path), ['/app/installations/77/access_tokens']);
      assert.ok(s.gh.requests.every((x) => x.method === 'GET' || x.path === '/app/installations/77/access_tokens'));
      assert.equal(r.rateLimitRemainingMin, 4999);
      const text = JSON.stringify(r);
      s.noKey(text);
      assert.doesNotMatch(text, /ghs_|Bearer|eyJ/, 'no token or JWT in the report');
    } finally {
      await s.done();
    }
  });

  it('fails when the installation covers more than the test repo, or main has no compliant ruleset', async () => {
    const wide = await setup({ repos: ['acme/app', 'acme/other'] });
    try {
      const r = await runProbe(wide.base);
      assert.equal(r.ok, false);
      assert.match(r.checks.find((c) => c.name.startsWith('installation_repos'))!.detail, /exactly github\.com\/acme\/app; it covers 2 repo\(s\) including it/);
    } finally {
      await wide.done();
    }
    const bare = await setup({ ruleset: false });
    try {
      const r = await runProbe(bare.base);
      const by = (n: string) => r.checks.find((c) => c.name.startsWith(n))!;
      assert.equal(by('ruleset_shapes').ok, false);
      assert.match(by('ruleset_d23').detail, /unverified: no_ruleset/);
      assert.equal(by('compare_shape').ok, true, 'other checks still run');
    } finally {
      await bare.done();
    }
  });

  it('flags a granted write permission as an abort, and an unexpected permission set as a failure', async () => {
    const s = await setup();
    try {
      // A GitHub that grants more than asked (it should not): the probe must notice.
      const tamper = (perms: Record<string, string>): typeof fetch => async (input, init) => {
        const res = await fetch(input, init);
        if (!/access_tokens$/.test(new URL(String(input)).pathname)) return res;
        const body = (await res.json()) as Record<string, unknown>;
        return new Response(JSON.stringify({ ...body, permissions: perms }), { status: res.status, headers: res.headers });
      };
      const w = await runProbe({ ...s.base, fetch: tamper({ metadata: 'read', contents: 'write' }) });
      assert.match(w.checks.find((c) => c.name.startsWith('token_permissions'))!.detail, /ABORT: a non-read permission was granted/);
      const fewer = await runProbe({ ...s.base, fetch: tamper({ metadata: 'read', contents: 'read' }) });
      assert.match(fewer.checks.find((c) => c.name.startsWith('token_permissions'))!.detail, /granted contents:read,metadata:read; expected /);
    } finally {
      await s.done();
    }
  });

  it('the guard refuses any write method and any other origin before sending', async () => {
    const log: ProbeRequest[] = [];
    let sent = 0;
    const inner: typeof fetch = async () => { sent++; return new Response('{}', { status: 200 }); };
    const f = guardedFetch('https://api.github.com', inner, log, { rate: [] });
    for (const [url, method] of [['https://api.github.com/repos/a/b/git/refs', 'POST'], ['https://api.github.com/repos/a/b', 'PATCH'], ['https://api.github.com/repos/a/b/git/refs/heads/x', 'DELETE'],
      ['https://api.github.com/repos/a/b/contents/x', 'PUT'], ['https://evil.example/app/installations/1/access_tokens', 'POST'], ['https://evil.example/repos/a/b', 'GET']] as const) {
      await assert.rejects(f(url, { method }), /probe guard: refused/, `${method} ${url}`);
    }
    assert.equal(sent, 0);
    await f('https://api.github.com/repos/a/b', { method: 'GET' });
    await f('https://api.github.com/app/installations/1/access_tokens', { method: 'POST' });
    assert.equal(sent, 2);
    assert.deepEqual(log.map((x) => x.method), ['GET', 'POST']);
  });

  it('the CLI refuses to run without a valid key configuration, and passes with one', async () => {
    const s = await setup();
    try {
      const run = (env: Record<string, string>, args: string[] = ['--repo', REPO]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/g2ro-probe.ts', ...args],
        { encoding: 'utf8', env: { PATH: process.env.PATH!, ...env }, timeout: 30_000 });
      const env = { FLEET_GITHUB_APP_KEY_FILE: s.keyFile, FLEET_GITHUB_APP_ID: '5', FLEET_GITHUB_INSTALLATION_ID: '77', FLEET_GITHUB_API_URL: s.gh.url };
      assert.equal(run({}).status, 2);
      chmodSync(s.keyFile, 0o644);
      const exposed = run(env);
      assert.equal(exposed.status, 2);
      assert.match(exposed.stderr, /refusing to run: .*chmod 600/);
      chmodSync(s.keyFile, 0o600);
      const out = path.join(s.root, 'evidence.json');
      // Async: the fake GitHub runs in this process, so a sync spawn would deadlock it.
      const ok = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/g2ro-probe.ts', '--repo', REPO, '--out', out], { env: { PATH: process.env.PATH!, ...env } });
        let stdout = '';
        let stderr = '';
        p.stdout.on('data', (b) => { stdout += b; });
        p.stderr.on('data', (b) => { stderr += b; });
        p.on('close', (status) => resolve({ status, stdout, stderr }));
      });
      assert.equal(ok.status, 0, ok.stdout + ok.stderr);
      assert.match(ok.stdout, /PASS · \d+ requests/);
      s.noKey(ok.stdout + ok.stderr + readFileSync(out, 'utf8'));
      assert.equal(statSync(out).mode & 0o777, 0o600);
    } finally {
      await s.done();
    }
  });
});
