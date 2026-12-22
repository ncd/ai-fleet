import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeRepo } from '../../shared/git.ts';
import { GitHubError, repoPath, type GitHubClient } from './client.ts';

/**
 * DG-D23B (G2RO-F2): an **owner attestation** that a ruleset has no bypass actors.
 *
 * GitHub hides `bypass_actors` from a read-only App (Administration: read), so the Hub cannot verify
 * that part of D23 through the API. The owner looks at the ruleset on GitHub and attests it. This is
 * the owner's statement, **not** an API verification of `bypass_actors`.
 *
 * - Stored on the Hub host in `<data dir>/ruleset-attestations.json` (0600, Hub user). No database.
 * - Bound to repo, ruleset id and the ruleset's `updated_at` as GitHub reports it, plus when and by
 *   which owner. The CLI attests only the exact version the owner was shown. Assumption, to be confirmed
 *   on real GitHub (G2-ro T10c): every ruleset edit, including a bypass-list-only edit, moves `updated_at`;
 *   a moved `updated_at` makes the attestation stop matching.
 * - Used only when GitHub hides `bypass_actors`. If GitHub shows them, the API answer wins.
 * - Everything else in D23 (active enforcement, the three rules) is still verified on GitHub.
 * - Fail closed: a missing, stale or unreadable attestation (bad mode, owner, JSON) blocks publishing.
 */

export const ATTESTATION_FILE = 'ruleset-attestations.json';
export const NO_BYPASS = 'no_bypass_actors';
const MAX_BYTES = 256 * 1024;

export interface RulesetAttestation {
  repo: string;
  rulesetId: number;
  /** The ruleset's `updated_at`, exactly as GitHub returned it when the owner attested. */
  updatedAt: string;
  /** ISO time of the attestation. */
  attestedAt: string;
  /** The owner who attested (the tenant owner's email). */
  owner: string;
  statement: typeof NO_BYPASS;
}

export class AttestationError extends Error {}

export type AttestationResult =
  | { ok: true; attestation: RulesetAttestation }
  | { ok: false; reason: 'unattested' | 'stale' | 'invalid_file' };

/** What D23 asks: is this ruleset, at this `updated_at`, attested by the owner? */
export type AttestationLookup = (repo: string, rulesetId: number, updatedAt: string) => AttestationResult;

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function valid(a: unknown): a is RulesetAttestation {
  const x = a as Record<string, unknown>;
  return !!x && typeof x === 'object'
    && typeof x.repo === 'string' && normalizeRepo(x.repo) === x.repo
    && Number.isInteger(x.rulesetId) && (x.rulesetId as number) > 0
    && typeof x.updatedAt === 'string' && ISO.test(x.updatedAt)
    && typeof x.attestedAt === 'string' && ISO.test(x.attestedAt)
    && typeof x.owner === 'string' && x.owner.length > 0 && x.owner.length <= 320
    && x.statement === NO_BYPASS;
}

/** All attestations in the file; [] when it does not exist. Throws AttestationError on anything unsafe or malformed. */
export function readAttestations(file: string): RulesetAttestation[] {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new AttestationError('the attestation file cannot be opened (a symlink or unreadable)');
  }
  let text: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new AttestationError('the attestation file must be a regular file');
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new AttestationError("the attestation file must be owned by the Hub's user");
    if ((st.mode & 0o077) !== 0) throw new AttestationError('the attestation file must not be accessible to group or others (chmod 600)');
    if (st.size > MAX_BYTES) throw new AttestationError('the attestation file is too large');
    text = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  let doc: { version?: unknown; attestations?: unknown };
  try {
    doc = JSON.parse(text);
  } catch {
    throw new AttestationError('the attestation file is not valid JSON');
  }
  if (doc?.version !== 1 || !Array.isArray(doc.attestations) || !doc.attestations.every(valid)) throw new AttestationError('the attestation file has an unexpected format');
  return doc.attestations as RulesetAttestation[];
}

/** A lookup over the file, read again on every call: the ruleset check and every publishing gate decision. */
export function fileAttestationLookup(file: string): AttestationLookup {
  return (repo, rulesetId, updatedAt) => {
    let list: RulesetAttestation[];
    try {
      list = readAttestations(file);
    } catch {
      return { ok: false, reason: 'invalid_file' };
    }
    const mine = list.filter((a) => a.repo === normalizeRepo(repo) && a.rulesetId === rulesetId);
    const exact = mine.find((a) => a.updatedAt === updatedAt);
    if (exact) return { ok: true, attestation: exact };
    return { ok: false, reason: mine.length ? 'stale' : 'unattested' };
  };
}

/** Add or replace the attestation for (repo, ruleset): written to a 0600 temp file, then renamed. */
export function writeAttestation(file: string, a: RulesetAttestation): void {
  if (!valid(a)) throw new AttestationError('invalid attestation');
  const list = readAttestations(file).filter((x) => !(x.repo === a.repo && x.rulesetId === a.rulesetId));
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify({ version: 1, attestations: [...list, a] }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, file);
}

export interface AttestPreview {
  repo: string;
  rulesetId: number;
  name: string;
  enforcement: string;
  rules: string[];
  updatedAt: string;
  /** `hidden`: GitHub does not show bypass actors to this App, so an owner attestation is needed. */
  bypassActors: 'hidden' | 'none' | 'present';
}

/**
 * What the owner is about to attest, read from GitHub (GET only). Refuses a ruleset that does not
 * apply to `main`, is not active, or whose bypass actors GitHub does show (then no attestation is
 * needed, or it would be false).
 */
export async function previewAttestation(client: GitHubClient, repo: string, rulesetId: number): Promise<AttestPreview> {
  const id = normalizeRepo(repo);
  if (!id) throw new AttestationError('invalid repo id');
  if (!Number.isInteger(rulesetId) || rulesetId <= 0) throw new AttestationError('invalid ruleset id');
  let rules: unknown;
  let rs: Record<string, unknown>;
  try {
    rules = (await client.get<unknown>(repoPath(id, 'rules/branches', 'main'))).data;
    rs = (await client.get<Record<string, unknown>>(repoPath(id, 'rulesets', String(rulesetId)))).data;
  } catch (err) {
    throw new AttestationError(`the ruleset could not be read from GitHub (${err instanceof GitHubError ? err.code : 'unexpected'})`);
  }
  if (!Array.isArray(rules) || !rules.some((r) => (r as { ruleset_id?: unknown }).ruleset_id === rulesetId)) throw new AttestationError(`ruleset ${rulesetId} does not apply to main`);
  if (!rs || rs.id !== rulesetId || typeof rs.updated_at !== 'string' || !ISO.test(rs.updated_at)) throw new AttestationError('unexpected ruleset response');
  if (rs.enforcement !== 'active') throw new AttestationError(`ruleset ${rulesetId} is not active (${String(rs.enforcement)})`);
  const types = (rules as { type?: unknown; ruleset_id?: unknown }[]).filter((r) => r.ruleset_id === rulesetId).map((r) => String(r.type)).sort();
  const bypass = Array.isArray(rs.bypass_actors) ? (rs.bypass_actors.length ? 'present' : 'none') : 'hidden';
  if (bypass === 'present') throw new AttestationError(`ruleset ${rulesetId} has bypass actors on GitHub; remove them first`);
  return { repo: id, rulesetId, name: String(rs.name ?? '').slice(0, 100), enforcement: 'active', rules: types, updatedAt: rs.updated_at, bypassActors: bypass };
}
