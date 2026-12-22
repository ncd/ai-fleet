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
  git?: {
    repos: { repo: string; access: RepoAccess; remote?: string }[];
    /** O8c-2: a 0600 file with the node's Git token (D20), used only by the agent's fetch/push over https. */
    credentialFile?: string;
    /** O8c-2b: a read-only deploy key and pinned host keys for fetching over ssh (Docker, D21). Never used to push. */
    sshKeyFile?: string;
    knownHostsFile?: string;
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
