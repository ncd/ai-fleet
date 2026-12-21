import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseRateLimit } from '../../shared/quota.ts';
import type { DriverContext, DriverOutcome, SessionDriver } from '../driver.ts';

/**
 * Real driver for the Claude Code CLI (headless `-p` + stream-json). Same driver for both modes:
 *  - node_subscription: env is scrubbed of ANTHROPIC_* so the CLI uses the node owner's own login.
 *  - hub_api: ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN point at the Hub gateway with a
 *    session-scoped token; the real API key never reaches the node.
 * Pause = interrupt the process and later `--resume <native session id>`. Not covered by the
 * automated suite (needs a logged-in CLI); see docs/technical-limitations.md.
 */
export const NODE_MCP_SERVER = 'fleet-node';
/** The only MCP tool an AI session gets from the node (least privilege). */
export const NODE_MCP_ALLOWED_TOOLS = [`mcp__${NODE_MCP_SERVER}__session_report_progress`];

export class ClaudeCodeDriver implements SessionDriver {
  bin: string;
  extraArgs: string[];
  /** Optional raw stream-json tap (diagnostics / fixture capture). */
  onRawLine?: (sessionId: string, line: string) => void;

  constructor(opts: { bin?: string; extraArgs?: string[]; onRawLine?: (sessionId: string, line: string) => void } = {}) {
    this.bin = opts.bin ?? 'claude';
    this.extraArgs = opts.extraArgs ?? [];
    this.onRawLine = opts.onRawLine;
  }

  async run(ctx: DriverContext): Promise<DriverOutcome> {
    const cp = (ctx.checkpoint ?? {}) as { nativeSessionId?: string };
    const args = ['-p', cp.nativeSessionId ? 'Continue the task from where you stopped.' : ctx.spec.prompt,
      '--output-format', 'stream-json', '--verbose', ...this.extraArgs];
    if (cp.nativeSessionId) args.push('--resume', cp.nativeSessionId);
    if (ctx.spec.model) args.push('--model', ctx.spec.model);

    let tmp: string | null = null;
    if (ctx.mcp) {
      tmp = await mkdtemp(path.join(tmpdir(), 'fleet-mcp-'));
      const file = path.join(tmp, 'mcp.json');
      await writeFile(file, JSON.stringify({
        mcpServers: { [NODE_MCP_SERVER]: { type: 'http', url: ctx.mcp.url, headers: { Authorization: `Bearer ${ctx.mcp.token}` } } },
      }), { mode: 0o600 });
      // Only our node server (not the user's other MCP servers), and only its progress tool.
      args.push('--mcp-config', file, '--strict-mcp-config', '--allowedTools', ...NODE_MCP_ALLOWED_TOOLS);
    }

    const child = spawn(this.bin, args, { cwd: ctx.spec.workspace, env: scrubbedEnv(ctx.access.env), stdio: ['ignore', 'pipe', 'pipe'] });
    let nativeSessionId = cp.nativeSessionId;
    let result: StreamJsonResult | null = null;
    let stopped: 'pause' | 'cancel' | null = null;
    const watcher = setInterval(() => {
      const stop = ctx.stopRequested();
      if (stop && !stopped) {
        stopped = stop;
        child.kill('SIGINT');
      }
    }, 200);

    const rl = createInterface({ input: child.stdout! });
    rl.on('line', (line) => {
      this.onRawLine?.(ctx.sessionId, line);
      const ev = parseStreamJsonLine(line);
      if (!ev) return;
      if (ev.kind === 'init') nativeSessionId = ev.sessionId;
      else if (ev.kind === 'text') ctx.progress(ev.text.slice(0, 2000));
      else if (ev.kind === 'result') {
        result = ev;
        if (ev.usage) ctx.usage(ev.usage);
      }
    });
    let stderr = '';
    child.stderr!.on('data', (d) => {
      if (stderr.length < 4000) stderr += String(d);
    });
    const code: number | null = await new Promise((resolve) => child.on('close', resolve));
    clearInterval(watcher);
    if (tmp) await rm(tmp, { recursive: true, force: true });

    const checkpoint = { nativeSessionId };
    if (stopped === 'cancel') return { kind: 'cancelled' };
    if (stopped === 'pause') return { kind: 'paused', reason: ctx.pauseReason(), checkpoint };
    const r = result as StreamJsonResult | null;
    if (r && !r.isError) return { kind: 'completed', summary: r.text.slice(0, 4000) };
    const text = r?.text ?? stderr;
    if (looksRateLimited(text)) {
      return { kind: 'paused', reason: 'quota', checkpoint, signal: parseRateLimit(429, new Headers(), text, Date.now())! };
    }
    return { kind: 'failed', error: `claude exited ${code}: ${text.slice(0, 500)}` };
  }
}

export type StreamJsonEvent =
  | { kind: 'init'; sessionId: string }
  | { kind: 'text'; text: string }
  | StreamJsonResult;

export interface StreamJsonResult {
  kind: 'result';
  isError: boolean;
  text: string;
  sessionId?: string;
  costUsd?: number;
  usage?: { inputTokens: number; outputTokens: number };
}

/** Parses one line of `claude -p --output-format stream-json --verbose`. Unknown lines → null. */
export function parseStreamJsonLine(line: string): StreamJsonEvent | null {
  let ev: any;
  try {
    ev = JSON.parse(line);
  } catch {
    return null;
  }
  if (ev?.type === 'system' && ev.subtype === 'init' && typeof ev.session_id === 'string') {
    return { kind: 'init', sessionId: ev.session_id };
  }
  if (ev?.type === 'assistant' && Array.isArray(ev.message?.content)) {
    const text = ev.message.content.filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('\n').trim();
    return text ? { kind: 'text', text } : null;
  }
  if (ev?.type === 'result') {
    return {
      kind: 'result',
      isError: ev.is_error === true || (typeof ev.subtype === 'string' && ev.subtype !== 'success'),
      text: typeof ev.result === 'string' ? ev.result : String(ev.subtype ?? ''),
      sessionId: ev.session_id,
      costUsd: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined,
      usage: ev.usage ? { inputTokens: Number(ev.usage.input_tokens) || 0, outputTokens: Number(ev.usage.output_tokens) || 0 } : undefined,
    };
  }
  return null;
}

export function looksRateLimited(text: string): boolean {
  return /usage limit|rate[ _-]?limit|\b429\b|limit reached|resets? at/i.test(text);
}

const ENV_ALLOWLIST = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'XDG_CONFIG_HOME'];

/** Least privilege: the CLI gets an allowlisted env plus the mode-specific vars, nothing else. */
export function scrubbedEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ENV_ALLOWLIST) if (process.env[k] !== undefined) env[k] = process.env[k]!;
  return { ...env, ...extra };
}
