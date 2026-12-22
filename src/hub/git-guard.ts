import { isSha, isValidFleetBranch, normalizeRepo, sameShaAlgorithm } from '../shared/git.ts';

/**
 * O8a transition guard for node Git claims (D-O8a.3, D15).
 *
 * A node may only CLAIM three states, along this chain:
 *   pending ──workspace──▶ workspace_ready ──commit──▶ local_committed ──push──▶ publish_claimed
 *                                                    ▲         │ commit (new head)      │
 *                                                    └─────────┴────────────────────────┘
 * Everything else — remote_published, publish_unverified, reviewed, merged, failed, abandoned —
 * is set only by the Hub (later: the O8d verifier). Informational kinds (sync, completion,
 * failed) are recorded but never change state. Replays are refused by the chain itself:
 * a commit must name the current head (or base) as its parent, a push must name the current head.
 *
 * Each attempt has its own chain (fencing): the Hub binds the workspace to the attempt's session when
 * it dispatches, resetting node-claimed state to `pending` with no head, so a retry never inherits the
 * previous attempt's local commits. Claims from any other session are refused before this guard.
 */
export type GitState = 'pending' | 'workspace_ready' | 'local_committed' | 'publish_claimed' | 'remote_published'
  | 'publish_unverified' | 'reviewed' | 'merged' | 'failed' | 'abandoned';
export const NODE_CLAIMABLE: readonly GitState[] = ['workspace_ready', 'local_committed', 'publish_claimed'];
/** States a new attempt may restart from (node claims are unverified; Hub-set states are not reset). */
export const ATTEMPT_RESETTABLE: readonly GitState[] = ['pending', ...NODE_CLAIMABLE];
export const GIT_EVENT_KINDS = ['workspace', 'commit', 'push', 'sync', 'completion', 'failed'] as const;
export type GitEventKind = (typeof GIT_EVENT_KINDS)[number];

export interface GitClaim {
  kind: GitEventKind;
  repo: string;
  branch: string;
  baseSha?: string;
  headSha?: string;
  parentSha?: string;
  files?: number;
  insertions?: number;
  deletions?: number;
  stage?: string;
  reason?: string;
}

export interface WorkspaceRow { repo: string; branch: string; state: GitState; base_sha: string | null; head_sha: string | null }

const int = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) < 1e9 ? (v as number) : undefined);
/** Machine codes only (e.g. `fetch`, `secret_scan:blocked`): never free text, paths or content. */
const code = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max && /^[a-z][a-z0-9_:.-]*$/.test(v) ? v : undefined);

/** Bounded, typed copy of a node's Git event; anything else (content, paths, tokens) is dropped. */
export function sanitizeGitClaim(d: Record<string, unknown>): GitClaim | { error: string } {
  const kind = d.kind as GitEventKind;
  if (!GIT_EVENT_KINDS.includes(kind)) return { error: 'unknown_kind' };
  const repo = normalizeRepo(d.repo);
  // The branch must have the exact Hub-built shape; nothing else (free text, other refs) is stored.
  if (!repo || !isValidFleetBranch(d.branch)) return { error: 'bad_repo_or_branch' };
  const out: GitClaim = { kind, repo, branch: d.branch };
  for (const k of ['baseSha', 'headSha', 'parentSha'] as const) {
    if (d[k] === undefined) continue;
    if (!isSha(d[k])) return { error: `bad_${k}` };
    out[k] = d[k] as string;
  }
  for (const k of ['files', 'insertions', 'deletions'] as const) if (int(d[k]) !== undefined) out[k] = int(d[k]);
  if (code(d.stage, 40)) out.stage = code(d.stage, 40);
  if (code(d.reason, 80)) out.reason = code(d.reason, 80);
  return out;
}

/** Apply a node claim to a workspace: the new state/head, or why it is refused. */
export function applyGitClaim(ws: WorkspaceRow, c: GitClaim): { state: GitState; headSha: string | null } | { refused: string } {
  if (c.repo !== ws.repo) return { refused: 'repo_mismatch' };
  if (c.branch !== ws.branch) return { refused: 'branch_mismatch' }; // the node never picks the branch
  // One object-id algorithm per chain: every SHA in a claim must match the base (SHA-1 or SHA-256).
  if (!ws.base_sha) return { refused: 'base_sha_unresolved' };
  for (const sha of [c.baseSha, c.headSha, c.parentSha]) if (sha && !sameShaAlgorithm(sha, ws.base_sha)) return { refused: 'sha_algorithm_mismatch' };
  switch (c.kind) {
    case 'workspace':
      if (ws.state !== 'pending') return { refused: `workspace_claim_in_state_${ws.state}` };
      if (c.baseSha !== ws.base_sha) return { refused: 'base_sha_mismatch' };
      return { state: 'workspace_ready', headSha: null };
    case 'commit': {
      if (!['workspace_ready', 'local_committed', 'publish_claimed'].includes(ws.state)) return { refused: `commit_claim_in_state_${ws.state}` };
      const parent = ws.head_sha ?? ws.base_sha;
      if (!c.headSha || !c.parentSha) return { refused: 'commit_without_shas' };
      if (c.parentSha !== parent) return { refused: 'parent_mismatch' }; // stale or replayed commit
      if (c.headSha === parent) return { refused: 'empty_commit' };
      return { state: 'local_committed', headSha: c.headSha };
    }
    case 'push':
      if (ws.state !== 'local_committed') return { refused: `push_claim_in_state_${ws.state}` };
      if (c.headSha !== ws.head_sha) return { refused: 'head_mismatch' }; // stale or replayed push
      return { state: 'publish_claimed', headSha: ws.head_sha };
    default:
      return { state: ws.state, headSha: ws.head_sha }; // informational: recorded, no transition
  }
}
