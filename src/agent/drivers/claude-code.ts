import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { chmod, lchown, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseRateLimit } from '../../shared/quota.ts';
import type { QuotaStatus } from '../../shared/types.ts';
import type { DriverContext, DriverOutcome, SessionDriver, UsageReport } from '../driver.ts';

/**
 * Real driver for the Claude Code CLI (headless `-p` + stream-json). Same driver for both modes:
 *  - node_subscription: env is scrubbed of ANTHROPIC_* so the CLI uses the node owner's own login.
 *    The driver refuses to continue if the CLI reports any API key source (no accidental billing).
 *  - hub_api: ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN point at the Hub gateway with a
 *    session-scoped token; the real API key never reaches the node.
 * Pause = interrupt the process and later `--resume <native session id>` (same id is kept).
 * Parsing is covered by fixtures sanitized from real CLI output (test/fixtures/claude-stream).
 */
export const NODE_MCP_SERVER = 'fleet-node';
/** The only MCP tool an AI session gets from the node (least privilege). */
export const NODE_MCP_ALLOWED_TOOLS = [`mcp__${NODE_MCP_SERVER}__session_report_progress`];
/**
 * Node MCP tools an orchestrator must not even see (`--allowedTools` only pre-approves; it does
 * not hide). Found by G1: the real CLI listed node_info, and the fail-closed guard stopped the turn.
 */
export const ORCHESTRATOR_HIDDEN_NODE_TOOLS = [`mcp__${NODE_MCP_SERVER}__node_info`];
/** O4: the Hub's Fleet MCP server, given only to orchestrator sessions (job-scoped token). */
export const FLEET_MCP_SERVER = 'fleet';

/**
 * G1 owner conditions: an orchestrator gets ONLY the configured AI Fleet MCP tools and ONLY
 * instructions AI Fleet controls (its brief). Flags and keys per the Claude Code docs
 * (cli-reference, settings, memory) — verified against the docs, not by running the CLI.
 *  - `--tools ""`: every built-in tool removed (even `dontAsk` would allow reads / read-only Bash)
 *  - `--permission-mode dontAsk`: anything not pre-approved is denied
 *  - `--disable-slash-commands`: no skills or commands
 *  - `--setting-sources project,local`: the profile's user settings.json is not loaded (its
 *    hooks, plugins, output style, env, apiKeyHelper…); the empty workspace has no project files
 *  - `--settings <0600 file>` (ORCHESTRATOR_SETTINGS): no hooks, no auto memory, no skill shell,
 *    and no CLAUDE.md / AGENTS.md / rules from user, project, local or parent directories
 */
export const ORCHESTRATOR_LOCKDOWN_ARGS: readonly string[] = [
  '--tools', '',
  '--permission-mode', 'dontAsk',
  '--disable-slash-commands',
  '--setting-sources', 'project,local',
];

export const ORCHESTRATOR_SETTINGS = {
  disableAllHooks: true,
  autoMemoryEnabled: false,
  disableSkillShellExecution: true,
  // Instruction files: only the (absent) managed CLAUDE.md — never the user's ~/.claude[-*]/CLAUDE.md,
  // project/parent CLAUDE.md, CLAUDE.local.md, .claude/rules or AGENTS.md.
  pluginConfigs: { 'cc-plugin-agents-md@builtin': { options: { instructionFiles: 'managed-only' } } },
  // Second layer: exclude every non-managed instruction file by pattern as well.
  claudeMdExcludes: ['**/CLAUDE.md', '**/CLAUDE.local.md', '**/.claude/CLAUDE.md', '**/.claude/rules/**', '**/AGENTS.md'],
} as const;

/**
 * The only tools an orchestrator turn may have: the job token's Fleet tools, the node progress tool,
 * and EndConversation (the docs: `--tools ""` cannot remove it while MCP tools remain).
 */
