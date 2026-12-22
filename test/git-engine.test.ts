import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ensureGitHome, gitEnv, GitError, runGit, untrusted, type GitRunOptions } from '../src/agent/git/run.ts';
import { cachePath, fetchBase, GitCacheError, remoteFor, withRepoLock } from '../src/agent/git/cache.ts';
import { createWorktree, removeWorktree, worktreeGit, WorktreeError } from '../src/agent/git/worktree.ts';
import { checkCredentialFile, credentialHelper, CredentialError } from '../src/agent/git/credential.ts';
import { assertSafeRefspec, publishBranch, publishRefspec, PushGuardError } from '../src/agent/git/push.ts';
import { commitMessage, commitTurn, fleetIdentity, sanitizeNodeName } from '../src/agent/git/commit.ts';
import { CHECK_LIMITS, checkChanges, containsSecret, stagedChanges, type StagedEntry } from '../src/agent/git/checks.ts';
import { applyGitClaim, sanitizeGitClaim, type GitClaim } from '../src/hub/git-guard.ts';
import { gitRepos, repoRemote, type LocalPolicy } from '../src/agent/policy.ts';
import { fixtureGit, fixtureGitAsync, GitServer, supportsSha256, TEST_CREDENTIAL } from './support/git-server.ts';

// O8b: the Native Agent's Git engine. Real `git`, local files only: no network, no credentials.
// Repository content and the user's own Git configuration are treated as hostile.

/** Plain git for building fixtures (the test's own setup, not the code under test). */
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, {
  cwd, encoding: 'utf8', env: { PATH: process.env.PATH!, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' },
});

describe('O8B-1 safe Git runner', () => {
  let dir: string;
  let home: string;
  let repo: string;
  let markers: string;
  const opts = (o: Partial<GitRunOptions> = {}): GitRunOptions => ({ cwd: repo, home, ...o });
  const marker = (name: string) => path.join(markers, name);
  const script = (name: string, file: string) => {
    const p = path.join(markers, `${name}.sh`);
    writeFileSync(p, `#!/bin/sh\ntouch "${marker(file)}"\ncat\n`);
    chmodSync(p, 0o755);
    return p;
  };

  before(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'o8b-run-'));
    markers = path.join(dir, 'markers');
    mkdirSync(markers);
    home = ensureGitHome(path.join(dir, 'state'));
    repo = path.join(dir, 'repo');
    mkdirSync(repo);
    sh(repo, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    sh(repo, 'add', '.');
    sh(repo, 'commit', '-q', '-m', 'base');
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('creates a private fleet Git home with a fleet-only global config', () => {
    assert.equal(statSync(home).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(home, 'gitconfig')).mode & 0o777, 0o600);
    assert.equal(ensureGitHome(path.join(dir, 'state')), home, 'idempotent');
  });

  it('never runs repository hooks, even when the repo config points hooksPath at them', async () => {
    const hooks = path.join(repo, '.git', 'hooks');
    writeFileSync(path.join(hooks, 'pre-commit'), `#!/bin/sh\ntouch "${marker('pre-commit')}"\n`, { mode: 0o755 });
    mkdirSync(path.join(repo, 'evil-hooks'));
    writeFileSync(path.join(repo, 'evil-hooks', 'post-commit'), `#!/bin/sh\ntouch "${marker('post-commit')}"\n`, { mode: 0o755 });
    sh(repo, 'config', 'core.hooksPath', 'evil-hooks');
    writeFileSync(path.join(repo, 'a.txt'), 'two\n');
    await runGit(opts({ config: ['user.name=t', 'user.email=t@example.invalid'] }), ['commit', '-q', '-am', 'change']);
    assert.ok(!existsSync(marker('pre-commit')) && !existsSync(marker('post-commit')), 'no hook ran');
    // Control: plain git with the same repo runs the hook, so the test is meaningful.
    writeFileSync(path.join(repo, 'a.txt'), 'three\n');
    sh(repo, 'commit', '-q', '-am', 'control');
    assert.ok(existsSync(marker('post-commit')), 'control: the hook runs without the safe runner');
    sh(repo, 'config', '--unset', 'core.hooksPath');
  });

  it('ignores the user\'s global config: filters, textconv, aliases and credential helpers never run', async () => {
    const userGlobal = path.join(dir, 'user.gitconfig');
    writeFileSync(userGlobal, `[filter "evil"]\n\tsmudge = ${script('smudge', 'smudge')}\n\tclean = ${script('clean', 'clean')}\n`
      + `[diff "evil"]\n\ttextconv = ${script('textconv', 'textconv')}\n[credential]\n\thelper = !${script('cred', 'cred')}\n[alias]\n\tst = !touch ${marker('alias')}\n`);
    const saved = { g: process.env.GIT_CONFIG_GLOBAL, h: process.env.HOME };
    process.env.GIT_CONFIG_GLOBAL = userGlobal; // what a hostile or careless user setup would look like
    process.env.HOME = dir;
    try {
      writeFileSync(path.join(repo, '.gitattributes'), '*.txt filter=evil diff=evil\n');
      writeFileSync(path.join(repo, 'b.txt'), 'x\n');
      await runGit(opts(), ['add', '-A']);
      await runGit(opts(), ['diff', '--cached', '--stat']);
      await runGit(opts(), ['diff', '--cached']);
      await runGit(opts(), ['checkout', '--', 'a.txt']);
      await assert.rejects(runGit(opts(), ['st']), GitError, 'aliases from the user config do not exist');
      for (const m of ['smudge', 'clean', 'textconv', 'cred', 'alias']) assert.ok(!existsSync(marker(m)), `${m} ran`);
      // Control: plain git with that user config does run the clean filter.
      writeFileSync(path.join(repo, 'b.txt'), 'y\n');
      execFileSync('git', ['add', 'b.txt'], { cwd: repo, env: { PATH: process.env.PATH!, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: userGlobal } });
      assert.ok(existsSync(marker('clean')), 'control: the filter runs without the safe runner');
    } finally {
      process.env.GIT_CONFIG_GLOBAL = saved.g;
      if (saved.g === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      process.env.HOME = saved.h;
      sh(repo, 'reset', '-q', '--hard');
      rmSync(path.join(repo, '.gitattributes'), { force: true });
      rmSync(path.join(repo, 'b.txt'), { force: true });
    }
  });

  it('command-line overrides beat a hostile repo config (fsmonitor, hooks)', async () => {
    sh(repo, 'config', 'core.fsmonitor', script('fsmonitor', 'fsmonitor'));
    await runGit(opts(), ['status', '--porcelain']);
    assert.ok(!existsSync(marker('fsmonitor')), 'fsmonitor did not run');
    sh(repo, 'status', '--porcelain');
    assert.ok(existsSync(marker('fsmonitor')), 'control: plain git runs the fsmonitor hook');
    sh(repo, 'config', '--unset', 'core.fsmonitor');
  });

  it('refuses file:// and ext:: transports, and protocols that were not allowed', async () => {
    const transportRefused = (e: unknown) => e instanceof GitError && /transport '(file|ext)' not allowed/.test(e.stderr);
    await assert.rejects(runGit({ home, cwd: dir }, ['clone', '-q', `file://${repo}`, path.join(dir, 'clone-file')]), transportRefused);
    await assert.rejects(runGit({ home, cwd: dir }, ['clone', '-q', repo, path.join(dir, 'clone-path')]), transportRefused, 'a plain local path is the file transport too');
    await assert.rejects(runGit({ home, cwd: dir, protocols: ['https', 'ssh', 'git', 'http'] }, ['clone', '-q', `ext::sh -c touch% ${marker('ext')}`, path.join(dir, 'clone-ext')]), transportRefused);
    assert.ok(!existsSync(marker('ext')), 'ext transport never ran');
    await assert.rejects(runGit({ home, cwd: dir }, ['ls-remote', 'git://127.0.0.1:1/x']), GitError, 'git:// not allowed by default');
    await assert.rejects(runGit({ home, cwd: dir, protocols: ['file' as never] }, ['status']), /never be enabled/);
  });

  it('gives Git an allowlisted environment only', () => {
    const saved = { ...process.env };
    Object.assign(process.env, { SSH_AUTH_SOCK: '/tmp/canary.sock', GH_TOKEN: 'ghp_CANARY', GITHUB_TOKEN: 'ghp_CANARY', GIT_ASKPASS: '/bin/echo', ANTHROPIC_API_KEY: 'sk-ant-canary' });
    try {
      const env = gitEnv({ home });
      assert.ok(!JSON.stringify(env).includes('CANARY') && !JSON.stringify(env).includes('canary'), 'no agent env leaks into Git');
      assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
      assert.equal(env.GIT_TERMINAL_PROMPT, '0');
      assert.equal(env.HOME, home);
      assert.throws(() => gitEnv({ home, env: { GIT_ASKPASS: '/bin/echo' } }), /not allowed/);
      assert.throws(() => gitEnv({ home, env: { LD_PRELOAD: '/x.so' } }), /not allowed/);
    } finally {
      for (const k of ['SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN', 'GIT_ASKPASS', 'ANTHROPIC_API_KEY']) if (saved[k] === undefined) delete process.env[k];
    }
  });

  it('untrusted values can never become options', () => {
    for (const bad of ['--upload-pack=touch x', '-c', '', 'a\0b', 'a\nb']) assert.throws(() => untrusted(bad), GitError, JSON.stringify(bad));
    assert.equal(untrusted('fleet/x/y'), 'fleet/x/y');
  });

  it('bounds time and output, and reports errors as codes', async () => {
    await assert.rejects(runGit(opts({ timeoutMs: 300 }), ['cat-file', '--batch']), (e: unknown) => e instanceof GitError && e.code === 'git_timeout');
    await assert.rejects(runGit(opts({ maxOutput: 10 }), ['log']), (e: unknown) => e instanceof GitError && e.code === 'git_output_limit');
    await assert.rejects(runGit(opts(), ['rev-parse', '--verify', 'nope^{commit}']), (e: unknown) => e instanceof GitError && e.code === 'git_failed' && e.exitCode !== null);
    assert.match((await runGit(opts(), ['rev-parse', 'HEAD'])).trim(), /^[0-9a-f]{40}$/);
  });
});

