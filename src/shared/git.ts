/**
 * O8a Git contracts shared by the Hub and the Native Agent. Pure functions only: no Git
 * commands, no network, no credentials. Repo content and node claims are untrusted input.
 */

/** Canonical repo id: `github.com/<owner>/<name>` (owner and name lowercased). */
export type RepoId = string;

const OWNER = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}$/; // GitHub user/org rules
const NAME = /^[a-z0-9._-]{1,100}$/;

/**
 * Accepts exactly `github.com/<owner>/<name>` (any case). Refuses schemes, credentials, ports,
 * `.git`, extra path segments, `.`/`..`, lookalike hosts and non-ASCII. Returns null if invalid.
 */
export function normalizeRepo(raw: unknown): RepoId | null {
  if (typeof raw !== 'string' || raw.length > 160 || !/^[\x21-\x7e]+$/.test(raw)) return null;
  const parts = raw.split('/');
  if (parts.length !== 3 || parts[0]!.toLowerCase() !== 'github.com') return null;
  const owner = parts[1]!.toLowerCase();
  const name = parts[2]!.toLowerCase();
  if (!OWNER.test(owner) || !NAME.test(name) || name === '.' || name === '..' || name.endsWith('.git')) return null;
  return `github.com/${owner}/${name}`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** D-O8a.2: the Hub builds every task branch as `fleet/<full job uuid>/<task id>`. */
export function taskBranch(jobId: string, taskId: string): string {
  if (!UUID.test(jobId) || !UUID.test(taskId)) throw new Error('taskBranch: job and task ids must be UUIDs');
  return `fleet/${jobId}/${taskId}`;
}

/** Exactly the shape the Hub builds — nothing else is a valid fleet branch. */
export function isValidFleetBranch(branch: unknown): branch is string {
  if (typeof branch !== 'string') return false;
  const m = branch.match(/^fleet\/([^/]+)\/([^/]+)$/);
  return !!m && UUID.test(m[1]!) && UUID.test(m[2]!) && isSafeRefName(`refs/heads/${branch}`);
}

/** `git check-ref-format` rules (subset sufficient for refs we accept), as defence in depth. */
export function isSafeRefName(ref: string): boolean {
  if (!ref || ref.length > 255 || ref.endsWith('/') || ref.endsWith('.') || ref.includes('//') || ref.includes('..') || ref.includes('@{') || ref === '@') return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(ref)) return false;
  return ref.split('/').every((c) => c !== '' && !c.startsWith('.') && !c.startsWith('-') && !c.endsWith('.lock'));
}

/** D-O8a.6: SHA-1 (40 hex) and SHA-256 (64 hex) object ids, lowercase. */
export function isSha(v: unknown): v is string {
  return typeof v === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v);
}

/** Same object-id algorithm (SHA-1 vs SHA-256) — a chain never mixes them. */
export function sameShaAlgorithm(a: string, b: string): boolean {
  return a.length === b.length;
}

/**
 * A base ref the owner/orchestrator may ask for: a plain branch name or a full lowercase commit SHA.
 * Refused: symbolic refs (HEAD, FETCH_HEAD, …, `@`), full ref paths (`refs/…`), fleet branches
 * (`fleet/…`, another task's output is never a base by name) and SHA-looking hex that is not a valid
 * lowercase SHA (uppercase, abbreviated) — it would otherwise be resolved as a branch name.
 */
export function isValidBaseRef(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 200) return false;
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(v)) return true; // isSha (not used here: it would narrow v to never)
  if (/^[0-9a-f]+$/i.test(v) && v.length >= 7) return false;
  if (/^[A-Z_]*HEAD$/.test(v) || v === '@') return false;
  const lower = v.toLowerCase();
  if (lower.startsWith('refs/') || lower === 'fleet' || lower.startsWith('fleet/')) return false;
  return isSafeRefName(`refs/heads/${v}`);
}

export type RepoAccess = 'read' | 'push-fleet';
export const REPO_ACCESS: readonly RepoAccess[] = ['read', 'push-fleet'];

/**
 * D-O8a.1: a Git task's repo must be in ALL three scopes. Any missing/empty scope → refused.
 * Returns null when allowed, or the name of the first scope that excludes it.
 */
export function repoScopeGap(repo: RepoId, scopes: { job: readonly string[] | undefined; installation: readonly string[] | undefined; nodes: readonly string[] | undefined }): 'job grant' | 'GitHub installation' | 'node allowlist' | null {
  if (!scopes.job?.includes(repo)) return 'job grant';
  if (!scopes.installation?.includes(repo)) return 'GitHub installation';
  if (!scopes.nodes?.includes(repo)) return 'node allowlist';
  return null;
}

/**
 * O8f-2: SHA-bound GitHub web links for a task branch (opened by the owner in a browser; the Hub
 * never calls them). `compare` shows exactly diffBase…head; `pr` is the task's PR, or GitHub's
 * "open a pull request" page for the branch. Null when the inputs are not verified values.
 */
export function gitLinks(w: { repo: string; branch: string; diffBaseSha: string | null; remoteHeadSha: string | null; prNumber?: number | null }): { compare: string | null; pr: string | null } {
  const id = normalizeRepo(w.repo);
  if (!id || !isValidFleetBranch(w.branch)) return { compare: null, pr: null };
  const web = `https://${id}`;
  const compare = isSha(w.diffBaseSha) && isSha(w.remoteHeadSha) ? `${web}/compare/${w.diffBaseSha}...${w.remoteHeadSha}` : null;
  const pr = Number.isInteger(w.prNumber) && (w.prNumber as number) > 0 ? `${web}/pull/${w.prNumber}`
    : isSha(w.remoteHeadSha) ? `${web}/compare/main...${w.branch.split('/').map(encodeURIComponent).join('/')}?expand=1` : null;
  return { compare, pr };
}
