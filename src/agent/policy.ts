import path from 'node:path';
import { isSha, isValidFleetBranch, normalizeRepo, type RepoAccess } from '../shared/git.ts';
import { remoteFor } from './git/cache.ts';
import { checkCredentialFile, checkSshFiles } from './git/credential.ts';
import type { ExecutionMode, SessionAssignment } from '../shared/types.ts';

/**
 * Node-local execution policy. Lives on the machine, is enforced by the agent, and cannot be
 * changed through the Hub — a compromised Hub still cannot run arbitrary work here.
 */
export interface LocalPolicy {
  paused?: boolean;
  allowedModes: ExecutionMode[];
  agents: string[];
  workspaceRoots: string[];
  maxConcurrency: number;
  /** Executables the script-runner driver may run (e.g. ["python3"]). */
  commands?: string[];
  /** Extra regexes redacted from every event the node sends. */
  redactPatterns?: string[];
  /**
   * O8a: repos this node may work on, and how (local decision; the Hub cannot change it).
   * `remote` (O8b, A-3) overrides the fetch URL for tests or SSH deploy keys; it stays local.
   */
  /**
   * O8b2-1 (D19): run AI CLIs through a fixed launcher, e.g. `["/usr/bin/sudo", "-n", "-u", "fleet-ai",
   * "/usr/local/libexec/fleet-ai-launch"]`, so the AI runs as another OS user than the agent (which
   * holds the Git credential). No shell; the CLI and its arguments follow the launcher's argv.
   */
  aiLauncher?: { command: string[]; uidProbe?: string[]; gid?: number };
  /**
   * DF-8: explicit owner waiver of D19/TG17 (owner decision 2026-12-23, for a dogfood node where a
   * second OS user cannot be created). With `'owner-waived'` and no aiLauncher, a node that holds
   * `git.credentialFile` and runs AI CLIs starts anyway (with a warning): the AI CLIs run as the
   * agent's own OS user and can read the Git credential. An aiLauncher, if set, still wins.
   */
  aiIsolation?: 'owner-waived';
  git?: {
    repos: { repo: string; access: RepoAccess; remote?: string }[];
    /** O8c-2: a 0600 file with the node's Git token (D20), used only by the agent's fetch/push over https. */
    credentialFile?: string;
    /** O8c-2b: a read-only deploy key and pinned host keys for fetching over ssh (Docker, D21). Never used to push. */
    sshKeyFile?: string;
    knownHostsFile?: string;
    /**
     * O8b2-3: numeric group shared by the agent's user and the AI user (e.g. `fleet-work`). New
     * worktrees get this group, directories 2770 and files 660/770, so the AI user can work in them;
     * caches and Git internals stay 0700 (agent only).
     */
    worktreeGid?: number;
  };
}

/** Returns a rejection reason, or null when the assignment is allowed. */
export function checkAssignment(policy: LocalPolicy, a: SessionAssignment, activeCount: number): string | null {
  if (policy.paused) return 'policy:paused';
  if (!policy.allowedModes.includes(a.mode)) return 'policy:mode';
  if (!policy.agents.includes(a.spec.agent)) return 'policy:agent';
  if (!isInsideRoots(a.spec.workspace, policy.workspaceRoots)) return 'policy:workspace';
  if (activeCount >= policy.maxConcurrency) return 'policy:concurrency';
  if (a.spec.git) {
    // O8a: the node re-checks every Git assignment against its own allowlist, before anything else.
    const g = a.spec.git;
    const repo = normalizeRepo(g.repo);
    const entry = repo ? (policy.git?.repos ?? []).find((r) => normalizeRepo(r.repo) === repo) : undefined;
    if (!entry) return 'policy:repo';
    if (g.publish === 'branch' && entry.access !== 'push-fleet') return 'policy:repo_access';
    if (!isValidFleetBranch(g.branch)) return 'policy:branch';
    if (!isSha(g.baseSha)) return 'policy:base_sha';
  }
  return null;
}

/** O8a: the node's allowlist as reported to the Hub (canonical ids; invalid entries refused at startup). */
export function gitRepos(policy: LocalPolicy): { repo: string; access: RepoAccess }[] {
  // Fail closed at start: a configured credential file must be private (the token is never echoed).
  if (policy.git?.credentialFile !== undefined) checkCredentialFile(policy.git.credentialFile);
  if (policy.git?.worktreeGid !== undefined && (!Number.isInteger(policy.git.worktreeGid) || policy.git.worktreeGid < 0)) throw new Error('git.worktreeGid must be a numeric group id');
  if (policy.git?.sshKeyFile !== undefined || policy.git?.knownHostsFile !== undefined) {
    if (!policy.git?.sshKeyFile || !policy.git?.knownHostsFile) throw new Error('git.sshKeyFile and git.knownHostsFile go together');
    checkSshFiles(policy.git.sshKeyFile, policy.git.knownHostsFile);
  }
  return (policy.git?.repos ?? []).map((r) => {
    const repo = normalizeRepo(r.repo);
    if (!repo || (r.access !== 'read' && r.access !== 'push-fleet')) throw new Error(`invalid policy.git.repos entry: ${JSON.stringify(r.repo).slice(0, 120)}`);
    if (r.remote !== undefined) {
      try {
        remoteFor(repo, r.remote);
      } catch {
        // The override may embed something private: name the repo, never echo the URL.
        throw new Error(`invalid policy.git.repos remote for ${repo}`);
      }
    }
    // The remote override is local only: never part of what the node reports.
    return { repo, access: r.access };
  });
}

