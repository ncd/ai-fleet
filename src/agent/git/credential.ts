import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * O8c-2: the node's Git credential (D20: one fine-grained PAT for one repo) reaches Git through a
 * helper the agent writes for one command, and nowhere else:
 * - the token lives in a 0600 file owned by the agent's user, named in local policy
 *   (`git.credentialFile`); the agent checks the file but never keeps, logs or sends the token;
 * - the helper is a tiny script in a private temp dir that answers `get` only for the expected host
 *   and protocol and reads the file itself, so the token is never in argv, env or Git config;
 * - `credential.helper=` first clears every other helper (osxkeychain, the user's store…).
 * It is used only by the agent's own fetch/push subprocesses, never in an AI session's env.
 */

export class CredentialError extends Error {}

const TOKEN = /^[A-Za-z0-9_-]{20,255}$/;

/** Throws unless the file is a regular 0600/0400 file owned by this process's user with one token line. */
export function checkCredentialFile(file: string): void {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new CredentialError('git.credentialFile must be an absolute path');
  let st;
  try {
    st = lstatSync(file);
  } catch {
    throw new CredentialError('git.credentialFile does not exist');
  }
  if (!st.isFile()) throw new CredentialError('git.credentialFile must be a regular file (not a symlink)');
  if ((st.mode & 0o077) !== 0) throw new CredentialError('git.credentialFile must not be readable by group or others (chmod 600)');
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new CredentialError("git.credentialFile must be owned by the agent's user");
  if (st.size > 1024) throw new CredentialError('git.credentialFile is too large');
  // Checked, not kept: the value goes out of scope here.
  if (!TOKEN.test(readFileSync(file, 'utf8').trim())) throw new CredentialError('git.credentialFile must hold a single token');
}

export interface CredentialHelper {
  /** `-c` overrides for the Git subprocess. */
  config: string[];
  /** Remove the helper (always call, in `finally`). */
  dispose(): void;
}

/**
 * A one-command credential helper for `url` (https or http only; ssh uses keys, git:// has no auth).
 * `tmpRoot` is a private directory of the agent (e.g. `<stateDir>/git`).
 */
export function credentialHelper(file: string, url: string, tmpRoot: string): CredentialHelper {
  checkCredentialFile(file);
  const u = new URL(url);
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new CredentialError('a credential is only used over https');
  const host = u.port ? `${u.hostname}:${u.port}` : u.hostname;
  if (!/^[a-z0-9.-]+(:\d+)?$/i.test(host) || !/^[^'\n\0]+$/.test(file)) throw new CredentialError('unsafe host or credential path');
  const dir = mkdtempSync(path.join(tmpRoot, 'cred-'));
  chmodSync(dir, 0o700);
  const helper = path.join(dir, 'helper.sh');
  const protocol = u.protocol.slice(0, -1);
  writeFileSync(helper, [
    '#!/bin/sh',
    '# AI Fleet one-command Git credential helper: answers only `get` for one host.',
    '[ "$1" = get ] || exit 0',
    'h=; p=',
    'while IFS= read -r line; do',
    '  [ -z "$line" ] && break',
    '  case "$line" in host=*) h="${line#host=}";; protocol=*) p="${line#protocol=}";; esac',
    'done',
    `[ "$h" = '${host}' ] && [ "$p" = '${protocol}' ] || exit 0`,
    'echo username=x-access-token',
    `printf 'password=%s\\n' "$(head -n 1 '${file}' | tr -d '\\r\\n ')"`,
    '',
  ].join('\n'), { mode: 0o700 });
  return {
    config: ['credential.helper=', `credential.helper=!'${helper}'`, 'credential.useHttpPath=false', 'credential.interactive=false'],
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * O8c-2b: a read-only SSH deploy key (D21, Docker nodes) for the agent's fetch over ssh only.
 * Same file rules as the token; host keys are pinned (no TOFU, no agent, no user ssh config).
 * The paths go into GIT_SSH_COMMAND (shell-parsed by Git), so only plain path characters pass.
 */
const PLAIN_PATH = /^\/[A-Za-z0-9._\/-]+$/;

export function checkSshFiles(keyFile: string, knownHostsFile: string): void {
  for (const [f, what] of [[keyFile, 'git.sshKeyFile'], [knownHostsFile, 'git.knownHostsFile']] as const) {
    if (typeof f !== 'string' || !PLAIN_PATH.test(f) || f.includes('..')) throw new CredentialError(`${what} must be an absolute path of plain characters`);
    let st;
    try {
      st = lstatSync(f);
    } catch {
      throw new CredentialError(`${what} does not exist`);
    }
    if (!st.isFile()) throw new CredentialError(`${what} must be a regular file (not a symlink)`);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid() && f === keyFile) throw new CredentialError("git.sshKeyFile must be owned by the agent's user");
    if (f === keyFile && (st.mode & 0o077) !== 0) throw new CredentialError('git.sshKeyFile must not be readable by group or others (chmod 600)');
    if (f === knownHostsFile && (st.mode & 0o022) !== 0) throw new CredentialError('git.knownHostsFile must not be writable by group or others');
    if (st.size > 16 * 1024) throw new CredentialError(`${what} is too large`);
  }
}

/** `GIT_SSH_COMMAND` for one fetch: this key only, pinned host keys, no agent, no prompts. */
export function sshFetchEnv(keyFile: string, knownHostsFile: string): { GIT_SSH_COMMAND: string } {
  checkSshFiles(keyFile, knownHostsFile);
  return {
    GIT_SSH_COMMAND: ['ssh', '-F', '/dev/null', '-i', keyFile, '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${knownHostsFile}`, '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'PasswordAuthentication=no',
      '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes'].join(' '),
  };
}