export function isAllowedOrchestratorTool(tool: string, fleetTools: readonly string[]): boolean {
  return tool === 'EndConversation' || NODE_MCP_ALLOWED_TOOLS.includes(tool) || fleetTools.some((t) => tool === `mcp__${FLEET_MCP_SERVER}__${t}`);
}

/** Env for orchestrator turns only (documented variable; auto memory neither loads nor writes). */
export const ORCHESTRATOR_ENV: Readonly<Record<string, string>> = { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };

export interface ClaudeCodeDriverOptions {
  bin?: string;
  /** Arguments placed before the CLI arguments (lets tests run a fake CLI under `node`). */
  binArgs?: string[];
  extraArgs?: string[];
  /** Optional raw stream-json tap (diagnostics / fixture capture). */
  onRawLine?: (sessionId: string, line: string) => void;
  /**
   * O8b2-5: the CLI runs as another OS user through a launcher (D19). Per-turn files go into a
   * group-readable dir under `root` (group `gid`), the env travels in a file named by the first
   * launcher argument `--fleet-env=<file>`, and new workspaces are shared with the group (2770).
   */
  isolation?: { root: string; gid: number; launcherArgc: number };
}

/** Env names the launcher may export from the per-turn env file (A-17). */
export const LAUNCHER_ENV_NAMES = /^(CLAUDE_CONFIG_DIR|CLAUDE_CODE_[A-Z0-9_]+|ANTHROPIC_BASE_URL|ANTHROPIC_AUTH_TOKEN|NO_COLOR|LANG)$/;

export class ClaudeCodeDriver implements SessionDriver {
  bin: string;
  binArgs: string[];
  extraArgs: string[];
  onRawLine?: (sessionId: string, line: string) => void;
  isolation?: { root: string; gid: number; launcherArgc: number };

  constructor(opts: ClaudeCodeDriverOptions = {}) {
    this.bin = opts.bin ?? 'claude';
    this.binArgs = opts.binArgs ?? [];
    this.extraArgs = opts.extraArgs ?? [];
    this.onRawLine = opts.onRawLine;
    this.isolation = opts.isolation;
  }

  /** A per-turn dir: private (0700) normally; group-readable (2750, gid) for an isolated CLI. */
  private async turnDir(): Promise<string> {
    const iso = this.isolation;
    if (!iso) return mkdtemp(path.join(tmpdir(), 'fleet-mcp-'));
    if (await mkdir(iso.root, { recursive: true, mode: 0o700 })) {
      // A missing workspace root is created shared with the AI user's group (as the runbook sets it up).
      await lchown(iso.root, process.getuid?.() ?? -1, iso.gid);
      await chmod(iso.root, 0o2770);
    }
    const d = await mkdtemp(path.join(iso.root, '.fleet-turn-'));
    await lchown(d, process.getuid?.() ?? -1, iso.gid);
    await chmod(d, 0o2750);
    return d;
  }

  /** Write a per-turn file: 0600 normally; 0640 with the shared group for an isolated CLI. */
  private async turnFile(file: string, content: string): Promise<void> {
    await writeFile(file, content, { mode: this.isolation ? 0o640 : 0o600 });
    if (this.isolation) {
      await lchown(file, process.getuid?.() ?? -1, this.isolation.gid);
      await chmod(file, 0o640);
    }
  }