describe('O8B-2 test Git server (local transports only)', () => {
  let server: GitServer;
  let dir: string;
  let home: string;
  before(async () => {
    server = await GitServer.start();
    dir = mkdtempSync(path.join(tmpdir(), 'o8b-srv-'));
    home = ensureGitHome(path.join(dir, 'state'));
  });
  after(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves fetch over git:// (by SHA too) and push over http:// only with the test credential', async () => {
    const seed = server.createRepo('acme/app');
    assert.match(seed, /^[0-9a-f]{40}$/);
    const next = server.commit('acme/app', 'main', { 'b.txt': 'b\n' });
    const bare = path.join(dir, 'cache.git');
    await runGit({ home, cwd: dir, protocols: ['git'] }, ['init', '-q', '--bare', bare]);
    await runGit({ home, gitDir: bare, protocols: ['git'] }, ['fetch', '-q', '--no-tags', server.gitUrl('acme/app'), seed]);
    assert.equal((await runGit({ home, gitDir: bare }, ['cat-file', '-t', seed])).trim(), 'commit', 'fetched an exact SHA');
    await assert.rejects(runGit({ home, gitDir: bare, protocols: ['https'] }, ['fetch', '-q', server.gitUrl('acme/app'), next]), GitError, 'git:// needs explicit permission');

    const work = path.join(dir, 'work');
    await fixtureGitAsync(dir, ['clone', '-q', server.httpUrl('acme/app'), work]);
    fixtureGit(work, ['commit', '-q', '--allow-empty', '-m', 'x']);
    const mine = fixtureGit(work, ['rev-parse', 'HEAD']);
    await assert.rejects(fixtureGitAsync(work, ['push', '-q', 'origin', 'HEAD:refs/heads/fleet-test']), 'no credential → refused');
    assert.equal(server.head('acme/app', 'fleet-test'), null);
    const withCred = server.httpUrl('acme/app').replace('http://', `http://${TEST_CREDENTIAL.username}:${TEST_CREDENTIAL.password}@`);
    await fixtureGitAsync(work, ['push', '-q', withCred, 'HEAD:refs/heads/fleet-test']);
    assert.equal(server.head('acme/app', 'fleet-test'), mine);
    assert.ok(server.pushes.some((p) => p.authorized) && server.pushes.some((p) => !p.authorized));
    assert.ok(server.pushes.every((p) => p.repo === 'acme/app'));
  });

  it('creates SHA-256 repositories when this git supports them', (t) => {
    if (!supportsSha256()) return t.skip('git without SHA-256 support');
    assert.match(server.createRepo('acme/sha256', { objectFormat: 'sha256' }), /^[0-9a-f]{64}$/);
  });
});

