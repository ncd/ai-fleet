import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DriverContext, DriverOutcome, SessionDriver } from '../driver.ts';

/**
 * Script-runner: a deterministic, NON-AI driver for real end-to-end runs without any model quota.
 * It executes an explicit task script in the session workspace:
 *
 *   write hello.py          ← relative path inside the workspace
 *   <<<
 *   print("Hello, World!")
 *   >>>
 *   run python3 hello.py    ← argv, no shell; command must be allowed by the node's local policy
 *
 * Every instruction of an interactive session is a new script (a new turn) in the same workspace.
 * Safety: no shell, command allowlist, paths confined to the workspace (no `..`, absolute paths or
 * symlinks), per-run timeout, output and file-size caps, and a minimal environment for children
 * (nothing inherited from the agent, so no credentials can leak into a script).
 */
export interface ScriptRunnerOptions {
  /** Executables allowed in `run` lines (basename match, e.g. ["python3"]). Empty = no runs. */
  allowedCommands: string[];
  runTimeoutMs?: number;
  maxOutputBytes?: number;
  maxFileBytes?: number;
  /** Generated files larger than this are reported without inline content. */
  maxArtifactBytes?: number;
}

export type ScriptAction = { kind: 'write'; path: string; content: string } | { kind: 'run'; argv: string[] };

export class ScriptError extends Error {}

/** Parse the task script. Throws ScriptError with a line number on malformed input. */
export function parseScript(text: string): ScriptAction[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const actions: ScriptAction[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('write ')) {
      const p = line.slice(6).trim();
      if (lines[i + 1]?.trim() !== '<<<') throw new ScriptError(`line ${i + 2}: expected "<<<" after "write ${p}"`);
      const body: string[] = [];
      let j = i + 2;
      for (; j < lines.length && lines[j]!.trim() !== '>>>'; j++) body.push(lines[j]!);
      if (j >= lines.length) throw new ScriptError(`line ${i + 1}: missing ">>>" to close "write ${p}"`);
      actions.push({ kind: 'write', path: p, content: body.join('\n') + '\n' });
      i = j;
    } else if (line.startsWith('run ')) {
      actions.push({ kind: 'run', argv: splitArgs(line.slice(4).trim(), i + 1) });
    } else {
      throw new ScriptError(`line ${i + 1}: expected "write <path>" or "run <command>" — this driver runs task scripts, it is not an AI`);
    }
  }
  if (!actions.length) throw new ScriptError('empty script: nothing to do');
  return actions;
}

/** Minimal argv splitting with single/double quotes. No shell features (no $, |, >, ;). */
export function splitArgs(s: string, lineNo = 0): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let has = false;
  for (const ch of s) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (quote) throw new ScriptError(`line ${lineNo}: unclosed quote`);
  if (has || cur) out.push(cur);
  if (!out.length) throw new ScriptError(`line ${lineNo}: empty run command`);
  return out;
}

/** Resolve a script path inside the workspace or throw. Rejects absolute paths, `..` and symlinks. */
export async function safePath(workspace: string, rel: string): Promise<string> {
  if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw new ScriptError(`path not allowed: ${rel}`);
  const root = await realpath(workspace);
  const target = path.resolve(root, rel);
  if (target !== root && !target.startsWith(root + path.sep)) throw new ScriptError(`path escapes the workspace: ${rel}`);
  // Walk existing components: none may be a symlink (it could point outside the workspace).
  let cur = root;
  for (const part of path.relative(root, target).split(path.sep)) {
    cur = path.join(cur, part);
    const st = await lstat(cur).catch(() => null);
    if (!st) break;
    if (st.isSymbolicLink()) throw new ScriptError(`symlinks are not allowed: ${rel}`);
  }
  return target;
}

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

export class ScriptRunnerDriver implements SessionDriver {
  readonly kind = 'execution' as const;
  opts: Required<ScriptRunnerOptions>;

  constructor(opts: ScriptRunnerOptions) {
    this.opts = { runTimeoutMs: 30_000, maxOutputBytes: 64 * 1024, maxFileBytes: 256 * 1024, maxArtifactBytes: 256 * 1024, ...opts };
  }

