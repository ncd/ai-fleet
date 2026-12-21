/**
 * Contracts shared by the Hub and the Native Node Agent.
 *
 * Execution modes (see docs/ab-evaluation.md):
 *  - node_subscription (A): the node uses its owner's own provider login. The Hub never sees it.
 *  - hub_api           (B): the Hub holds an API credential and proxies model calls via its gateway.
 * Everything else (agent, drivers, MCP, task lifecycle) is identical for both modes.
 */

export type ExecutionMode = 'node_subscription' | 'hub_api';
export const EXECUTION_MODES: readonly ExecutionMode[] = ['node_subscription', 'hub_api'];

export type SessionState =
  | 'queued'
  | 'assigned'
  | 'running'
  | 'paused'
  | 'resuming'
  | 'disconnected'
  /** Interactive session: a turn finished; waiting for the next instruction (not terminal). */
  | 'awaiting_input'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'lost';

export const TERMINAL_STATES: readonly SessionState[] = ['completed', 'failed', 'cancelled', 'lost'];
export const isTerminal = (s: SessionState): boolean => TERMINAL_STATES.includes(s);

/** What the user (or orchestrator) wants; the Hub reconciles actual state towards it. */
export type DesiredState = 'running' | 'paused' | 'cancelled';
/** recovery = the node process restarted mid-run; resumes automatically like quota. */
export type PauseReason = 'user' | 'quota' | 'recovery';

export interface SessionSpec {
  /** Driver id on the node, e.g. "scripted" or "claude-code". */
  agent: string;
  /** Absolute path on the node, or a relative path resolved inside the node's first workspace root. */
  workspace: string;
  /** After each turn wait for an instruction (awaiting_input) instead of completing. */
  interactive?: boolean;
  prompt: string;
  model?: string;
  /** Scripted driver only: number of model calls and delay between them. */
  steps?: number;
  stepDelayMs?: number;
  /**
   * O2b, set by the Hub only: dependency artifacts the node stages into the workspace before the
   * driver starts. Each is fetched with the node token and re-authorized by the Hub per request.
   */
  inputs?: ResolvedInput[];
  /** Set by the Hub only: this session is the job's orchestrator (gets the Fleet MCP with a job token). */
  role?: 'orchestrator';
  /** O8a, set by the Hub only: the task's Git workspace (branch built by the Hub, base verified). */
  git?: SessionGit;
}

/** O8a: what a task asks for (validated by the Hub; the branch is never caller-chosen). */
export interface TaskGitSpec {
  /** Canonical `github.com/<owner>/<name>`. */
  repo: string;
  /** Branch name or full commit SHA to start from (resolved to base_sha by the Hub in O8d). */
  baseRef: string;
  /** `branch` = publish fleet/<job>/<task> later (O8c); `none` = local only. */
  publish: 'none' | 'branch';
}

/** O8a: the Git part of a session assignment — Hub-built, re-validated by the node. */
export interface SessionGit {
  repo: string;
  branch: string;
  baseSha: string;
  publish: 'none' | 'branch';
}

export interface ResolvedInput {
  artifactId: number;
  /** Destination, relative to the workspace (validated on both sides). */
  path: string;
  size: number;
  sha256: string;
}

export const INPUT_LIMITS = { fileBytes: 256 * 1024, taskBytes: 4 * 1024 * 1024, files: 100 };

export type QuotaSource =
  | 'reset_header'
  | 'retry_after'
  | 'body_text'
  | 'policy_fallback'
  | 'hub_window'
  | 'hub_budget'
  | 'manual'
  | 'reset_elapsed'
  | 'cli_status';

export interface QuotaSignal {
  kind: 'exhausted' | 'available';
  /** Epoch ms. `null` means "no automatic reset" (e.g. budget exhausted). Omitted means unknown. */
  resetAt?: number | null;
  retryAfterMs?: number;
  source: QuotaSource;
  raw?: string;
}

/** Quota windows are configuration, never hardcoded (no fixed "5 hours"). */
export interface QuotaWindow {
  name: string;
  durationMs: number;
  /** Hub-enforced request cap; only enforceable when the Hub sees the traffic (hub_api). */
  maxRequests?: number;
}

/** Proactive quota status reported by a CLI (Claude Code `rate_limit_event`), per account window. */
export interface QuotaWindowStatus {
  name: string;
  /** 0..1 (can exceed 1 when over the limit). */
  utilization: number;
  /** Epoch ms. */
  resetsAt?: number;
  /** e.g. allowed, allowed_warning, rejected. */
  status: string;
}
export interface QuotaStatus {
  status: string;
  windows: QuotaWindowStatus[];
  source: 'cli_rate_limit_event';
}

export interface QuotaPolicy {
  windows: QuotaWindow[];
  /** Hold new starts/resumes when a reported window reaches this utilization (default 0.95). */
  pauseAtUtilization?: number;
  /** Cool-down used when the provider gives no reset signal at all. */
  fallbackCooldownMs: number;
  maxConcurrentSessions: number;
  /** hub_api only. */
  budgetUsd?: number;
  priceUsdPerMTok?: { input: number; output: number };
}

