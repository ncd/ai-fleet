import path from 'node:path';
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
}

/** Returns a rejection reason, or null when the assignment is allowed. */
export function checkAssignment(policy: LocalPolicy, a: SessionAssignment, activeCount: number): string | null {
  if (policy.paused) return 'policy:paused';
  if (!policy.allowedModes.includes(a.mode)) return 'policy:mode';
  if (!policy.agents.includes(a.spec.agent)) return 'policy:agent';
  if (!isInsideRoots(a.spec.workspace, policy.workspaceRoots)) return 'policy:workspace';
  if (activeCount >= policy.maxConcurrency) return 'policy:concurrency';
  return null;
}

export function isInsideRoots(workspace: string, roots: string[]): boolean {
  if (!path.isAbsolute(workspace)) return false;
  const ws = path.resolve(workspace);
  return roots.some((r) => {
    const root = path.resolve(r);
    return ws === root || ws.startsWith(root + path.sep);
  });
}
