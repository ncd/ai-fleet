import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ensureGitHome, GitError, runGit } from '../src/agent/git/run.ts';

// O8C-4 R1: a Git timeout must kill everything that Git spawned, not only `git` itself. A transport
// child (`ssh`, `git-remote-https`) that outlived `git` could finish a push after the permit expired.

/** Only real PIDs: `process.kill(0 or negative, …)` would signal the test runner's own process group. */
const alive = (pid: number) => { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('O8C-4 R1 Git timeout kills the whole process group', () => {
  let dir: string;
  let home: string;
  let pidFile: string;
  const seen: number[] = [];
  /** Writes a stand-in for `ssh`: answers Git's `-G` variant probe at once; on the real connection it
   *  records its PID, runs `extra`, then hangs (exec keeps the PID) without touching the network. */
  const fakeSsh = (name: string, extra = '') => {
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/sh\n[ "$1" = -G ] && exit 0\necho $$ > '${pidFile}'\n${extra}exec sleep 30\n`, { mode: 0o700 });
    return file;
  };
  const helperPid = () => {
    assert.ok(existsSync(pidFile), 'git started the helper');
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(pid) && pid > 0, `helper PID recorded (${pid})`);
    seen.push(pid);
    return pid;
  };
  const gone = async (pid: number) => { for (let i = 0; i < 100 && alive(pid); i++) await sleep(50); return !alive(pid); };

  before(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'fleet-git-timeout-'));
    home = ensureGitHome(dir);
    pidFile = path.join(dir, 'helper.pid');
  });
  after(() => {
    for (const pid of seen) if (alive(pid)) process.kill(pid, 'SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });

  it('a transport helper spawned by git is gone after git_timeout', async () => {
    // The 6 s timeout is also the margin for Git to start the helper on a loaded machine.
    rmSync(pidFile, { force: true });
    const started = Date.now();
    await assert.rejects(
      runGit({ home, cwd: dir, protocols: ['ssh'], env: { GIT_SSH_COMMAND: fakeSsh('hang-ssh.sh') }, timeoutMs: 6000 }, ['ls-remote', 'ssh://example.invalid/repo.git']),
      (e: unknown) => e instanceof GitError && e.code === 'git_timeout',
    );
    assert.ok(Date.now() - started < 15_000, 'runGit returned promptly after the timeout');
    const pid = helperPid();
    assert.equal(await gone(pid), true, `helper ${pid} must not survive the git timeout`);
  });

  it('a transport helper is gone after git_output_limit too', async () => {
    rmSync(pidFile, { force: true });
    // The real connection's stderr is Git's stderr: 200 bytes go over the 10-byte cap while the helper hangs.
    const noisy = fakeSsh('noisy-ssh.sh', `printf '%0200d\\n' 0 >&2\n`);
    const started = Date.now();
    await assert.rejects(
      runGit({ home, cwd: dir, protocols: ['ssh'], env: { GIT_SSH_COMMAND: noisy }, timeoutMs: 20_000, maxOutput: 10 }, ['ls-remote', 'ssh://example.invalid/repo.git']),
      (e: unknown) => e instanceof GitError && e.code === 'git_output_limit',
    );
    assert.ok(Date.now() - started < 15_000, 'runGit returned promptly after the output limit');
    const pid = helperPid();
    assert.equal(await gone(pid), true, `helper ${pid} must not survive the output-limit kill`);
  });

  it('a failed spawn rejects with git_failed (no uncaught error, no armed timer)', async () => {
    const started = Date.now();
    await assert.rejects(
      runGit({ home, cwd: path.join(dir, 'missing-dir'), timeoutMs: 60_000 }, ['status']),
      (e: unknown) => e instanceof GitError && e.code === 'git_failed',
    );
    assert.ok(Date.now() - started < 5_000);
  });

  it('a spawn without stdio (EMFILE) rejects with git_failed', () => {
    // In a separate Node with a low fd limit: fill the fd table, then free too few for Git's three pipes.
    const runTs = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/agent/git/run.ts');
    const probe = path.join(dir, 'emfile.mjs');
    writeFileSync(probe, `import { openSync, closeSync } from 'node:fs';
import { runGit } from ${JSON.stringify(pathToFileURL(runTs).href)};
const fds = [];
try { for (;;) fds.push(openSync('/dev/null', 'r')); } catch {}
closeSync(fds.pop()); closeSync(fds.pop());
let result;
try { await runGit({ home: ${JSON.stringify(home)}, timeoutMs: 60000 }, ['version']); result = 'resolved'; }
catch (e) { result = e.constructor.name + ':' + e.code; }
for (const fd of fds) closeSync(fd);
console.log(result);
`);
    const r = spawnSync('/bin/sh', ['-c', 'ulimit -n 256 && exec "$0" --disable-warning=ExperimentalWarning "$1"', process.execPath, probe], { encoding: 'utf8', timeout: 20_000 });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'GitError:git_failed');
  });
});