/** How a driver reaches the model. Resolved on the node, per session, by execution mode. */
export interface ModelAccess {
  baseUrl: string;
  headers: Record<string, string>;
  /** Env vars for CLI drivers (e.g. ANTHROPIC_BASE_URL for hub_api). Empty for node_subscription. */
  env: Record<string, string>;
  /** True when model traffic goes through the Hub (so a Hub partition stalls the session). */
  viaHub: boolean;
}

export interface SessionAssignment {
  sessionId: string;
  mode: ExecutionMode;
  provider: string;
  accountId: string;
  /** node_subscription: which local login on the node to use. */
  localRef?: string;
  /** hub_api: short-lived, session-scoped token for the Hub gateway. Never a provider key. */
  gatewayToken?: string;
  spec: SessionSpec;
  checkpoint?: unknown;
  /** Agent-local (persisted with the assignment): inputs were staged and verified once. */
  inputsStaged?: boolean;
}

export type NodeCommandPayload =
  | { type: 'start'; assignment: SessionAssignment }
  | { type: 'pause'; sessionId: string; reason: PauseReason }
  | { type: 'resume'; sessionId: string; gatewayToken?: string }
  | { type: 'cancel'; sessionId: string }
  | { type: 'message'; sessionId: string; messageId: string; text: string; gatewayToken?: string }
  | { type: 'close'; sessionId: string };

export type NodeCommand = NodeCommandPayload & { id: number };

export type AgentEventType = 'state' | 'progress' | 'quota' | 'usage' | 'result' | 'artifact' | 'instruction' | 'git';

export interface AgentEvent {
  sessionId: string;
  /** Monotonic per session, assigned by the node. (sessionId, seq) is the idempotency key. */
  seq: number;
  type: AgentEventType;
  data: Record<string, unknown>;
  ts: number;
}

export interface NodeHello {
  name: string;
  capabilities: NodeCapabilities;
  /** Sessions the node still holds; the Hub reconciles against these after reconnects/restarts. */
  sessions: { sessionId: string; state: 'running' | 'paused' | 'idle'; pauseReason?: PauseReason }[];
  /** Random per agent process start: lets the Hub record agent restarts. */
  bootId?: string;
}

/** Non-secret result of the node's own login check (`claude auth status`): never email or credential. */
export interface LoginInfo {
  loggedIn: boolean;
  authMethod: string | null;
  plan: string | null;
  eligible: boolean;
  checkedAt: number;
  error?: string;
}

export interface NodeCapabilities {
  agents: string[];
  modes: ExecutionMode[];
  localAccounts: { localRef: string; provider: string; login?: LoginInfo }[];
  maxConcurrency: number;
  /** O1: tools probed on the node (`<cmd> --version`), only for commands its local policy allows. */
  tools?: NodeTool[];
  resources?: NodeResources;
  permissions?: NodePermissions;
  /** O8a: repos this node's LOCAL policy allows, with access level. Never a credential or path. */
  git?: { version: string | null; repos: { repo: string; access: 'read' | 'push-fleet' }[] };
}

/**
 * Drivers that run real processes without any AI model or provider quota. Only these may run on
 * a tenant's built-in `local` account; every other driver counts as AI (safe default).
 */
export const EXECUTION_DRIVERS: readonly string[] = ['script-runner'];
export const isExecutionDriver = (agent: string): boolean => EXECUTION_DRIVERS.includes(agent);

export type TaskKind = 'execution' | 'reasoning';
export type TaskStatus = 'blocked' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ['completed', 'failed', 'cancelled'];

/** Where a task may run: matched against the node's capability registry (O1). */
export interface TaskRequires {
  /** "python3" or "python3>=3.10" (dotted numeric comparison). */
  tools?: string[];
  labels?: Record<string, string>;
  os?: string;
  arch?: string;
  /** Set by the Hub only (from a job token's grant): nodes and AI accounts the task may use. */
  nodeIds?: string[];
  accountIds?: string[];
}

/** O3: what a job-scoped orchestrator token may do (stored with the token; least privilege). */
export interface JobGrant {
  maxTasks: number;
  allowedNodeIds?: string[];
  allowedAccountIds?: string[];
  /** Internal: the orchestrator session a token was issued to (revoked when it stops). */
  sessionId?: string;
  /** O8a: repos Git tasks in this job may use (canonical ids). Absent or empty = no Git. */
  allowedRepos?: string[];
}

/** O2b: files from a completed dependency, staged into this task's workspace before it starts. */
export interface TaskInput {
  /** Task id or key in the same job; must also be listed in dependsOn. */
  fromTask: string;
  /** Exact relative paths or "dir/" prefixes; default: every artifact of that task. */
  paths?: string[];
  /** Destination directory inside the workspace; default "inputs/<key or id>". */
  as?: string;
}

export interface NodeTool {
  name: string;
  version: string | null;
}

export interface NodeResources {
  os: string;
  arch: string;
  cpus: number;
  memMb: number;
  /** Owner-defined labels from the node config, e.g. { docker: "true", env: "lab" }. */
  labels: Record<string, string>;
}

export interface NodePermissions {
  /** Executables the node lets execution drivers run. */
  commands: string[];
  /** Number of workspace roots (paths never leave the node). */
  workspaceRoots: number;
  network: 'unrestricted' | 'none' | 'unknown';
}