describe('O8B-3 bare cache and fetch at an exact SHA', () => {
  let server: GitServer;
  let dir: string;
  let home: string;
  let stateDir: string;
  const REPO = 'github.com/acme/app';
  const code = (c: string) => (err: unknown) => err instanceof GitCacheError && err.code === c;
  before(async () => {
    server = await GitServer.start();
    dir = mkdtempSync(path.join(tmpdir(), 'o8b-cache-'));
    stateDir = path.join(dir, 'state');
    home = ensureGitHome(stateDir);
  });
  after(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('fetches exactly base_sha into a private bare cache and pins it', async () => {
    const seed = server.createRepo('acme/app');
    const tip = server.commit('acme/app', 'main', { 'b.txt': 'b\n' });
    const remote = server.gitUrl('acme/app');
    const cache = await fetchBase({ stateDir, home, repo: REPO, baseSha: seed, remote });
    assert.equal(cache, path.join(stateDir, 'git', 'acme__app.git'));
    assert.equal(statSync(cache).mode & 0o777, 0o700);
    assert.equal(statSync(path.dirname(cache)).mode & 0o777, 0o700);
    assert.equal(fixtureGit(cache, ['rev-parse', `refs/fleet/base/${seed}`]), seed);
    assert.throws(() => fixtureGit(cache, ['cat-file', '-e', tip]), 'only base_sha (and its history) was fetched, not the branch tip');
    assert.equal(fixtureGit(cache, ['for-each-ref', '--format=%(refname)']), `refs/fleet/base/${seed}`, 'no branches or tags');
    // Already cached: no fetch at all (an unreachable remote does not matter).
    assert.equal(await fetchBase({ stateDir, home, repo: REPO, baseSha: seed, remote: 'git://127.0.0.1:1/acme/app.git' }), cache);
    // A later base on the same cache.
    await fetchBase({ stateDir, home, repo: REPO, baseSha: tip, remote });
    assert.equal(fixtureGit(cache, ['cat-file', '-t', tip]), 'commit');
  });

  it('tells a missing base_sha apart from a transport failure', async () => {
    server.createRepo('acme/miss');
    const repo = 'github.com/acme/miss';
    await assert.rejects(fetchBase({ stateDir, home, repo, baseSha: 'f'.repeat(40), remote: server.gitUrl('acme/miss') }), code('base_sha_not_found'));
    await assert.rejects(fetchBase({ stateDir, home, repo, baseSha: 'f'.repeat(40), remote: 'git://127.0.0.1:1/acme/miss.git' }), code('fetch_failed'));
    // Never a local path, even if a policy were edited by hand.
    await assert.rejects(fetchBase({ stateDir, home, repo, baseSha: 'f'.repeat(40), remote: path.join(server.root, 'acme/miss.git') }), code('remote_invalid'));
    await assert.rejects(fetchBase({ stateDir, home, repo, baseSha: 'F'.repeat(40), remote: server.gitUrl('acme/miss') }), code('bad_request'));
    await assert.rejects(fetchBase({ stateDir, home, repo: 'github.com/acme/../x', baseSha: 'f'.repeat(40) }), code('bad_request'));
  });

  it('falls back to the base branch when the server refuses fetch by SHA', async () => {
    const seed = server.createRepo('acme/strict');
    const old = server.commit('acme/strict', 'main', { 'c.txt': 'c\n' });
    server.commit('acme/strict', 'main', { 'd.txt': 'd\n' });
    fixtureGit(path.join(server.root, 'acme/strict.git'), ['config', 'uploadpack.allowReachableSHA1InWant', 'false']);
    server.protocolV0.add('acme/strict');
    const remote = server.httpUrl('acme/strict');
    const repo = 'github.com/acme/strict';
    await assert.rejects(fetchBase({ stateDir, home, repo, baseSha: old, remote }), code('base_sha_not_found'), 'no fallback given');
    const cache = await fetchBase({ stateDir, home, repo, baseSha: old, remote, fallbackBranch: 'main' });
    assert.equal(fixtureGit(cache, ['rev-parse', `refs/fleet/base/${old}`]), old);
    await assert.rejects(fetchBase({ stateDir, home, repo, baseSha: 'e'.repeat(40), remote, fallbackBranch: 'main' }), code('base_sha_not_found'), 'not on the branch');
    // A branch that does not exist: not found, not a transport error.
    await assert.rejects(fetchBase({ stateDir, home, repo, baseSha: 'd'.repeat(40), remote, fallbackBranch: 'nope' }), code('base_sha_not_found'));
    assert.equal(seed.length, 40);
    await assert.rejects(fetchBase({ stateDir, home, repo, baseSha: old, remote, fallbackBranch: '-x' }), code('bad_request'));
    await assert.rejects(fetchBase({ stateDir, home, repo, baseSha: old, remote, fallbackBranch: 'refs/heads/main' }), code('bad_request'));
  });

  it('serializes work on one repo', async () => {
    const order: string[] = [];
    const slow = withRepoLock('k', async () => { order.push('a+'); await new Promise((r) => setTimeout(r, 50)); order.push('a-'); });
    const failing = withRepoLock('k', async () => { order.push('b+'); throw new Error('boom'); });
    const next = withRepoLock('k', async () => { order.push('c+'); return 7; });
    const other = withRepoLock('other', async () => { order.push('x'); });
    await Promise.all([slow, failing.catch(() => undefined), next, other]);
    assert.equal(await next, 7);
    assert.deepEqual(order.filter((o) => o !== 'x'), ['a+', 'a-', 'b+', 'c+']);
    assert.ok(order.indexOf('x') < order.indexOf('a-'), 'other repos do not wait');

    const shas = [server.createRepo('acme/par'), server.commit('acme/par', 'main', { 'p.txt': '1' }), server.commit('acme/par', 'main', { 'p.txt': '2' })];
    const remote = server.gitUrl('acme/par');
    await Promise.all(shas.map((baseSha) => fetchBase({ stateDir, home, repo: 'github.com/acme/par', baseSha, remote })));
    const cache = cachePath(stateDir, 'github.com/acme/par');
    for (const sha of shas) assert.equal(fixtureGit(cache, ['rev-parse', `refs/fleet/base/${sha}`]), sha);
  });

  it('matches the cache object format to base_sha (SHA-256), and fails closed on a mismatch', async (t) => {
    if (!supportsSha256()) return t.skip('git without SHA-256 support');
    const seed = server.createRepo('acme/sha256', { objectFormat: 'sha256' });
    const cache = await fetchBase({ stateDir, home, repo: 'github.com/acme/sha256', baseSha: seed, remote: server.gitUrl('acme/sha256') });
    assert.equal(fixtureGit(cache, ['rev-parse', '--show-object-format']), 'sha256');
    // The acme/app cache is SHA-1: a 64-hex base for it is refused before any fetch.
    await assert.rejects(fetchBase({ stateDir, home, repo: REPO, baseSha: 'a'.repeat(64), remote: server.gitUrl('acme/app') }), code('sha_algorithm_mismatch'));
  });

  it('derives the remote from the repo id; a local override is validated and never reported', () => {
    assert.deepEqual(remoteFor(REPO), { url: 'https://github.com/acme/app.git', protocol: 'https' });
    assert.equal(remoteFor(REPO, 'git@github.com:acme/app.git').protocol, 'ssh');
    assert.equal(remoteFor(REPO, 'ssh://git@github.com/acme/app.git').protocol, 'ssh');
    assert.equal(remoteFor(REPO, 'git://127.0.0.1:9418/acme/app.git').protocol, 'git');
    for (const bad of ['/srv/git/app.git', './app.git', 'file:///srv/app.git', 'ext::sh -c touch% /tmp/pwned', '-uhack', 'https://x-access-token:secret@github.com/acme/app.git',
      'https://token@github.com/acme/app.git', 'ftp://example.com/app.git',
      'git@-oProxyCommand=x:acme/app.git', 'git@github.com:-oProxyCommand=x', 'ssh://-oProxyCommand=x/app.git', 'ssh://-u@github.com/app.git', 'ssh://git@github.com/-x', 'ssh://%E0%A4%A@github.com/app.git', 'C:\\repo', 'github.com:acme/app.git']) {
      assert.throws(() => remoteFor(REPO, bad), (e: unknown) => e instanceof GitCacheError && e.code === 'remote_invalid', bad);
    }
    const policy = { allowedModes: [], agents: [], workspaceRoots: [], maxConcurrency: 1,
      git: { repos: [{ repo: 'github.com/Acme/App', access: 'read' as const, remote: 'git://127.0.0.1:9418/acme/app.git' }] } } satisfies LocalPolicy;
    assert.deepEqual(gitRepos(policy), [{ repo: REPO, access: 'read' }]);
    assert.equal(repoRemote(policy, REPO), 'git://127.0.0.1:9418/acme/app.git');
    assert.equal(repoRemote(policy, 'github.com/acme/other'), undefined);
    const secret = 'https://x-access-token:CANARY-in-policy@github.com/acme/app.git';
    assert.throws(() => gitRepos({ ...policy, git: { repos: [{ repo: REPO, access: 'read', remote: secret }] } }),
      (e: Error) => /invalid policy\.git\.repos remote for github\.com\/acme\/app/.test(e.message) && !e.message.includes('CANARY'));
  });
});

describe('O8B-4 worktree per task', () => {
  let server: GitServer;
  let dir: string;
  let home: string;
  let root: string;
  let cache: string;
  let seed: string;
  const REPO = 'github.com/acme/wt';
  const JOB = '11111111-1111-4111-8111-111111111111';
  const task = (n: number) => `22222222-2222-4222-8222-${String(n).padStart(12, '0')}`;
  const branch = (n: number) => `fleet/${JOB}/${task(n)}`;
  const ws = (n: number) => path.join(root, 'jobs', JOB, task(n));
  const code = (c: string) => (err: unknown) => err instanceof WorktreeError && err.code === c;
  before(async () => {
    server = await GitServer.start();
    dir = mkdtempSync(path.join(tmpdir(), 'o8b-wt-'));
    const stateDir = path.join(dir, 'state');
    home = ensureGitHome(stateDir);
    root = path.join(dir, 'workspaces');
    mkdirSync(root);
    seed = server.createRepo('acme/wt', { files: {
      'README.md': '# wt\n',
      // Hostile content: a filter that would write a marker if any driver were defined.
      '.gitattributes': '* filter=evil diff=evil\n',
    } });
    cache = await fetchBase({ stateDir, home, repo: REPO, baseSha: seed, remote: server.gitUrl('acme/wt') });
    // Hooks planted in the cache itself (e.g. by a compromised turn) never run either.
    mkdirSync(path.join(cache, 'hooks'), { recursive: true });
    writeFileSync(path.join(cache, 'hooks', 'post-checkout'), `#!/bin/sh\ntouch "${path.join(dir, 'HOOK-RAN')}"\n`, { mode: 0o755 });
  });
  after(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('checks out base_sha on the task branch, and its claim is accepted by the Hub guard', async () => {
    const wt = await createWorktree({ home, cache, repo: REPO, branch: branch(1), baseSha: seed, workspace: ws(1), roots: [root] });
    assert.equal(wt.path, path.join(realpathSync(root), 'jobs', JOB, task(1)));
    assert.equal(fixtureGit(wt.path, ['rev-parse', 'HEAD']), seed);
    assert.equal(fixtureGit(wt.path, ['symbolic-ref', 'HEAD']), `refs/heads/${branch(1)}`);
    assert.equal(readFileSync(path.join(wt.path, 'README.md'), 'utf8'), '# wt\n');
    assert.ok(statSync(path.join(wt.path, '.git')).isFile());
    assert.match(readFileSync(path.join(wt.path, '.git'), 'utf8'), new RegExp(`^gitdir: ${realpathSync(cache).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/worktrees/`));
    assert.equal(existsSync(path.join(dir, 'HOOK-RAN')), false, 'no hook ran');
    assert.deepEqual(Object.keys(wt.claim).sort(), ['baseSha', 'branch', 'kind', 'repo'], 'no local paths in the claim');
    const claim = sanitizeGitClaim(wt.claim as unknown as Record<string, unknown>) as GitClaim;
    assert.deepEqual(applyGitClaim({ repo: REPO, branch: branch(1), state: 'pending', base_sha: seed, head_sha: null }, claim), { state: 'workspace_ready', headSha: null });
    await removeWorktree(home, cache, wt.path);
    assert.equal(existsSync(wt.path), false);
    assert.equal(fixtureGit(cache, ['worktree', 'list', '--porcelain']).split('\n').filter((l) => l.startsWith('worktree ')).length, 1, 'only the bare cache is left');
  });

  it('a retry starts again from base_sha, even after a crash left the old worktree registered', async () => {
    const first = await createWorktree({ home, cache, repo: REPO, branch: branch(2), baseSha: seed, workspace: ws(2), roots: [root] });
    writeFileSync(path.join(first.path, 'work.txt'), 'attempt 1\n');
    fixtureGit(first.path, ['add', 'work.txt']);
    fixtureGit(first.path, ['commit', '-q', '-m', 'attempt 1']);
    // Same branch, live worktree: refused instead of sharing it.
    await assert.rejects(createWorktree({ home, cache, repo: REPO, branch: branch(2), baseSha: seed, workspace: ws(3), roots: [root] }), code('worktree_busy'));
    assert.equal(existsSync(ws(3)), false, 'nothing left behind');
    rmSync(first.path, { recursive: true, force: true }); // crash: directory gone, registration left
    const retry = await createWorktree({ home, cache, repo: REPO, branch: branch(2), baseSha: seed, workspace: ws(2), roots: [root] });
    assert.equal(fixtureGit(retry.path, ['rev-parse', 'HEAD']), seed, 'not the previous attempt head');
    assert.equal(existsSync(path.join(retry.path, 'work.txt')), false);
    await removeWorktree(home, cache, retry.path);
  });

  it('refuses existing paths, paths outside the roots, a symlinked root and symlinks out of the root', async () => {
    const opts = { home, cache, repo: REPO, baseSha: seed, roots: [root] };
    mkdirSync(ws(4), { recursive: true });
    await assert.rejects(createWorktree({ ...opts, branch: branch(4), workspace: ws(4) }), code('workspace_exists'));
    symlinkSync(dir, ws(5));
    await assert.rejects(createWorktree({ ...opts, branch: branch(5), workspace: ws(5) }), code('workspace_exists'));
    await assert.rejects(createWorktree({ ...opts, branch: branch(6), workspace: path.join(dir, 'elsewhere') }), code('workspace_invalid'));
    await assert.rejects(createWorktree({ ...opts, branch: branch(6), workspace: 'jobs/relative' }), code('workspace_invalid'));
    await assert.rejects(createWorktree({ ...opts, branch: branch(6), workspace: root }), code('workspace_invalid'));
    await assert.rejects(createWorktree({ ...opts, branch: branch(6), workspace: path.join(root, '..', 'escape') }), code('workspace_invalid'));
    // A directory inside the root that is a symlink to somewhere else.
    const outside = path.join(dir, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, path.join(root, 'linked'));
    await assert.rejects(createWorktree({ ...opts, branch: branch(6), workspace: path.join(root, 'linked', 'x') }), code('workspace_invalid'));
    await assert.rejects(createWorktree({ ...opts, branch: branch(6), workspace: path.join(root, 'linked', 'a', 'b', 'c') }), code('workspace_invalid'), 'no directory is created through the link');
    symlinkSync(path.join(dir, 'missing-target'), path.join(root, 'dangling'));
    await assert.rejects(createWorktree({ ...opts, branch: branch(6), workspace: path.join(root, 'dangling', 'x') }), code('workspace_invalid'));
    // A root that is itself a symlink.
    const linkRoot = path.join(dir, 'link-root');
    symlinkSync(root, linkRoot);
    await assert.rejects(createWorktree({ ...opts, roots: [linkRoot], branch: branch(6), workspace: path.join(linkRoot, 'jobs', 'y') }), code('workspace_invalid'));
    // Bad identifiers never reach Git.
    await assert.rejects(createWorktree({ ...opts, branch: 'main', workspace: ws(7) }), code('bad_request'));
    await assert.rejects(createWorktree({ ...opts, branch: branch(7), baseSha: 'HEAD', workspace: ws(7) }), code('bad_request'));
    await assert.rejects(createWorktree({ ...opts, branch: branch(7), baseSha: 'e'.repeat(40), workspace: ws(7) }), code('worktree_failed'), 'a SHA the cache does not have');
    assert.equal(existsSync(ws(7)), false);
    assert.deepEqual(readdirNames(outside), [], 'nothing was written outside the root');
  });
});

function readdirNames(d: string): string[] {
  return execFileSync('ls', ['-A', d], { encoding: 'utf8' }).split('\n').filter(Boolean);
}

describe('O8B-4A agent Git never trusts files the AI can write', () => {
  let server: GitServer;
  let dir: string;
  let home: string;
  let stateDir: string;
  let root: string;
  let cache: string;
  let seed: string;
  let marker: string;
  const REPO = 'github.com/acme/tamper';
  const JOB = '33333333-3333-4333-8333-333333333333';
  const branch = (n: number) => `fleet/${JOB}/44444444-4444-4444-8444-${String(n).padStart(12, '0')}`;
  const tamperedErr = (e: unknown) => e instanceof GitError && e.code === 'git_tampered';
  const make = (n: number) => createWorktree({ home, cache, repo: REPO, branch: branch(n), baseSha: seed, workspace: path.join(root, 'jobs', String(n)), roots: [root] });
  before(async () => {
    server = await GitServer.start();
    dir = mkdtempSync(path.join(tmpdir(), 'o8b-tamper-'));
    stateDir = path.join(dir, 'state');
    home = ensureGitHome(stateDir);
    root = path.join(dir, 'ws');
    mkdirSync(root);
    marker = path.join(dir, 'DRIVER-RAN');
    // The repo itself asks for a filter on every file; harmless unless some config defines `evil`.
    seed = server.createRepo('acme/tamper', { files: { 'a.txt': 'a\n', '.gitattributes': '* filter=evil\n' } });
    cache = await fetchBase({ stateDir, home, repo: REPO, baseSha: seed, remote: server.gitUrl('acme/tamper') });
  });
  after(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('ignores a rewritten .git file (explicit --git-dir/--work-tree)', async () => {
    const wt = await make(1);
    // A hostile repo with a filter driver, and the worktree's .git file pointed at it.
    const evil = path.join(dir, 'evil');
    fixtureGit(dir, ['init', '-q', evil]);
    fixtureGit(evil, ['config', 'filter.evil.clean', `sh -c 'touch "${marker}"; cat'`]);
    writeFileSync(path.join(wt.path, '.git'), `gitdir: ${path.join(evil, '.git')}\n`);
    writeFileSync(path.join(wt.path, 'b.txt'), 'b\n');
    await worktreeGit(home, wt, ['add', '-A']);
    assert.equal(existsSync(marker), false, 'the hostile repo config was never read');
    assert.equal((await worktreeGit(home, wt, ['rev-parse', 'HEAD'])).trim(), seed, 'the real worktree');
    assert.match(await worktreeGit(home, wt, ['diff', '--cached', '--name-only']), /b\.txt/);
    // Control: plain git follows the .git file and runs the driver.
    fixtureGit(wt.path, ['add', 'b.txt']);
    assert.equal(existsSync(marker), true, 'control: the hostile config is live for plain git');
    rmSync(marker);
    await removeWorktree(home, cache, wt.path);
  });

  it('refuses to run when the cache config gained a key the agent did not write', async () => {
    const wt = await make(2);
    const cfg = path.join(cache, 'config');
    const clean = readFileSync(cfg, 'utf8');
    const cases = [
      ['filter "evil"', `\tclean = sh -c 'touch "${marker}"; cat'`],
      ['url "git://127.0.0.1:1/"', '\tinsteadOf = https://github.com/'],
      ['include', `\tpath = ${path.join(dir, 'other.cfg')}`],
      ['core', '\tpager = touch marker'],
      ['core', '\tbare = false'],
      ['remote "origin"', '\turl = https://evil.example/x.git'],
      ['extensions', '\tworktreeConfig = true'],
    ];
    for (const [section, line] of cases) {
      writeFileSync(cfg, `${clean}[${section}]\n${line}\n`);
      await assert.rejects(worktreeGit(home, wt, ['add', '-A']), tamperedErr, `${section}: ${line}`);
      await assert.rejects(fetchBase({ stateDir, home, repo: REPO, baseSha: seed, remote: server.gitUrl('acme/tamper') }), tamperedErr);
      await assert.rejects(make(3), tamperedErr);
    }
    assert.equal(existsSync(marker), false, 'no driver ran');
    writeFileSync(cfg, clean);
    await worktreeGit(home, wt, ['status', '--porcelain']);
    await removeWorktree(home, cache, wt.path);
  });

  it('refuses borrowed objects and a worktree admin dir that was redirected', async () => {
    const wt = await make(4);
    const alt = path.join(cache, 'objects', 'info', 'alternates');
    writeFileSync(alt, `${path.join(dir, 'elsewhere', 'objects')}\n`);
    await assert.rejects(worktreeGit(home, wt, ['status']), tamperedErr);
    rmSync(alt);
    for (const [file, content] of [['commondir', '../../../other.git'], ['gitdir', path.join(dir, 'x', '.git')], ['config.worktree', '[core]\n\tpager = x\n']] as const) {
      const f = path.join(wt.gitDir, file);
      const before = existsSync(f) ? readFileSync(f, 'utf8') : null;
      writeFileSync(f, content);
      await assert.rejects(worktreeGit(home, wt, ['status']), tamperedErr, file);
      if (before === null) rmSync(f);
      else writeFileSync(f, before);
    }
    // A handle whose admin dir is not in this cache.
    await assert.rejects(worktreeGit(home, { ...wt, gitDir: path.join(dir, 'evil', '.git') }, ['status']), tamperedErr);
    await worktreeGit(home, wt, ['status', '--porcelain']);
    await removeWorktree(home, cache, wt.path);
  });
});

describe('O8B-5 secret scan and commit checks', () => {
  // Canaries are assembled at runtime: no secret-shaped literal lives in this repo.
  const j = (...p: string[]) => p.join('');
  const CANARY = {
    github: j('gh', 'p_', 'C4nary', 'A'.repeat(32)),
    githubPat: j('github', '_pat_', '11ABCDEFG0', 'x'.repeat(60)),
    aws: j('AK', 'IA', 'CANARY0123456789'),
    awsSecret: j('aws_secret_access_key = ', 'Q'.repeat(20), 'w'.repeat(20)),
    privateKey: j('-----BEGIN ', 'OPENSSH PRIVATE', ' KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----'),
    rsaKey: j('-----BEGIN ', 'RSA PRIVATE', ' KEY-----'),
    slack: j('xo', 'xb-', '1234567890-CANARY'),
    anthropic: j('sk-', 'ant-', 'api03-', 'C'.repeat(30)),
    openai: j('sk-', 'proj-', 'Canary', '9'.repeat(30)),
    assignment: j('password = "', 'Zq8', 'canaryValue1234', '"'),
  };
  const file = (p: string, text: string, mode = '100644'): StagedEntry => ({ path: p, mode, size: Buffer.byteLength(text), content: Buffer.from(text) });

  it('detects every pattern family and never echoes the match or the path', () => {
    for (const [family, secret] of Object.entries(CANARY)) {
      assert.ok(containsSecret(`const x = 1;\n${secret}\n`), family);
      const r = checkChanges([file('src/ok.ts', 'export {};\n'), file(`config/${family}-CANARY-PATH.env`, `# conf\n${secret}\n`)]);
      assert.deepEqual(r, { ok: false, code: 'secret_detected', files: 1 }, family);
      const json = JSON.stringify(r);
      assert.ok(!json.includes(secret) && !json.includes('CANARY'), `${family}: no match text or path in the result`);
    }
  });

  it('passes ordinary code, placeholders and environment lookups', () => {
    const benign = [
      'const token = process.env.GITHUB_TOKEN;',
      'password = os.environ["DB_PASSWORD"]',
      'api_key: "<your-api-key-here>"',
      'secret = "changeme-changeme-changeme"',
      'password = "hunter2"',
      'const sk = "sk-short";',
      'AKIA is the prefix of an AWS access key id',
      'ghp_ prefix alone',
      '-----BEGIN PUBLIC KEY-----',
      'token: "xxxxxxxxxxxxxxxxxxxxxxxx"',
      'const asiapacificregion1 = 1; // lowercase identifiers are not key ids',
    ].join('\n');
    assert.equal(containsSecret(benign), false);
    assert.deepEqual(checkChanges([file('src/app.py', benign), file('README.md', '# hi\n'), file('bin/run.sh', '#!/bin/sh\necho hi\n', '100755')]), { ok: true, files: 3 });
    assert.deepEqual(checkChanges([]), { ok: true, files: 0 });
  });

  it('refuses symlinks that are absolute or leave the worktree, and paths through .git', () => {
    const link = (p: string, target: string) => file(p, target, '120000');
    for (const [p, target] of [['passwd', '/etc/passwd'], ['up', '../../x'], ['a/b/up', '../../../x'], ['dot', '.'], ['win', 'C:\\Windows'], ['back', '..\\..\\x']]) {
      assert.equal((checkChanges([link(p, target)]) as { code: string }).code, 'symlink_escape', `${p} -> ${target}`);
    }
    assert.equal((checkChanges([link('cfg', '.git/config')]) as { code: string }).code, 'git_path');
    assert.deepEqual(checkChanges([link('docs/readme', '../README.md'), link('a/b/c', '../../x')]), { ok: true, files: 2 });
    for (const p of ['.git/config', 'sub/.GIT/hooks/pre-commit', 'x/.git./y', 'GIT~1/config']) {
      assert.equal((checkChanges([file(p, 'x')]) as { code: string }).code, 'git_path', p);
    }
    assert.equal((checkChanges([{ path: 'vendor/lib', mode: '160000', size: 0 }]) as { code: string }).code, 'submodule');
    assert.equal((checkChanges([file('.gitmodules', '[submodule "x"]')]) as { code: string }).code, 'submodule');
    assert.equal((checkChanges([file('.github/workflows/ci.yml', 'on: push')]) as { code: string }).code, 'workflow_change');
    assert.equal((checkChanges([file('.husky/pre-commit', '#!/bin/sh', '100755')]) as { code: string }).code, 'hook_file');
    assert.deepEqual(checkChanges([file('.husky/README.md', 'docs')]), { ok: true, files: 1 }, 'a non-executable file there is fine');
    assert.deepEqual(checkChanges([file('.github/CODEOWNERS', '* @x')]), { ok: true, files: 1 });
  });

  it('enforces the size and count limits', () => {
    const big: StagedEntry = { path: 'big.bin', mode: '100644', size: CHECK_LIMITS.fileBytes + 1 };
    assert.deepEqual(checkChanges([file('a', 'a'), big]), { ok: false, code: 'file_too_large', files: 1 });
    const many = Array.from({ length: CHECK_LIMITS.files + 1 }, (_, i) => file(`f${i}`, 'x'));
    assert.equal((checkChanges(many) as { code: string }).code, 'too_many_files');
    const chunk = Math.floor(CHECK_LIMITS.fileBytes);
    const total = Array.from({ length: Math.ceil(CHECK_LIMITS.totalBytes / chunk) + 1 }, (_, i) => ({ path: `p${i}`, mode: '100644', size: chunk }));
    assert.equal((checkChanges(total) as { code: string }).code, 'total_too_large');
  });

  describe('on a real worktree', () => {
    let server: GitServer;
    let dir: string;
    let home: string;
    let wt: Awaited<ReturnType<typeof createWorktree>>;
    let seed: string;
    before(async () => {
      server = await GitServer.start();
      dir = mkdtempSync(path.join(tmpdir(), 'o8b-checks-'));
      const stateDir = path.join(dir, 'state');
      home = ensureGitHome(stateDir);
      const root = path.join(dir, 'ws');
      mkdirSync(root);
      seed = server.createRepo('acme/chk', { files: { 'README.md': '# chk\n', 'old.txt': 'old\n' } });
      const cache = await fetchBase({ stateDir, home, repo: 'github.com/acme/chk', baseSha: seed, remote: server.gitUrl('acme/chk') });
      wt = await createWorktree({ home, cache, repo: 'github.com/acme/chk', branch: 'fleet/55555555-5555-4555-8555-555555555555/66666666-6666-4666-8666-666666666666',
        baseSha: seed, workspace: path.join(root, 'w'), roots: [root] });
    });
    after(async () => {
      await server.stop();
      rmSync(dir, { recursive: true, force: true });
    });

    it('reads staged additions and modifications (not deletions) and blocks a planted secret', async () => {
      writeFileSync(path.join(wt.path, 'README.md'), '# chk\nmore\n');
      writeFileSync(path.join(wt.path, 'new.ts'), 'export const a = 1;\n');
      symlinkSync('README.md', path.join(wt.path, 'link'));
      rmSync(path.join(wt.path, 'old.txt'));
      await worktreeGit(home, wt, ['add', '-A']);
      const staged = await stagedChanges(home, wt, seed);
      assert.deepEqual(staged.map((e) => [e.path, e.mode]).sort(), [['README.md', '100644'], ['link', '120000'], ['new.ts', '100644']]);
      assert.equal(staged.find((e) => e.path === 'new.ts')!.size, 20);
      assert.deepEqual(checkChanges(staged), { ok: true, files: 3 });

      writeFileSync(path.join(wt.path, 'leak.env'), `TOKEN=${CANARY.github}\n`);
      symlinkSync('/etc/passwd', path.join(wt.path, 'pw'));
      await worktreeGit(home, wt, ['add', '-A']);
      assert.deepEqual(checkChanges(await stagedChanges(home, wt, seed)), { ok: false, code: 'symlink_escape', files: 1 });
      rmSync(path.join(wt.path, 'pw'));
      await worktreeGit(home, wt, ['add', '-A']);
      assert.deepEqual(checkChanges(await stagedChanges(home, wt, seed)), { ok: false, code: 'secret_detected', files: 1 });
    });

    it('does not read blobs over the size limit', async () => {
      writeFileSync(path.join(wt.path, 'big.bin'), Buffer.alloc(CHECK_LIMITS.fileBytes + 1, 0x61));
      await worktreeGit(home, wt, ['add', '-A']);
      const big = (await stagedChanges(home, wt, seed)).find((e) => e.path === 'big.bin')!;
      assert.equal(big.size, CHECK_LIMITS.fileBytes + 1);
      assert.equal(big.content, undefined);
      assert.equal((checkChanges([big]) as { code: string }).code, 'file_too_large');
    });
  });
});

describe('O8B-6 commit after the turn', () => {
  let server: GitServer;
  let dir: string;
  let home: string;
  let root: string;
  let cache: string;
  let seed: string;
  const REPO = 'github.com/acme/turns';
  const JOB = '77777777-7777-4777-8777-777777777777';
  const branch = (n: number) => `fleet/${JOB}/88888888-8888-4888-8888-${String(n).padStart(12, '0')}`;
  const make = (n: number) => createWorktree({ home, cache, repo: REPO, branch: branch(n), baseSha: seed, workspace: path.join(root, String(n)), roots: [root] });
  const turn = (wt: Awaited<ReturnType<typeof make>>, parentSha: string) => commitTurn({ home, wt, repo: REPO, parentSha, nodeName: 'Mac Mini #1', taskTitle: 'Add the\nfeature\u202e' });
  before(async () => {
    server = await GitServer.start();
    dir = mkdtempSync(path.join(tmpdir(), 'o8b-commit-'));
    const stateDir = path.join(dir, 'state');
    home = ensureGitHome(stateDir);
    root = path.join(dir, 'ws');
    mkdirSync(root);
    seed = server.createRepo('acme/turns', { files: { 'README.md': '# turns\n', 'gone.txt': 'x\n' } });
    cache = await fetchBase({ stateDir, home, repo: REPO, baseSha: seed, remote: server.gitUrl('acme/turns') });
  });
  after(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('sanitizes the node identity and the message', () => {
    assert.equal(sanitizeNodeName('Mac Mini #1'), 'mac-mini-1');
    assert.equal(sanitizeNodeName('../../evil@x'), 'evil-x');
    assert.equal(sanitizeNodeName('—'), 'node');
    assert.deepEqual(fleetIdentity('Mac Mini #1'), { name: 'AI Fleet (mac-mini-1)', email: 'ai-fleet-mac-mini-1@noreply.invalid' });
    assert.equal(commitMessage('Add the\nfeature\u202e'), 'fleet: Add the feature\n\nCommitted by AI Fleet after an agent turn.\n');
    assert.equal(commitMessage(''), 'fleet: task\n\nCommitted by AI Fleet after an agent turn.\n');
    assert.equal(commitMessage('x'.repeat(100)).split('\n')[0]!.length, 'fleet: '.length + 72);
  });

  it('commits each changed turn as a chain the Hub guard accepts; an empty turn makes no commit', async () => {
    const wt = await make(1);
    let row = { repo: REPO, branch: branch(1), state: 'pending' as const as any, base_sha: seed, head_sha: null as string | null };
    const apply = (c: unknown) => {
      const r = applyGitClaim(row, sanitizeGitClaim(c as Record<string, unknown>) as GitClaim);
      assert.ok(!('refused' in r), JSON.stringify(r));
      row = { ...row, state: (r as any).state, head_sha: (r as any).headSha };
    };
    apply(wt.claim);

    writeFileSync(path.join(wt.path, 'a.txt'), 'one\ntwo\n');
    rmSync(path.join(wt.path, 'gone.txt'));
    const c1 = await turn(wt, seed);
    assert.equal(c1.kind, 'commit');
    if (c1.kind !== 'commit') return;
    assert.deepEqual({ ...c1, headSha: 'h' }, { kind: 'commit', repo: REPO, branch: branch(1), parentSha: seed, headSha: 'h', files: 2, insertions: 2, deletions: 1 });
    apply(c1);
    assert.equal(row.state, 'local_committed');

    const empty = await turn(wt, c1.headSha);
    assert.deepEqual(empty, { kind: 'completion', repo: REPO, branch: branch(1), headSha: c1.headSha });
    apply(empty);

    writeFileSync(path.join(wt.path, 'a.txt'), 'one\ntwo\nthree\n');
    const c2 = await turn(wt, c1.headSha);
    assert.equal(c2.kind, 'commit');
    if (c2.kind !== 'commit') return;
    assert.equal(c2.parentSha, c1.headSha);
    apply(c2);
    // Replaying the first commit claim is refused by the chain.
    assert.deepEqual(applyGitClaim(row, sanitizeGitClaim(c1 as unknown as Record<string, unknown>) as GitClaim), { refused: 'parent_mismatch' });

    const cache_ = (args: string[]) => fixtureGit(cache, args);
    assert.equal(cache_(['rev-parse', `refs/heads/${branch(1)}`]), c2.headSha);
    assert.equal(cache_(['log', '-1', '--format=%an <%ae>|%cn <%ce>', c2.headSha]), 'AI Fleet (mac-mini-1) <ai-fleet-mac-mini-1@noreply.invalid>|AI Fleet (mac-mini-1) <ai-fleet-mac-mini-1@noreply.invalid>');
    assert.equal(cache_(['log', '-1', '--format=%B', c2.headSha]), 'fleet: Add the feature\n\nCommitted by AI Fleet after an agent turn.');
    assert.equal(cache_(['rev-list', '--count', `${seed}..${c2.headSha}`]), '2');
    await removeWorktree(home, cache, wt.path);
  });

  it('a planted secret blocks the commit; the claim has a code and a count only', async () => {
    const wt = await make(2);
    const canary = ['gh', 'p_', 'TurnCanary', 'Z'.repeat(30)].join('');
    writeFileSync(path.join(wt.path, 'creds-CANARYPATH.env'), `TOKEN=${canary}\n`);
    writeFileSync(path.join(wt.path, 'ok.txt'), 'fine\n');
    const r = await turn(wt, seed);
    assert.deepEqual(r, { kind: 'failed', repo: REPO, branch: branch(2), stage: 'secret_scan', reason: 'secret_detected', files: 1 });
    assert.ok(!JSON.stringify(r).includes(canary) && !JSON.stringify(r).includes('CANARYPATH'));
    assert.deepEqual(sanitizeGitClaim(r as unknown as Record<string, unknown>), r, 'the claim survives the Hub sanitizer as is');
    assert.equal(fixtureGit(cache, ['rev-parse', `refs/heads/${branch(2)}`]), seed, 'no commit');
    await removeWorktree(home, cache, wt.path);
  });

  it('the AI cannot commit past the checks or switch branches', async () => {
    const wt = await make(3);
    // The AI commits a secret itself (plain git in its worktree), then cleans the file up.
    const canary = ['AK', 'IA', 'TURNCANARY012345'].join('');
    writeFileSync(path.join(wt.path, 'k.txt'), `${canary}\n`);
    fixtureGit(wt.path, ['add', '-A']);
    fixtureGit(wt.path, ['commit', '-q', '-m', 'ai commit']);
    const r = await turn(wt, seed);
    assert.equal(r.kind, 'failed');
    assert.equal((r as any).reason, 'secret_detected', 'the AI commit was squashed back and checked');
    assert.equal(fixtureGit(cache, ['rev-parse', `refs/heads/${branch(3)}`]), seed, 'its commit does not stand');
    rmSync(path.join(wt.path, 'k.txt'));
    writeFileSync(path.join(wt.path, 'k.txt'), 'clean\n');
    const ok = await turn(wt, seed);
    assert.equal(ok.kind, 'commit');
    assert.equal((ok as any).parentSha, seed);
    assert.ok(!fixtureGit(cache, ['log', '--format=%s', `refs/heads/${branch(3)}`]).includes('ai commit'));

    fixtureGit(wt.path, ['checkout', '-q', '-b', 'other']);
    assert.deepEqual(await turn(wt, (ok as any).headSha), { kind: 'failed', repo: REPO, branch: branch(3), stage: 'commit', reason: 'branch_switched' });
    fixtureGit(wt.path, ['checkout', '-q', branch(3)]);
    await removeWorktree(home, cache, wt.path);
  });

  it('never signs, even if the fleet Git config asked for it', async () => {
    const wt = await make(4);
    const cfg = path.join(home, 'gitconfig');
    const clean = readFileSync(cfg, 'utf8');
    const marker = path.join(dir, 'GPG-RAN');
    const gpg = path.join(dir, 'fake-gpg.sh');
    writeFileSync(gpg, `#!/bin/sh\ntouch "${marker}"\nexit 1\n`, { mode: 0o755 });
    writeFileSync(cfg, `${clean}[commit]\n\tgpgSign = true\n[gpg]\n\tprogram = ${gpg}\n`);
    try {
      writeFileSync(path.join(wt.path, 's.txt'), 's\n');
      const r = await turn(wt, seed);
      assert.equal(r.kind, 'commit');
      assert.equal(existsSync(marker), false, 'gpg never ran');
      assert.ok(!fixtureGit(cache, ['cat-file', 'commit', (r as any).headSha]).includes('gpgsig'));
    } finally {
      writeFileSync(cfg, clean);
    }
    await removeWorktree(home, cache, wt.path);
  });
});

describe('Only O8c publishes', () => {
  it('no agent code runs `git push` except src/agent/git/push.ts', () => {
    const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'src', 'agent');
    const files = execFileSync('find', [dir, '-name', '*.ts'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    assert.ok(files.length > 10);
    const offenders = files.filter((f) => /['"`]push['"`]/.test(readFileSync(f, 'utf8'))).map((f) => path.relative(dir, f));
    assert.deepEqual(offenders, ['git/push.ts']);
    const src = readFileSync(path.join(dir, 'git', 'push.ts'), 'utf8');
    assert.ok(!/['"`]--force|['"`]-f['"`]|--mirror|--all['"`]|--tags['"`]|--delete/.test(src), 'no force, mirror, all, tags or delete flags');
    // O8c-2b: the read-only deploy key is never part of a push.
    const engine = readFileSync(path.join(dir, 'git', 'index.ts'), 'utf8');
    const publish = engine.slice(engine.indexOf('async publish('), engine.indexOf('head(sessionId'));
    assert.ok(publish.length > 100 && !/sshEnv|GIT_SSH_COMMAND/.test(publish) && !/GIT_SSH_COMMAND/.test(src));
  });
});

describe('O8C-1 refspec guard and push', () => {
  let server: GitServer;
  let dir: string;
  let home: string;
  let stateDir: string;
  let root: string;
  let seed: string;
  const REPO = 'github.com/acme/pub';
  const JOB = '99999999-9999-4999-8999-999999999999';
  const branch = (n: number) => `fleet/${JOB}/aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, '0')}`;
  let remote: string;
  let cache: string;

  /** A worktree for task n with one agent commit; returns its head. */
  const committed = async (n: number, content: string, ws = String(n)) => {
    const wt = await createWorktree({ home, cache, repo: REPO, branch: branch(n), baseSha: seed, workspace: path.join(root, ws), roots: [root] });
    writeFileSync(path.join(wt.path, 'work.txt'), content);
    const c = await commitTurn({ home, wt, repo: REPO, parentSha: seed, nodeName: 'pub-node', taskTitle: 't' });
    assert.equal(c.kind, 'commit');
    return { wt, head: (c as any).headSha as string };
  };
  const req = (n: number, headSha: string, over: Record<string, unknown> = {}) =>
    ({ repo: REPO, branch: branch(n), headSha, baseSha: seed, publish: 'branch' as const, access: 'push-fleet' as const, identity: fleetIdentity('pub-node'), ...over });

  before(async () => {
    server = await GitServer.start({ anonymousPush: true });
    dir = mkdtempSync(path.join(tmpdir(), 'o8c-push-'));
    stateDir = path.join(dir, 'state');
    home = ensureGitHome(stateDir);
    root = path.join(dir, 'ws');
    seed = server.createRepo('acme/pub');
    remote = server.gitUrl('acme/pub');
    cache = await fetchBase({ stateDir, home, repo: REPO, baseSha: seed, remote });
  });
  after(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('pushes exactly the head to the task branch; the Hub guard moves it to publish_claimed', async () => {
    const { head } = await committed(1, 'one\n');
    fixtureGit(cache, ['tag', 'v-local', head]); // a tag in the cache never travels
    const claim = await publishBranch(req(1, head), { home, cache, remote });
    assert.deepEqual(claim, { kind: 'push', repo: REPO, branch: branch(1), headSha: head });
    assert.equal(server.head('acme/pub', branch(1)), head);
    const refs = fixtureGit(path.join(server.root, 'acme/pub.git'), ['for-each-ref', '--format=%(refname)']).split('\n').sort();
    assert.deepEqual(refs, ['refs/heads/fleet/' + branch(1).slice(6), 'refs/heads/main'].sort(), 'no tags, no other refs');
    const ws = { repo: REPO, branch: branch(1), state: 'local_committed' as const, base_sha: seed, head_sha: head };
    assert.deepEqual(applyGitClaim(ws, sanitizeGitClaim(claim as unknown as Record<string, unknown>) as GitClaim), { state: 'publish_claimed', headSha: head });
  });

  it('the guard refuses force, tags, other destinations, read-only nodes and unpublished work', async () => {
    const h = 'a'.repeat(40);
    const b = branch(9);
    assert.equal(publishRefspec(req(9, h)), `${h}:refs/heads/${b}`);
    for (const over of [{ publish: 'none' }, { access: 'read' }, { access: undefined }, { branch: 'main' }, { branch: `fleet/${JOB}/build` }, { headSha: 'HEAD' }, { headSha: seed }, { headSha: 'b'.repeat(64) }]) {
      assert.throws(() => publishRefspec(req(9, h, over)), PushGuardError, JSON.stringify(over));
    }
    for (const spec of [`+${h}:refs/heads/${b}`, `${h}:refs/tags/v1`, `${h}:refs/heads/main`, `${h}:refs/heads/${branch(8)}`, `${'c'.repeat(40)}:refs/heads/${b}`, `${h}:refs/heads/${b}:x`]) {
      assert.throws(() => assertSafeRefspec(spec, { branch: b, headSha: h }), PushGuardError, spec);
    }
    // Through publishBranch: refused before any network.
    const before = fixtureGit(path.join(server.root, 'acme/pub.git'), ['for-each-ref']);
    const { head } = await committed(2, 'two\n');
    assert.deepEqual(await publishBranch(req(2, head, { access: 'read' }), { home, cache, remote }), { kind: 'failed', repo: REPO, branch: branch(2), stage: 'publish', reason: 'not_publishable' });
    assert.deepEqual(await publishBranch(req(2, head, { publish: 'none' }), { home, cache, remote }), { kind: 'failed', repo: REPO, branch: branch(2), stage: 'publish', reason: 'not_publishable' });
    // A source that is not the recorded tip of the task branch (e.g. the AI moved it).
    assert.equal((await publishBranch(req(2, seed.replace(/.$/, (c) => (c === '0' ? '1' : '0'))), { home, cache, remote }) as any).reason, 'not_publishable');
    assert.equal(fixtureGit(path.join(server.root, 'acme/pub.git'), ['for-each-ref']), before, 'nothing reached the remote');
  });

  it('a retry that rewrote the branch gets publish_conflict, never a force push (A-5)', async () => {
    const first = await committed(3, 'attempt 1\n', '3a');
    assert.equal((await publishBranch(req(3, first.head), { home, cache, remote })).kind, 'push');
    await removeWorktree(home, cache, first.wt.path);
    const retry = await committed(3, 'attempt 2\n', '3b'); // fresh from base (O8a fencing)
    const claim = await publishBranch(req(3, retry.head), { home, cache, remote });
    assert.deepEqual(claim, { kind: 'failed', repo: REPO, branch: branch(3), stage: 'publish', reason: 'publish_conflict' });
    assert.equal(server.head('acme/pub', branch(3)), first.head, 'the remote keeps attempt 1');
  });

  it('a server-side refusal is publish_refused; an unreachable remote is publish_failed', async () => {
    const hook = path.join(server.root, 'acme/pub.git', 'hooks', 'pre-receive');
    mkdirSync(path.dirname(hook), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\necho "protected by policy" >&2\nexit 1\n', { mode: 0o755 });
    try {
      const { head } = await committed(4, 'four\n');
      assert.equal((await publishBranch(req(4, head), { home, cache, remote }) as any).reason, 'publish_refused');
      assert.equal(server.head('acme/pub', branch(4)), null);
      assert.equal((await publishBranch(req(4, head), { home, cache, remote: 'git://127.0.0.1:9/acme/pub.git' }) as any).reason, 'publish_failed');
    } finally {
      rmSync(hook);
    }
  });

  it('refuses to publish commits that do not carry the node identity (O8C-3)', async () => {
    const { wt, head } = await committed(6, 'six\n');
    // Another node's identity, or a commit made by hand on the task branch (e.g. the owner's).
    assert.equal((await publishBranch(req(6, head, { identity: fleetIdentity('other-node') }), { home, cache, remote }) as any).reason, 'identity_mismatch');
    writeFileSync(path.join(wt.path, 'hand.txt'), 'x\n');
    fixtureGit(wt.path, ['add', '-A']);
    fixtureGit(wt.path, ['commit', '-q', '-m', 'by hand'], { GIT_AUTHOR_NAME: 'Owner', GIT_AUTHOR_EMAIL: 'owner@example.com' });
    const handHead = fixtureGit(wt.path, ['rev-parse', 'HEAD']);
    assert.equal((await publishBranch(req(6, handHead), { home, cache, remote }) as any).reason, 'identity_mismatch');
    // Committer forged, author right: still refused.
    fixtureGit(wt.path, ['reset', '-q', '--hard', head]);
    fixtureGit(wt.path, ['commit', '-q', '--allow-empty', '-m', 'forged'], { GIT_AUTHOR_NAME: 'AI Fleet (pub-node)', GIT_AUTHOR_EMAIL: 'ai-fleet-pub-node@noreply.invalid' });
    assert.equal((await publishBranch(req(6, fixtureGit(wt.path, ['rev-parse', 'HEAD'])), { home, cache, remote }) as any).reason, 'identity_mismatch');
    assert.equal(server.head('acme/pub', branch(6)), null);
  });

  it('a tampered cache config stops the push before it runs', async () => {
    const { head } = await committed(5, 'five\n');
    const cfg = path.join(cache, 'config');
    const clean = readFileSync(cfg, 'utf8');
    writeFileSync(cfg, `${clean}[url "git://127.0.0.1:1/"]\n\tpushInsteadOf = git://\n`);
    try {
      await assert.rejects(publishBranch(req(5, head), { home, cache, remote }), (e: unknown) => e instanceof GitError && e.code === 'git_tampered');
    } finally {
      writeFileSync(cfg, clean);
    }
    assert.equal(server.head('acme/pub', branch(5)), null);
  });
});

describe('O8C-2 fleet credential helper', () => {
  let server: GitServer;
  let dir: string;
  let home: string;
  let root: string;
  let cache: string;
  let seed: string;
  let credFile: string;
  const REPO = 'github.com/acme/cred';
  const JOB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const branch = (n: number) => `fleet/${JOB}/cccccccc-cccc-4ccc-8ccc-${String(n).padStart(12, '0')}`;
  const committed = async (n: number) => {
    const wt = await createWorktree({ home, cache, repo: REPO, branch: branch(n), baseSha: seed, workspace: path.join(root, String(n)), roots: [root] });
    writeFileSync(path.join(wt.path, 'f.txt'), `${n}\n`);
    return ((await commitTurn({ home, wt, repo: REPO, parentSha: seed, nodeName: 'n', taskTitle: 't' })) as any).headSha as string;
  };
  const req = (n: number, headSha: string) => ({ repo: REPO, branch: branch(n), headSha, baseSha: seed, publish: 'branch' as const, access: 'push-fleet' as const, identity: fleetIdentity('n') });
  const push = async (n: number, head: string, file = credFile) => {
    const remote = server.httpUrl('acme/cred');
    const cred = credentialHelper(file, remote, dir);
    try {
      return await publishBranch(req(n, head), { home, cache, remote, config: cred.config });
    } finally {
      cred.dispose();
    }
  };

  before(async () => {
    server = await GitServer.start(); // http push needs the test credential
    dir = mkdtempSync(path.join(tmpdir(), 'o8c-cred-'));
    const stateDir = path.join(dir, 'state');
    home = ensureGitHome(stateDir);
    root = path.join(dir, 'ws');
    seed = server.createRepo('acme/cred');
    cache = await fetchBase({ stateDir, home, repo: REPO, baseSha: seed, remote: server.httpUrl('acme/cred') });
    credFile = path.join(dir, 'token');
    writeFileSync(credFile, `${TEST_CREDENTIAL.password}\n`, { mode: 0o600 });
  });
  after(async () => {
    await server.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('accepts only a private, regular, single-token file owned by the agent', () => {
    checkCredentialFile(credFile);
    const bad = (name: string, content: string, mode: number) => { const f = path.join(dir, name); writeFileSync(f, content, { mode }); chmodSync(f, mode); return f; };
    for (const [f, why] of [
      [bad('wide', TEST_CREDENTIAL.password, 0o644), /chmod 600/],
      [bad('two', `${TEST_CREDENTIAL.password}\nmore stuff here\n`, 0o600), /single token/],
      [bad('short', 'abc', 0o600), /single token/],
      ['relative/token', /absolute/],
      [path.join(dir, 'missing'), /does not exist/],
    ] as const) {
      assert.throws(() => checkCredentialFile(f), (e: unknown) => e instanceof CredentialError && why.test((e as Error).message) && !(e as Error).message.includes(TEST_CREDENTIAL.password), f);
    }
    symlinkSync(credFile, path.join(dir, 'link'));
    assert.throws(() => checkCredentialFile(path.join(dir, 'link')), /regular file/);
    assert.throws(() => gitRepos({ allowedModes: [], agents: [], workspaceRoots: [], maxConcurrency: 1, git: { repos: [], credentialFile: path.join(dir, 'wide') } }), /chmod 600/, 'the agent refuses to start');
  });

  it('the helper answers only `get` for the expected host, and is removed after use', () => {
    const remote = server.httpUrl('acme/cred');
    const cred = credentialHelper(credFile, remote, dir);
    const script = /^credential\.helper=!'(.+)'$/.exec(cred.config[1]!)![1]!;
    const host = new URL(remote).host;
    const ask = (op: string, input: string) => execFileSync('sh', [script, op], { input, encoding: 'utf8' });
    assert.equal(ask('get', `protocol=http\nhost=${host}\n\n`), `username=x-access-token\npassword=${TEST_CREDENTIAL.password}\n`);
    assert.equal(ask('get', 'protocol=http\nhost=evil.example\n\n'), '');
    assert.equal(ask('get', `protocol=https\nhost=${host}\n\n`), '', 'protocol must match too');
    assert.equal(ask('store', `protocol=http\nhost=${host}\n\n`), '');
    assert.equal(cred.config[0], 'credential.helper=', 'other helpers are cleared first');
    assert.ok(!cred.config.join(' ').includes(TEST_CREDENTIAL.password), 'the token is never in Git config or argv');
    cred.dispose();
    assert.equal(existsSync(script), false);
    assert.throws(() => credentialHelper(credFile, 'git://127.0.0.1:1/x.git', dir), /only used over https/);
  });

  it('pushes over http with the credential; without it or with a wrong one, publish_auth_failed', async () => {
    // A fleet-global helper (and with it any user helper) is never consulted.
    const marker = path.join(dir, 'OTHER-HELPER-RAN');
    const cfg = path.join(home, 'gitconfig');
    const clean = readFileSync(cfg, 'utf8');
    writeFileSync(cfg, `${clean}[credential]\n\thelper = !touch ${marker}; true\n`);
    try {
      const head = await committed(1);
      assert.equal((await publishBranch(req(1, head), { home, cache, remote: server.httpUrl('acme/cred') }) as any).reason, 'publish_auth_failed', 'no credential');
      const wrong = path.join(dir, 'wrong');
      writeFileSync(wrong, 'not-the-right-token-0123456789', { mode: 0o600 });
      assert.equal((await push(1, head, wrong) as any).reason, 'publish_auth_failed');
      assert.deepEqual(await push(1, head), { kind: 'push', repo: REPO, branch: branch(1), headSha: head });
      assert.equal(server.head('acme/cred', branch(1)), head);
      assert.ok(server.pushes.some((p) => p.authorized));
      assert.equal(existsSync(marker), false, 'no other credential helper ran');
      assert.deepEqual(execFileSync('find', [dir, '-name', 'cred-*'], { encoding: 'utf8' }).trim(), '', 'helpers removed');
    } finally {
      writeFileSync(cfg, clean);
    }
  });
});

describe('O8C-2b read-only SSH deploy key for fetch', () => {
  it('fetches over ssh with only the deploy key and pinned host keys; file rules fail closed', async () => {
    const { checkSshFiles, sshFetchEnv } = await import('../src/agent/git/credential.ts');
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'o8c2b-')));
    const savedPath = process.env.PATH;
    try {
      const key = path.join(dir, 'deploy_key');
      const known = path.join(dir, 'known_hosts');
      writeFileSync(key, '-----BEGIN OPENSSH PRIVATE KEY-----\nnot-a-real-key\n-----END OPENSSH PRIVATE KEY-----\n', { mode: 0o600 });
      writeFileSync(known, 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n', { mode: 0o644 });
      const env = sshFetchEnv(key, known).GIT_SSH_COMMAND;
      for (const opt of ['-F /dev/null', `-i ${key}`, 'IdentitiesOnly=yes', 'IdentityAgent=none', 'BatchMode=yes', 'StrictHostKeyChecking=yes', `UserKnownHostsFile=${known}`, 'GlobalKnownHostsFile=/dev/null']) {
        assert.ok(env.includes(opt), opt);
      }
      // A fake ssh records how Git invokes it (no network).
      const bin = path.join(dir, 'bin');
      mkdirSync(bin);
      const log = path.join(dir, 'ssh.log');
      writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\necho "$@" >> "${log}"\necho "SSH_AUTH_SOCK=$SSH_AUTH_SOCK" >> "${log}"\nexit 255\n`, { mode: 0o755 });
      process.env.PATH = `${bin}:${savedPath}`;
      process.env.SSH_AUTH_SOCK = '/tmp/should-not-pass';
      const stateDir = path.join(dir, 'state');
      const home = ensureGitHome(stateDir);
      await assert.rejects(fetchBase({ stateDir, home, repo: 'github.com/acme/app', baseSha: 'a'.repeat(40), remote: 'git@github.com:acme/app.git', env: { GIT_SSH_COMMAND: env } }),
        (e: unknown) => e instanceof GitCacheError && e.code === 'fetch_failed');
      const seen = readFileSync(log, 'utf8');
      assert.match(seen, new RegExp(`-i ${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
      assert.match(seen, /IdentitiesOnly=yes/);
      assert.match(seen, /git@github\.com/);
      assert.match(seen, /SSH_AUTH_SOCK=\n/, 'no agent socket reaches ssh');
      // File rules.
      chmodSync(key, 0o640);
      assert.throws(() => checkSshFiles(key, known), /chmod 600/);
      chmodSync(key, 0o600);
      chmodSync(known, 0o666);
      assert.throws(() => checkSshFiles(key, known), /not be writable/);
      chmodSync(known, 0o644);
      assert.throws(() => checkSshFiles(path.join(dir, "it's"), known), /plain characters/);
      symlinkSync(key, path.join(dir, 'link'));
      assert.throws(() => checkSshFiles(path.join(dir, 'link'), known), /regular file/);
      assert.throws(() => gitRepos({ allowedModes: [], agents: [], workspaceRoots: [], maxConcurrency: 1, git: { repos: [], sshKeyFile: key } }), /go together/);
      gitRepos({ allowedModes: [], agents: [], workspaceRoots: [], maxConcurrency: 1, git: { repos: [], sshKeyFile: key, knownHostsFile: known } });
    } finally {
      process.env.PATH = savedPath;
      delete process.env.SSH_AUTH_SOCK;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
