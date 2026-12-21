import type { ExecutionMode, ModelAccess, PauseReason, QuotaSignal, SessionSpec } from '../shared/types.ts';

/**
 * A driver runs one AI session (Claude Code, Codex, a scripted simulator…) until it completes,
 * pauses at a safe boundary, is cancelled, or fails. Drivers never know where credentials come
 * from: the agent resolves `access` per execution mode. That is what makes A/B interchangeable.
 */
export interface SessionDriver {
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
  usage(u: { inputTokens: number; outputTokens: number }): void;
  stopRequested(): 'pause' | 'cancel' | null;
  pauseReason(): PauseReason;
  /** Node-level MCP endpoint scoped to this session (report_progress etc.), for AI CLIs. */
  mcp?: { url: string; token: string };
}

export type DriverOutcome =
  | { kind: 'completed'; summary: string }
  | { kind: 'paused'; reason: PauseReason; checkpoint: unknown; signal?: QuotaSignal }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: string };