/** O8b: the local remote override for a repo, if any (A-3). */
export function repoRemote(policy: LocalPolicy, repo: string): string | undefined {
  const id = normalizeRepo(repo);
  return id ? (policy.git?.repos ?? []).find((r) => normalizeRepo(r.repo) === id)?.remote : undefined;
}

export function isInsideRoots(workspace: string, roots: string[]): boolean {
  if (!path.isAbsolute(workspace)) return false;
  const ws = path.resolve(workspace);
  return roots.some((r) => {
    const root = path.resolve(r);
    return ws === root || ws.startsWith(root + path.sep);
  });
}

/** O8b2-1: validates the launcher (absolute program, plain arguments, no shell metacharacters needed). */
export function checkAiLauncher(l: LocalPolicy['aiLauncher']): string[] | null {
  if (l === undefined) return null;
  if (l?.uidProbe !== undefined) checkArgv(l.uidProbe, 'aiLauncher.uidProbe');
  if (l?.gid !== undefined && (!Number.isInteger(l.gid) || l.gid < 0)) throw new Error('aiLauncher.gid must be a numeric group id');
  const cmd = l?.command;
  if (!Array.isArray(cmd) || !cmd.length || cmd.length > 16) throw new Error('aiLauncher.command must be a non-empty argv list');
  if (!cmd.every((a) => typeof a === 'string' && a.length > 0 && a.length <= 512 && !/[\0\n\r]/.test(a))) throw new Error('aiLauncher.command has an invalid argument');
  if (!path.isAbsolute(cmd[0]!)) throw new Error('aiLauncher.command[0] must be an absolute path');
  return [...cmd];
}

/**
 * The CLI invocation through the launcher (A-17): the launcher IS the CLI (it execs a fixed program,
 * e.g. /opt/homebrew/bin/claude), so the configured CLI path is not passed; its fixed arguments are.
 */
export function applyLauncher(cli: { bin: string; binArgs?: string[] }, launcher: string[] | null): { bin: string; binArgs: string[] } {
  if (!launcher) return { bin: cli.bin, binArgs: [...(cli.binArgs ?? [])] };
  return { bin: launcher[0]!, binArgs: [...launcher.slice(1), ...(cli.binArgs ?? [])] };
}

function checkArgv(cmd: unknown, what: string): string[] {
  if (!Array.isArray(cmd) || !cmd.length || cmd.length > 16) throw new Error(`${what} must be a non-empty argv list`);
  if (!cmd.every((a) => typeof a === 'string' && a.length > 0 && a.length <= 512 && !/[\0\n\r]/.test(a))) throw new Error(`${what} has an invalid argument`);
  if (!path.isAbsolute(cmd[0] as string)) throw new Error(`${what}[0] must be an absolute path`);
  return [...(cmd as string[])];
}

/** Drivers that run an AI CLI process (the AI could read anything its OS user can). */
export const AI_CLI_DRIVERS: readonly string[] = ['claude-code'];

/**
 * O8b2-2 (TG17): a node that holds a write credential AND runs AI CLIs must run them as another OS
 * user. The launcher's UID probe must print a UID different from the agent's, else the agent refuses
 * to start (it never loads the credential). `run` executes an argv and returns stdout (injectable).
 * DF-8: `aiIsolation: 'owner-waived'` replaces the refusal with a warning; returns warnings to log.
 */
export async function verifyAiIsolation(policy: LocalPolicy, run: (argv: string[]) => Promise<string>, ownUid = process.getuid?.() ?? -1): Promise<string[]> {
  const waived = policy.aiIsolation !== undefined;
  if (waived && policy.aiIsolation !== 'owner-waived') throw new Error(`refusing to start: policy.aiIsolation must be 'owner-waived' when set (DF-8)`);
  const writes = policy.git?.credentialFile !== undefined;
  const ai = policy.agents.some((a) => AI_CLI_DRIVERS.includes(a));
  if (!writes || !ai) return [];
  const probe = policy.aiLauncher?.uidProbe;
  if (!policy.aiLauncher && waived) {
    return ['AI CLIs run as the agent\'s own OS user (aiIsolation: owner-waived, D19 waiver); they can read the node\'s Git credential'];
  }
  if (!policy.aiLauncher || !probe) {
    throw new Error('refusing to start: this node holds a Git write credential and runs AI CLIs, so policy.aiLauncher (with uidProbe) must run them as another OS user (D19/TG17)');
  }
  let out: string;
  try {
    out = (await run(checkArgv(probe, 'aiLauncher.uidProbe'))).trim();
  } catch {
    throw new Error('refusing to start: the aiLauncher uidProbe failed (is the AI user and its sudo rule set up?)');
  }
  if (!/^\d{1,10}$/.test(out)) throw new Error('refusing to start: the aiLauncher uidProbe did not print a UID');
  if (Number(out) === ownUid) throw new Error('refusing to start: AI CLIs would run as the agent\'s own OS user, which holds the Git write credential (TG17)');
  return waived ? ['policy.aiIsolation \'owner-waived\' is unused: aiLauncher runs AI CLIs as another OS user'] : [];
}
