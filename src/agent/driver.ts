import type { ExecutionMode, ModelAccess, PauseReason, QuotaSignal, QuotaStatus, SessionSpec } from '../shared/types.ts';

/**
 * A driver runs one AI session (Claude Code, Codex, a scripted simulator…) until it completes,
 * pauses at a safe boundary, is cancelled, or fails. Drivers never know where credentials come
 * from: the agent resolves `access` per execution mode. That is what makes A/B interchangeable.
 */
export interface SessionDriver {
  /**
   * 'execution' = runs real processes with no AI model or provider quota (may run on the
   * tenant's built-in local account). Anything else counts as AI (the safe default).
   */
  readonly kind?: 'ai' | 'execution';
  run(ctx: DriverContext): Promise<DriverOutcome>;
}

export interface DriverContext {
  sessionId: string;
  mode: ExecutionMode;
  spec: SessionSpec;
  checkpoint: unknown;
  access: ModelAccess;
  /** fetch for model calls; for hub_api it fails while the node cannot reach the Hub. */
  fetch: typeof fetch;
  progress(text: string, data?: Record<string, unknown>): void;
  usage(u: UsageReport): void;
  /** Proactive quota status from the CLI (e.g. Claude Code rate_limit_event). */
  quotaStatus?(q: QuotaStatus): void;
  /** Text for this turn: the instruction of an interactive follow-up (defaults to spec.prompt). */
  input?: string;
  /** Report a file produced by the session (content base64, omitted when too large). */
  artifact?(a: ArtifactReport): void;
  /** Persist a resumable checkpoint as soon as it changes (durable agents survive a crash). */
  saveCheckpoint?(cp: unknown): void;
  stopRequested(): 'pause' | 'cancel' | null;
  pauseReason(): PauseReason;
  /** Node-level MCP endpoint scoped to this session (report_progress etc.), for AI CLIs. */
  mcp?: { url: string; token: string };
  /**
   * O4: the Hub's Fleet MCP for an orchestrator session — a job-scoped token (never an owner token)
   * and the only tools the CLI may call. Held in memory; never persisted.
   */
  fleet?: { url: string; token: string; tools: string[] };
}

export interface ArtifactReport {
  path: string;
  size: number;
  sha256: string;
  content?: string;
}

export interface UsageReport {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens?: number;
  cacheReadTokens?: number;
}

export type DriverOutcome =
  | { kind: 'completed'; summary: string }
  | { kind: 'paused'; reason: PauseReason; checkpoint: unknown; signal?: QuotaSignal }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: string };