  async run(ctx: DriverContext): Promise<DriverOutcome> {
    const cp = (ctx.checkpoint ?? {}) as { turn?: number; done?: number };
    const turn = cp.turn ?? 1;
    let done = cp.done ?? 0;
    let actions: ScriptAction[];
    try {
      actions = parseScript(ctx.input ?? ctx.spec.prompt);
    } catch (err) {
      return { kind: 'failed', error: (err as Error).message };
    }
    const workspace = ctx.spec.workspace;
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    const before = await snapshot(workspace);
    const outputs: string[] = [];

    for (let i = done; i < actions.length; i++) {
      const stop = ctx.stopRequested();
      if (stop === 'cancel') return { kind: 'cancelled' };
      if (stop === 'pause') return { kind: 'paused', reason: ctx.pauseReason(), checkpoint: { turn, done: i } };
      const a = actions[i]!;
      try {
        if (a.kind === 'write') {
          const bytes = Buffer.byteLength(a.content);
          if (bytes > this.opts.maxFileBytes) throw new ScriptError(`file too large: ${a.path} (${bytes} B > ${this.opts.maxFileBytes} B)`);
          const file = await safePath(workspace, a.path);
          await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
          await writeFile(file, a.content, { mode: 0o600 });
          ctx.progress(`write ${a.path} (${bytes} B)`, { action: 'write', path: a.path, bytes });
        } else {
          const exe = a.argv[0]!;
          if (exe.includes('/') || !this.opts.allowedCommands.includes(exe)) {
            throw new ScriptError(`command not allowed by local policy: ${exe} (allowed: ${this.opts.allowedCommands.join(', ') || 'none'})`);
          }
          ctx.progress(`run ${a.argv.join(' ')}`, { action: 'run', argv: a.argv });
          const r = await this.spawnCommand(a.argv, workspace, (stream, text) => ctx.progress(text, { action: 'output', stream }));
          outputs.push(r.stdout);
          if (r.timedOut) throw new ScriptError(`timeout after ${this.opts.runTimeoutMs} ms: ${a.argv.join(' ')}`);
          if (r.code !== 0) throw new ScriptError(`exit code ${r.code}: ${a.argv.join(' ')}${r.stderr ? ` — ${r.stderr.trim().split('\n').at(-1)}` : ''}`);
        }
      } catch (err) {
        if (err instanceof ScriptError) return { kind: 'failed', error: err.message };
        throw err;
      }
      done = i + 1;
      ctx.saveCheckpoint?.({ turn, done });
    }

    // Report files created or changed in this turn as artifacts.
    const after = await snapshot(workspace);
    let inlineBudget = 1024 * 1024; // total inline content per turn
    for (const [rel, info] of after) {
      if (before.get(rel)?.sha256 === info.sha256) continue;
      const inline = info.size <= this.opts.maxArtifactBytes && info.size <= inlineBudget;
      if (inline) inlineBudget -= info.size;
      const content = inline ? await readFile(path.join(workspace, rel)) : null;
      ctx.artifact?.({ path: rel, size: info.size, sha256: info.sha256, content: content ? content.toString('base64') : undefined });
    }
    ctx.saveCheckpoint?.({ turn: turn + 1, done: 0 });
    const stdout = outputs.join('').trim();
    return { kind: 'completed', summary: stdout ? `Output:\n${stdout.slice(0, 2000)}` : `${actions.length} action(s) completed` };
  }

  /** spawn() with an argv array — never a shell. */
  private spawnCommand(argv: string[], cwd: string, onLine: (stream: 'stdout' | 'stderr', text: string) => void) {
    return new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
      // Minimal environment: nothing from the agent (no tokens, no ANTHROPIC_*, no HOME secrets).
      const env = { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: cwd, PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1' };
      const child = spawn(argv[0]!, argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let size = 0;
      let timedOut = false;
      const cap = this.opts.maxOutputBytes;
      const take = (stream: 'stdout' | 'stderr') => (d: Buffer) => {
        if (size >= cap) return;
        let text = d.toString('utf8');
        if (size + text.length > cap) text = text.slice(0, cap - size) + '\n[output truncated]\n';
        size += text.length;
        if (stream === 'stdout') stdout += text;
        else stderr += text;
        for (const line of text.split('\n')) if (line) onLine(stream, line);
      };
      child.stdout!.on('data', take('stdout'));
      child.stderr!.on('data', take('stderr'));
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, this.opts.runTimeoutMs);
      child.on('error', (err) => { clearTimeout(timer); resolve({ code: 127, stdout, stderr: String(err.message), timedOut }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
    });
  }
}

/** Regular files in the workspace (bounded walk), keyed by relative path. */
async function snapshot(root: string, limit = 500): Promise<Map<string, { size: number; sha256: string }>> {
  const out = new Map<string, { size: number; sha256: string }>();
  const walk = async (dir: string) => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (out.size >= limit) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== '__pycache__') await walk(full); }
      else if (e.isFile()) {
        const st = await stat(full);
        if (st.size <= 5 * 1024 * 1024) out.set(path.relative(root, full), { size: st.size, sha256: sha256(await readFile(full)) });
      }
    }
  };
  await walk(root);
  return out;
}