  async run(ctx: DriverContext): Promise<DriverOutcome> {
    const cp = (ctx.checkpoint ?? {}) as { nativeSessionId?: string };
    // Interactive follow-up: the instruction is the prompt of a new turn in the SAME conversation.
    const prompt = ctx.input ?? (cp.nativeSessionId ? 'Continue the task from where you stopped.' : ctx.spec.prompt);
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose', ...this.extraArgs];
    if (cp.nativeSessionId) args.push('--resume', cp.nativeSessionId);
    if (ctx.spec.model) args.push('--model', ctx.spec.model);

    let tmp: string | null = null;
    if (ctx.mcp || ctx.fleet) {
      // Tokens go into a 0600 file in a private temp dir (never argv), deleted after the turn.
      tmp = await this.turnDir();
      const file = path.join(tmp, 'mcp.json');
      const servers: Record<string, unknown> = {};
      const allowed: string[] = [];
      if (ctx.mcp) {
        servers[NODE_MCP_SERVER] = { type: 'http', url: ctx.mcp.url, headers: { Authorization: `Bearer ${ctx.mcp.token}` } };
        allowed.push(...NODE_MCP_ALLOWED_TOOLS);
      }
      if (ctx.fleet) {
        servers[FLEET_MCP_SERVER] = { type: 'http', url: ctx.fleet.url, headers: { Authorization: `Bearer ${ctx.fleet.token}` } };
        allowed.push(...ctx.fleet.tools.map((t) => `mcp__${FLEET_MCP_SERVER}__${t}`));
      }
      await this.turnFile(file, JSON.stringify({ mcpServers: servers }));
      // Orchestrator: no local tools at all, only the AI Fleet MCP tools below (G1 condition).
      if (ctx.fleet) {
        const settingsFile = path.join(tmp, 'settings.json');
        await this.turnFile(settingsFile, JSON.stringify(ORCHESTRATOR_SETTINGS));
        // A bare tool name in --disallowedTools removes it from the model's context (docs).
        args.push(...ORCHESTRATOR_LOCKDOWN_ARGS, '--settings', settingsFile, '--disallowedTools', ...ORCHESTRATOR_HIDDEN_NODE_TOOLS);
      }
      // Only our servers (not the user's other MCP servers), and only the listed tools.
      // `--allowedTools` takes a variadic list, so it stays last.
      args.push('--mcp-config', file, '--strict-mcp-config', '--allowedTools', ...allowed);
    }

    // The workspace may not exist yet (relative workspaces are created on first use).
    const created = await mkdir(ctx.spec.workspace, { recursive: true, mode: 0o700 });
    if (created && this.isolation) {
      // O8b2-5: a new workspace is shared with the AI user's group (Git worktrees are shared by O8b2-3).
      await lchown(ctx.spec.workspace, process.getuid?.() ?? -1, this.isolation.gid);
      await chmod(ctx.spec.workspace, 0o2770);
    }
    const env = scrubbedEnv(ctx.fleet ? { ...ctx.access.env, ...ORCHESTRATOR_ENV } : ctx.access.env);
    if (ctx.mode === 'hub_api' && !env.CLAUDE_CONFIG_DIR) {
      // Mode B: an empty, per-session config dir — no host login, settings, hooks or plugins.
      env.CLAUDE_CONFIG_DIR = path.join(ctx.spec.workspace, '.fleet-claude-config');
      await mkdir(env.CLAUDE_CONFIG_DIR, { recursive: true, mode: 0o700 });
    }
    // O8b2-5: an isolated CLI gets its env through a per-turn file (sudo resets the environment).
    const launcherArgs: string[] = [];
    if (this.isolation) {
      tmp ??= await this.turnDir();
      const lines = Object.entries(env).filter(([k, v]) => LAUNCHER_ENV_NAMES.test(k) && typeof v === 'string' && !/[\n\r\0]/.test(v)).map(([k, v]) => `${k}=${v}`);
      const envFile = path.join(tmp, 'env');
      await this.turnFile(envFile, lines.length ? `${lines.join('\n')}\n` : '');
      launcherArgs.push(`--fleet-env=${envFile}`);
    }
    // `--fleet-env` goes right after the launcher's own argv, before the CLI's fixed arguments.
    const n = this.isolation ? this.isolation.launcherArgc : this.binArgs.length;
    const child = spawn(this.bin, [...this.binArgs.slice(0, n), ...launcherArgs, ...this.binArgs.slice(n), ...args], { cwd: ctx.spec.workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
    // A failed spawn (missing CLI, bad cwd…) must fail this session, never crash the agent.
    let spawnError: Error | null = null;
    child.on('error', (err) => { spawnError = err; });
    let nativeSessionId = cp.nativeSessionId;
    let result: StreamJsonResult | null = null;
    let stopped: 'pause' | 'cancel' | null = null;
    let apiKeyViolation: string | null = null;
    let toolViolation: string | null = null;
    let rejected: QuotaStatus | null = null;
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
      if (ev.kind === 'init') {
        nativeSessionId = ev.sessionId;
        ctx.saveCheckpoint?.({ nativeSessionId });
        // Per-turn evidence of HOW this turn authenticates (none = the node's subscription login).
        ctx.progress(`claude-code turn started · apiKeySource=${ev.apiKeySource ?? 'unknown'}${ev.model ? ` · ${ev.model}` : ''}`,
          { action: 'auth', apiKeySource: ev.apiKeySource ?? null, model: ev.model ?? null, nativeSessionId: ev.sessionId, resumed: !!cp.nativeSessionId,
            ...(ctx.fleet && ev.tools ? { tools: ev.tools } : {}) });
        // Mode A must run on the owner's subscription login. Any API key source means the CLI
        // would bill an API key instead — stop before the first model call completes.
        // Orchestrator: fail closed unless the CLI itself reports ONLY AI Fleet tools. No fallback:
        // a CLI that ignored a flag, or reports no tool list, does not get to run the turn.
        const fleet = ctx.fleet;
        if (fleet && !toolViolation) {
          const extra = ev.tools ? ev.tools.filter((t) => !isAllowedOrchestratorTool(t, fleet.tools)) : null;
          if (!extra || extra.length) {
            toolViolation = extra ? extra.slice(0, 20).join(', ') : 'the CLI reported no tool list';
            child.kill('SIGINT');
          }
        }
        if (ctx.mode === 'node_subscription' && ev.apiKeySource && ev.apiKeySource !== 'none' && !apiKeyViolation) {
          apiKeyViolation = ev.apiKeySource;
          child.kill('SIGINT');
        }
      } else if (ev.kind === 'rate_limit') {
        ctx.quotaStatus?.(ev.quota);
        if (ev.quota.status === 'rejected') rejected = ev.quota;
      } else if (ev.kind === 'text') ctx.progress(ev.text.slice(0, 2000));
      else if (ev.kind === 'result') {
        result = ev;
        if (ev.usage) ctx.usage(ev.usage);
      }
    });
    let stderr = '';
    child.stderr!.on('data', (d) => {
      if (stderr.length < 4000) stderr += String(d);
    });
    const code: number | null = await new Promise((resolve) => {
      child.on('close', resolve);
      child.on('error', () => resolve(null));
    });
    clearInterval(watcher);
    if (tmp) await rm(tmp, { recursive: true, force: true });

    const checkpoint = { nativeSessionId };
    const se = spawnError as Error | null;
    if (se) return { kind: 'failed', error: `cannot start ${this.bin}: ${se.message}` };
    if (apiKeyViolation) return { kind: 'failed', error: `api_key_in_use: CLI reported apiKeySource=${apiKeyViolation} in node_subscription mode` };
    if (toolViolation) return { kind: 'failed', error: `orchestrator_tools_violation: ${toolViolation}` };
    if (stopped === 'cancel') return { kind: 'cancelled' };
    if (stopped === 'pause') return { kind: 'paused', reason: ctx.pauseReason(), checkpoint };
    const r = result as StreamJsonResult | null;
    if (r && !r.isError) return { kind: 'completed', summary: r.text.slice(0, 4000) };
    const rej = rejected as QuotaStatus | null;
    if (rej) {
      const w = rej.windows.find((x) => x.status === 'rejected' && x.resetsAt);
      return { kind: 'paused', reason: 'quota', checkpoint, signal: { kind: 'exhausted', resetAt: w?.resetsAt, source: 'cli_status', raw: `rate_limit_event ${w?.name ?? ''} rejected` } };
    }
    const text = r?.text ?? stderr;
    if (looksRateLimited(text)) {
      return { kind: 'paused', reason: 'quota', checkpoint, signal: parseRateLimit(429, new Headers(), text, Date.now())! };
    }
    if (r?.interrupted) return { kind: 'failed', error: `interrupted: ${r.terminalReason ?? 'aborted'} (not requested by AI Fleet)` };
    return { kind: 'failed', error: `claude exited ${code}: ${text.slice(0, 500)}` };
  }
}

