import path from 'node:path';
import { isSha } from '../../shared/git.ts';
import type { Worktree } from './worktree.ts';
import { untrusted } from './run.ts';
import { worktreeGit } from './worktree.ts';

/**
 * O8b-5: checks the agent (not the AI) runs on the staged changes before it commits (decision A-7).
 * The result carries only a code and a count of offending files: never the matched text and never
 * paths (both may contain the secret), so it is safe for events, logs and the Hub.
 */

export const CHECK_LIMITS = { fileBytes: 5 * 1024 * 1024, totalBytes: 50 * 1024 * 1024, files: 2_000 } as const;

export type CheckCode =
  | 'git_path' // a path through `.git` (or an NTFS alias of it)
  | 'submodule' // a gitlink or `.gitmodules`
  | 'symlink_escape' // a symlink that is absolute or leaves the worktree
  | 'workflow_change' // `.github/workflows/*`: the credential has no Workflows permission (D20)
  | 'hook_file' // an executable file in a conventional hooks directory
  | 'too_many_files'
  | 'total_too_large'
  | 'file_too_large'
  | 'secret_detected';

export type CheckResult = { ok: true; files: number } | { ok: false; code: CheckCode; files: number };

export interface StagedEntry {
  path: string;
  /** Git mode of the new version: 100644, 100755, 120000 (symlink), 160000 (gitlink). */
  mode: string;
  size: number;
  /** Blob content (the link target for symlinks); omitted when the file is over the size limit. */
  content?: Buffer;
}

/** A-7 pattern families. Each is a high-signal shape; generic assignments need a long, mixed literal. */
export const SECRET_PATTERNS: readonly { family: string; re: RegExp }[] = [
  { family: 'github', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/ },
  { family: 'aws', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { family: 'aws_secret', re: /aws_secret_access_key\s*[:=]\s*["']?[A-Za-z0-9/+=]{40}/i },
  { family: 'private_key', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { family: 'slack', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}|hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{16,}/ },
  { family: 'anthropic', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { family: 'openai', re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{32,}/ },
  { family: 'assignment', re: /(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)["']?\s*[:=]\s*["']([^"'\s]{16,})["']/gi },
];

/** True when a quoted literal looks like a real credential (not a placeholder or a word). */
function credentialLike(v: string): boolean {
  if (/[<>{}$]|^x+$|changeme|example|placeholder|your[_-]/i.test(v)) return false;
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((r) => r.test(v)).length;
  return classes >= 2;
}

/** Whether `text` contains a secret of any A-7 family. Returns only a boolean. */
export function containsSecret(text: string): boolean {
  for (const { family, re } of SECRET_PATTERNS) {
    if (family !== 'assignment') {
      if (re.test(text)) return true;
      continue;
    }
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) if (credentialLike(m[1]!)) return true;
  }
  return false;
}

const GIT_COMPONENT = /^(?:\.git[. ]*|git~\d+)$/i;

function badPathKind(p: string, mode: string): CheckCode | null {
  const parts = p.split('/');
  if (parts.some((c) => GIT_COMPONENT.test(c))) return 'git_path';
  if (mode === '160000' || p.toLowerCase() === '.gitmodules') return 'submodule';
  if (/^\.github\/workflows\//i.test(p)) return 'workflow_change';
  if (mode === '100755' && /^(?:\.githooks|\.husky|\.git-hooks)\//i.test(p)) return 'hook_file';
  return null;
}

function symlinkEscapes(p: string, target: string): CheckCode | null {
  if (!target || target.includes('\0') || /^[/\\]|^[a-z]:/i.test(target)) return 'symlink_escape';
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(p), target.replace(/\\/g, '/')));
  if (resolved === '..' || resolved.startsWith('../') || resolved === '.') return 'symlink_escape';
  if (resolved.split('/').some((c) => GIT_COMPONENT.test(c))) return 'git_path';
  return null;
}

/** The checks, as a pure function of the staged additions/modifications (deletions are not passed). */
export function checkChanges(entries: readonly StagedEntry[]): CheckResult {
  const fail = (code: CheckCode, files: number): CheckResult => ({ ok: false, code, files });
  const count = (fn: (e: StagedEntry) => boolean) => entries.filter(fn).length;
  // Structural problems first: they are never fixable by trimming content.
  for (const code of ['git_path', 'submodule', 'workflow_change', 'hook_file'] as const) {
    const n = count((e) => badPathKind(e.path, e.mode) === code);
    if (n) return fail(code, n);
  }
  const links = entries.filter((e) => e.mode === '120000');
  for (const code of ['git_path', 'symlink_escape'] as const) {
    const n = links.filter((e) => symlinkEscapes(e.path, e.content?.toString('utf8') ?? '') === code).length;
    if (n) return fail(code, n);
  }
  if (entries.length > CHECK_LIMITS.files) return fail('too_many_files', entries.length);
  const total = entries.reduce((a, e) => a + e.size, 0);
  if (total > CHECK_LIMITS.totalBytes) return fail('total_too_large', entries.length);
  const big = count((e) => e.size > CHECK_LIMITS.fileBytes || (e.mode !== '120000' && e.content === undefined));
  if (big) return fail('file_too_large', big);
  // Secrets are ASCII-shaped: decoding keeps them intact in binary files too.
  const secrets = count((e) => containsSecret(e.content!.toString('utf8')));
  if (secrets) return fail('secret_detected', secrets);
  return { ok: true, files: entries.length };
}

/**
 * The staged additions and modifications against `parentSha`, read from the cache through the
 * O8b-4A guarded runner. Large blobs are not read (only their size).
 */
export async function stagedChanges(home: string, wt: Pick<Worktree, 'path' | 'cache' | 'gitDir'>, parentSha: string): Promise<StagedEntry[]> {
  if (!isSha(parentSha)) throw new Error('stagedChanges: parentSha must be a full SHA');
  const git = (args: string[], maxOutput?: number) => worktreeGit(home, wt, args, maxOutput ? { maxOutput } : {});
  const raw = await git(['diff', '--cached', '--raw', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff', '--no-textconv', parentSha, '--'], 64 * 1024 * 1024);
  const fields = raw.split('\0');
  const changed: { path: string; mode: string; sha: string }[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const meta = fields[i]!;
    const p = fields[i + 1]!;
    if (!meta.startsWith(':')) break;
    const [, newMode, , newSha, status] = meta.slice(1).split(' ');
    if (status === 'D') continue;
    changed.push({ path: p, mode: newMode!, sha: newSha! });
  }
  if (!changed.length) return [];
  if (changed.length > CHECK_LIMITS.files) return changed.map((c) => ({ path: c.path, mode: c.mode, size: 0 }));
  const tree = (await git(['write-tree'])).trim();
  const sizes = new Map<string, number>();
  for (const line of (await git(['ls-tree', '-r', '-l', '-z', '--full-tree', tree], 64 * 1024 * 1024)).split('\0')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const size = Number(line.slice(0, tab).trim().split(/\s+/)[3]);
    sizes.set(line.slice(tab + 1), Number.isFinite(size) ? size : 0);
  }
  const out: StagedEntry[] = [];
  for (const c of changed) {
    const size = sizes.get(c.path) ?? 0;
    const e: StagedEntry = { path: c.path, mode: c.mode, size };
    if (c.mode !== '160000' && size <= CHECK_LIMITS.fileBytes) {
      e.content = Buffer.from(await git(['cat-file', 'blob', untrusted(c.sha)], CHECK_LIMITS.fileBytes + 1024), 'utf8');
    }
    out.push(e);
  }
  return out;
}
