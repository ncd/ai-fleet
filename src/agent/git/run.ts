import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * O8b: the only way the Native Agent runs Git (plan-o8 16.2.1). Repository content is untrusted:
 * - no shell; argv only; untrusted values never become options (`untrusted()`);
 * - only agent-owned configuration is read: no system config, a fleet-only global config, and the
 *   repo/cache config that the agent itself writes (Git never fetches config from a remote) — so
 *   filter, textconv and merge drivers are never defined and a repo's .gitattributes stays inert;
 * - command-line overrides beat any repo config: hooks off, fsmonitor off, no submodule recursion,
 *   no signing, no credential helpers (a later publish step adds exactly one), no `file`/`ext`
 *   transports and only explicitly allowed protocols;
 * - an allowlisted environment: never SSH_AUTH_SOCK, askpass helpers or tokens from the agent's env.
 * No network or credential is used here; callers decide the transport (O8b-3) and credentials (O8c).
 */

export const SAFE_CONFIG: readonly string[] = [
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  'core.attributesFile=/dev/null',
  'core.askPass=',
  'core.sshCommand=ssh -o BatchMode=yes',
  'credential.helper=',
  'submodule.recurse=false',
  'fetch.recurseSubmodules=false',
  'protocol.allow=never',
  'protocol.file.allow=never',
  'protocol.ext.allow=never',
  'commit.gpgsign=false',
  'tag.gpgsign=false',
  'gc.auto=0',
  'maintenance.auto=false',
  'advice.detachedHead=false',
  'init.defaultBranch=main',
];

/** Transports a caller may enable. `file` and `ext` can never be enabled. */
export type GitProtocol = 'https' | 'ssh' | 'git' | 'http';

export interface GitRunOptions {
  /** Directory Git runs in (a worktree), or omitted with `gitDir`. */
  cwd?: string;
  /** For bare caches and worktree admin dirs: passed as `--git-dir`. */
  gitDir?: string;
  /** With `gitDir`: passed as `--work-tree` (worktrees never use their AI-writable `.git` file). */
  workTree?: string;
  /** The fleet Git home (see `ensureGitHome`): HOME and the fleet-only global config. */
  home: string;
  /** Allowed transports for this command (default: https and ssh). */
  protocols?: readonly GitProtocol[];
  /** Extra `-c key=value` overrides from the agent itself (never from repo content or the Hub). */
  config?: readonly string[];
  /** Extra environment from the agent itself (e.g. GIT_SSH_COMMAND for a deploy key, O8c). */
  env?: Record<string, string>;
  timeoutMs?: number;
  /** stdout cap in bytes (default 4 MB). */
  maxOutput?: number;
}

export type GitErrorCode = 'git_failed' | 'git_timeout' | 'git_output_limit' | 'git_unsafe_arg' | 'git_tampered';

export class GitError extends Error {
  readonly code: GitErrorCode;
  readonly exitCode: number | null;
  /** Local diagnostics only: never sent to the Hub (it may echo repository content). */
  readonly stderr: string;
  /** Local diagnostics only (e.g. `push --porcelain` results on a rejected push). */
  readonly stdout: string;
  constructor(code: GitErrorCode, message: string, exitCode: number | null = null, stderr = '', stdout = '') {
    super(message);
    this.code = code;
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.stdout = stdout;
  }
}

/** Marks a value that came from outside the agent (a ref, path or SHA): it can never be an option. */
export function untrusted(v: string): string {
  if (typeof v !== 'string' || !v || v.startsWith('-') || v.includes('\0') || /[\r\n]/.test(v)) {
    throw new GitError('git_unsafe_arg', 'refused an argument that could be read as an option');
  }
  return v;
}

/** The fleet Git home: `<stateDir>/git-home` (0700) with a minimal fleet-only global config. */
export function ensureGitHome(stateDir: string): string {
  const home = path.join(stateDir, 'git-home');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  const cfg = path.join(home, 'gitconfig');
  if (!existsSync(cfg)) writeFileSync(cfg, '# AI Fleet: fleet-only global Git config (no helpers, drivers or hooks)\n[core]\n\thooksPath = /dev/null\n', { mode: 0o600 });
  return home;
}

/** The child's complete environment (allowlist; nothing else from the agent's own env). */
export function gitEnv(opts: Pick<GitRunOptions, 'home' | 'env'>): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: 'C',
    LC_ALL: 'C',
    HOME: opts.home,
    XDG_CONFIG_HOME: opts.home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: path.join(opts.home, 'gitconfig'),
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
  };
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (!/^GIT_(SSH_COMMAND|AUTHOR_NAME|AUTHOR_EMAIL|COMMITTER_NAME|COMMITTER_EMAIL|AUTHOR_DATE|COMMITTER_DATE|INDEX_FILE)$/.test(k)) {
      throw new GitError('git_unsafe_arg', `environment variable ${k} is not allowed for Git`);
    }
    env[k] = v;
  }
  return env;
}

/** The full argv (before the subcommand): safe overrides, allowed protocols, agent overrides. */
export function gitArgs(opts: GitRunOptions, args: readonly string[]): string[] {
  const protocols = opts.protocols ?? ['https', 'ssh'];
  const c: string[] = [];
  for (const kv of [...SAFE_CONFIG, ...protocols.map((p) => `protocol.${p}.allow=always`), ...(opts.config ?? [])]) c.push('-c', kv);
  return [...(opts.gitDir ? [`--git-dir=${opts.gitDir}`] : []), ...(opts.workTree ? [`--work-tree=${opts.workTree}`] : []), ...c, ...args];
}

/** Run one Git command; resolves with stdout, rejects with a GitError (stderr kept for local logs only). */
export function runGit(opts: GitRunOptions, args: readonly string[]): Promise<string> {
  for (const p of opts.protocols ?? []) if ((p as string) === 'file' || (p as string) === 'ext') return Promise.reject(new GitError('git_unsafe_arg', `protocol ${p} can never be enabled`));
  const maxOutput = opts.maxOutput ?? 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    execFile('git', gitArgs(opts, args), {
      cwd: opts.cwd ?? (opts.gitDir ? path.dirname(opts.gitDir) : undefined),
      env: gitEnv(opts),
      timeout: opts.timeoutMs ?? 120_000,
      killSignal: 'SIGKILL',
      maxBuffer: maxOutput,
      windowsHide: true,
      encoding: 'utf8',
    }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: unknown };
      const tail = String(stderr ?? '').slice(-2000);
      if (e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new GitError('git_output_limit', `git ${args[0]}: output over ${maxOutput} bytes`));
      if (e.killed || e.signal === 'SIGKILL') return reject(new GitError('git_timeout', `git ${args[0]}: timed out`));
      reject(new GitError('git_failed', `git ${args[0]} failed`, typeof e.code === 'number' ? e.code : null, tail, String(stdout ?? '').slice(-4000)));
    });
  });
}
