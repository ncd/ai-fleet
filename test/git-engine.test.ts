import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ensureGitHome, gitEnv, GitError, runGit, untrusted, type GitRunOptions } from '../src/agent/git/run.ts';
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