export type StreamJsonEvent =
  | { kind: 'init'; sessionId: string; apiKeySource?: string; model?: string; tools?: string[] }
  | { kind: 'text'; text: string }
  | { kind: 'rate_limit'; quota: QuotaStatus }
  | StreamJsonResult;

export interface StreamJsonResult {
  kind: 'result';
  isError: boolean;
  /** The run was cut off (e.g. SIGINT), not a model/tool failure. */
  interrupted: boolean;
  terminalReason?: string;
  text: string;
  sessionId?: string;
  costUsd?: number;
  usage?: UsageReport;
}

const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** CLI `rate_limit_event` (undocumented, observed in spike #1) → normalized quota status. */
export function parseRateLimitInfo(info: any): QuotaStatus | null {
  if (!info || typeof info !== 'object') return null;
  const windows = Object.entries(info.unifiedWindows ?? {}).map(([name, w]: [string, any]) => ({
    name,
    utilization: num(w?.utilization),
    resetsAt: Number.isFinite(Number(w?.resetsAt)) ? Number(w.resetsAt) * 1000 : undefined,
    status: String(w?.status ?? 'unknown'),
  }));
  if (!windows.length && info.rateLimitType) {
    windows.push({ name: String(info.rateLimitType), utilization: num(info.utilization), resetsAt: Number.isFinite(Number(info.resetsAt)) ? Number(info.resetsAt) * 1000 : undefined, status: String(info.status ?? 'unknown') });
  }
  return { status: String(info.status ?? 'unknown'), windows, source: 'cli_rate_limit_event' };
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
    const init: StreamJsonEvent = { kind: 'init', sessionId: ev.session_id, apiKeySource: typeof ev.apiKeySource === 'string' ? ev.apiKeySource : undefined, model: ev.model };
    // Tool names the model can actually use this turn (evidence for the orchestrator lockdown).
    if (Array.isArray(ev.tools)) init.tools = ev.tools.filter((t: unknown): t is string => typeof t === 'string').slice(0, 200).map((t: string) => t.slice(0, 120));
    return init;
  }
  if (ev?.type === 'rate_limit_event') {
    const quota = parseRateLimitInfo(ev.rate_limit_info);
    return quota ? { kind: 'rate_limit', quota } : null;
  }
  if (ev?.type === 'assistant' && Array.isArray(ev.message?.content)) {
    const text = ev.message.content.filter((c: any) => c?.type === 'text').map((c: any) => c.text).join('\n').trim();
    return text ? { kind: 'text', text } : null;
  }
  if (ev?.type === 'result') {
    return {
      kind: 'result',
      isError: ev.is_error === true || (typeof ev.subtype === 'string' && ev.subtype !== 'success'),
      interrupted: ev.subtype === 'error_during_execution' && ev.terminal_reason === 'aborted_streaming',
      terminalReason: typeof ev.terminal_reason === 'string' ? ev.terminal_reason : undefined,
      text: typeof ev.result === 'string' ? ev.result : String(ev.subtype ?? ''),
      sessionId: ev.session_id,
      costUsd: typeof ev.total_cost_usd === 'number' ? ev.total_cost_usd : undefined,
      usage: ev.usage ? {
        inputTokens: num(ev.usage.input_tokens),
        outputTokens: num(ev.usage.output_tokens),
        cacheCreationTokens: num(ev.usage.cache_creation_input_tokens),
        cacheReadTokens: num(ev.usage.cache_read_input_tokens),
      } : undefined,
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
