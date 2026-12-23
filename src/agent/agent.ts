import http from 'node:http';
import { execFile } from 'node:child_process';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { GitEngine, GitEngineError } from './git/index.ts';
import { checkAiLauncher, checkAssignment, gitRepos, verifyAiIsolation, type LocalPolicy } from './policy.ts';
import { AgentStore } from './state.ts';
import { defaultToolProbe, localResources, probeTools, type ToolProbe } from './capabilities.ts';
import { stageInputs } from './inputs.ts';
import { INPUT_LIMITS, type SessionGit } from '../shared/types.ts';
import type { DriverContext, DriverOutcome, SessionDriver } from './driver.ts';
import { handleMcpRequest, ToolError, type McpTool } from '../shared/mcp.ts';
import { requestToken, readJson, sendJson, sleep } from '../shared/http.ts';
import type {
  LoginInfo,
  NodeTool,
  AgentEvent,
  AgentEventType,
  ModelAccess,
  NodeCommand,
  NodeHello,
  PauseReason,
  SessionAssignment,
} from '../shared/types.ts';

/**
 * A login that lives on this node (mode A). `token`/`baseUrl` are only for simulated providers;
 * a real CLI login (e.g. `claude login`) is referenced by localRef with no secret here at all.
 */
export interface LocalAccount {
  provider: string;
  baseUrl?: string;
  token?: string;
  /**
   * Non-secret selector for a CLI login profile, e.g. { CLAUDE_CONFIG_DIR: "~/.claude-personal" }
   * or { CODEX_HOME: … }. Credential variables are refused (see PROFILE_ENV_FORBIDDEN).
   */
  env?: Record<string, string>;
}

/** Env that would inject a credential instead of selecting a local login profile. */
const PROFILE_ENV_FORBIDDEN = /(API_KEY|AUTH_TOKEN|SECRET|PASSWORD|BASE_URL)/i;

/** Runs an argv (no shell) and returns stdout; used for the O8b2-2 UID probe. */
function runArgv(argv: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(argv[0]!, argv.slice(1), { timeout: 10_000, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } }, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

export interface AgentOptions {
  /** Test hook for the O8b2-2 UID probe (default: run the argv). */
  uidProbeRunner?: (argv: string[]) => Promise<string>;
  hubUrl: string;
  token: string;
  name: string;
  policy: LocalPolicy;
  drivers: Record<string, SessionDriver>;
  localAccounts?: Record<string, LocalAccount>;
  pollWaitMs?: number;
  retryMs?: number;
  /** O8C-4: backoff between publish-permit attempts (default 2 s doubling to 5 min). */
  publishRetry?: { initialMs: number; maxMs: number };
  flushMs?: number;
  /**
   * R6: how long a durable stop() waits for running sessions to reach a safe boundary before it stores
   * them as paused(recovery) itself (default 10 s: inside the 15 s stop timeout of the systemd/launchd units).
   * A Git operation in flight is always waited out (bounded by its own timeouts); the service manager
   * may kill the agent first, which restart recovery handles like a crash.
   */
  stopWaitMs?: number;
  /** Upper bound for one Hub request (hello, events, ack; a long poll gets pollWaitMs on top). Default 30 s. */
  hubTimeoutMs?: number;
  /** Start the node-level MCP server on 127.0.0.1 (default true). */
  mcp?: boolean;
  /** Durable state directory (V3). Without it the agent keeps everything in memory. */
  stateDir?: string;
  /**
   * Checks a CLI subscription login on this node (e.g. `claude auth status`, no quota).
   * Called for local accounts without an inline token; the non-secret result goes into hello.
   */
  loginProbe?: (localRef: string, account: LocalAccount) => Promise<LoginInfo>;
  loginProbeIntervalMs?: number;
  /** O1: owner-defined labels advertised to the Hub (e.g. { docker: "true" }). */
  labels?: Record<string, string>;
  /** O1: what the owner declares about this node's network access (not enforced by the agent). */
  network?: 'unrestricted' | 'none' | 'unknown';
  /** O1: version probe for allowed commands (default: `<cmd> --version`, argv only). */
  toolProbe?: ToolProbe;
}

interface LocalSession {
  id: string;
  assignment: SessionAssignment;
  state: 'running' | 'paused' | 'idle' | 'done';
  seq: number;
  checkpoint: unknown;
  /** Instruction for the current turn of an interactive session. */
  input?: string;
  stopRequest: 'pause' | 'cancel' | null;
  pauseReason: PauseReason;
  /** Session-scoped token for the node MCP server; lets an AI CLI report only on itself. */
  localToken: string;
  /** O4: the orchestrator's job-scoped Fleet MCP token for the current turn (memory only). */
  fleetToken?: string;
  /** R6: stop() gave up waiting and stored this session as paused(recovery); its late outcome is ignored. */
  abandoned?: boolean;
  /** R6: Git operations in flight (prepare, commit, push). Each records state on disk; stop() never abandons mid-way. */
  gitBusy?: number;
}

/**
 * Native Node Agent: a lightweight daemon, not an AI. It connects out to the Hub, enforces the
 * local policy, starts/pauses/resumes/cancels AI sessions through drivers, and streams
 * sequence-numbered events that survive disconnects and Hub restarts.
 */
export class NodeAgent {
  readonly opts: Required<Omit<AgentOptions, 'localAccounts' | 'stateDir' | 'loginProbe' | 'labels' | 'network' | 'toolProbe' | 'uidProbeRunner'>> & {
    uidProbeRunner?: AgentOptions['uidProbeRunner'];
    localAccounts: Record<string, LocalAccount>; stateDir?: string; loginProbe?: AgentOptions['loginProbe'];
    labels: Record<string, string>; network: 'unrestricted' | 'none' | 'unknown'; toolProbe: ToolProbe;
  };
  mcpUrl = '';
  private sessions = new Map<string, LocalSession>();
  private outbox: AgentEvent[] = [];
  private handled = new Set<number>();
  private running = false;
  private partitioned = false;
  private helloDone = false;
  /** Count a session's Git operation for stop() (R6). */
  private async gitOp<T>(s: LocalSession, op: () => Promise<T>): Promise<T> {
    s.gitBusy = (s.gitBusy ?? 0) + 1;
    try {
      return await op();
    } finally {
      s.gitBusy!--;
    }
  }

  /** R6: aborted by a durable stop() so an in-flight publish-permit request (live D23 check, up to 45 s) ends now. */
  private stopCtrl = new AbortController();
  /** Set right before the state store is closed: nothing may persist or queue events after it. */
  private closed = false;
  private loops: Promise<void>[] = [];
  private pollCtrl: AbortController | null = null;
  private mcpServer: http.Server | null = null;
  private redactors: RegExp[];
  private store: AgentStore | null = null;
  private crashed = false;
  private git: GitEngine | null = null;
  /** Git state dir this process made because it has no state dir (removed when it stops). */
  private gitTmp: string | null = null;
  /** Shutting down: accept no new commands (a resume sent now is picked up after the restart). */
  private stopping = false;
  private lastHubError: string | null = null;
  private logins = new Map<string, LoginInfo>();
  private tools: NodeTool[] = [];
  private gitVersion: string | null = null;
  private probeTimer: NodeJS.Timeout | null = null;
  /** Random per process start; the Hub records a 'restarted' node event when it changes. */
  private readonly bootId = randomBytes(9).toString('base64url');

  constructor(opts: AgentOptions) {
    // `?? {}` after the spread: an explicit `localAccounts: undefined` must not erase the default
    // (a mode B node has no local logins and still has to connect).
    this.opts = {
      pollWaitMs: 20_000, retryMs: 1000, flushMs: 250, hubTimeoutMs: 30_000, stopWaitMs: 10_000, mcp: true, loginProbeIntervalMs: 10 * 60_000, ...opts,
      publishRetry: opts.publishRetry ?? { initialMs: 2_000, maxMs: 300_000 }, localAccounts: opts.localAccounts ?? {}, labels: opts.labels ?? {}, network: opts.network ?? 'unknown', toolProbe: opts.toolProbe ?? defaultToolProbe,
    };
    this.redactors = (opts.policy.redactPatterns ?? []).map((p) => new RegExp(p, 'g'));
    gitRepos(opts.policy); // O8a: refuse to start with an invalid Git allowlist (fail closed)
    checkAiLauncher(opts.policy.aiLauncher); // O8b2-1: an invalid launcher also refuses to start
  }

  static async enroll(hubUrl: string, code: string, name: string): Promise<{ nodeId: string; token: string }> {
    const res = await fetch(`${hubUrl}/node/v1/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name }),
    });
    if (!res.ok) throw new Error(`enroll failed: ${res.status} ${await res.text()}`);
    return (await res.json()) as { nodeId: string; token: string };
  }

  async start(): Promise<void> {
    // O8b2-2: never run with a write credential while AI CLIs share the agent's OS user.
    for (const w of await verifyAiIsolation(this.opts.policy, this.opts.uidProbeRunner ?? runArgv)) console.warn(`[agent] ${this.opts.name}: WARNING: ${w}`);
    if (this.opts.stateDir) {
      this.store = new AgentStore(this.opts.stateDir);
      this.recover();
    }
    if (this.opts.mcp) await this.startMcp();
    await this.probeLogins();
    await this.probeTools();
    this.probeTimer = setInterval(() => { void this.probeLogins(); void this.probeTools(); }, this.opts.loginProbeIntervalMs);
    this.running = true;
    this.loops = [this.pollLoop(), this.flushLoop()];
  }

  /** Re-check CLI logins (local only; no credential leaves the node). Re-hello when something changed. */
  async probeLogins(): Promise<void> {
    if (!this.opts.loginProbe) return;
    let changed = false;
    for (const [ref, acc] of Object.entries(this.opts.localAccounts)) {
      if (acc.token) continue; // simulated logins carry an inline token; real CLI logins don't
      const next = await this.opts.loginProbe(ref, acc).catch((err) => ({ loggedIn: false, authMethod: null, plan: null, eligible: false, checkedAt: Date.now(), error: String(err?.message ?? err) }));
      const prev = this.logins.get(ref);
      if (!prev || prev.eligible !== next.eligible || prev.loggedIn !== next.loggedIn || prev.authMethod !== next.authMethod || prev.plan !== next.plan) changed = true;
      this.logins.set(ref, next);
    }
    if (changed) this.helloDone = false;
  }

  /** O1: versions of the commands the local policy allows (re-hello when they change). */
  async probeTools(): Promise<void> {
    // O8a: `git --version` only when this node has Git repos configured (no other Git command).
    if (gitRepos(this.opts.policy).length) this.gitVersion = await this.opts.toolProbe('git').catch(() => null);
    const next = await probeTools(this.opts.policy.commands ?? [], this.opts.toolProbe);
    if (JSON.stringify(next) !== JSON.stringify(this.tools)) {
      this.tools = next;
      this.helloDone = false;
    }
  }

  /**
   * Restart recovery: reload held sessions and unacknowledged events. A session that was running
   * when the process died is reported as paused(recovery) with its last checkpoint; the Hub resumes
   * it (with a fresh gateway token in mode B). User pauses stay user pauses.
   */
  private recover(): void {
    const store = this.store!;
    this.outbox = store.pendingEvents();
    for (const p of store.loadSessions()) {
      const s: LocalSession = { ...p, stopRequest: null, localToken: randomBytes(18).toString('base64url') };
      this.sessions.set(s.id, s);
      if (s.state === 'running') {
        s.state = 'paused';
        s.pauseReason = 'recovery';
        this.persist(s);
        this.emit(s, 'state', { state: 'paused', reason: 'recovery', checkpoint: s.checkpoint });
      }
    }
  }

  /**
   * Graceful stop. With durable state, running sessions pause at their next safe boundary
   * (reason: recovery) so they resume after the restart; without it they are cancelled.
   */
  async stop(): Promise<void> {
    // 1) Stop taking commands first, so the Hub cannot resume work we are about to pause.
    this.stopping = true;
    this.pollCtrl?.abort();
    // 2) Pause (durable) or cancel (in-memory) running sessions at their next safe boundary.
    if (this.store) {
      for (const s of this.sessions.values()) if (s.state === 'running') { s.stopRequest = 'pause'; s.pauseReason = 'recovery'; }
      this.stopCtrl.abort();
      const deadline = Date.now() + this.opts.stopWaitMs;
      // A Git operation is waited out even past the deadline (each git command has its own timeout):
      // abandoning it would lose the claim for what it already recorded on disk (worktree, commit).
      const waiting = () => [...this.sessions.values()].some((s) => s.state === 'running' && (Date.now() < deadline || (s.gitBusy ?? 0) > 0));
      while (waiting()) await sleep(50);
      // R6: never close the store under a session that is still running (e.g. a push in flight). Store
      // it as paused(recovery) with its last checkpoint now, as restart recovery would, and ignore its
      // late outcome: after the restart it resumes and asks for a new permit (a push that still lands
      // is claimed then, or found already claimed).
      for (const s of this.sessions.values()) {
        if (s.state !== 'running') continue;
        this.finishState(s, { kind: 'paused', reason: 'recovery', checkpoint: s.checkpoint });
        this.persist(s);
        s.abandoned = true;
      }
    } else {
      for (const s of this.sessions.values()) if (s.state === 'running') s.stopRequest = 'cancel';
    }
    this.running = false;
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.pollCtrl?.abort();
    await Promise.allSettled(this.loops);
    // Tell the Hub we are going away on purpose — best effort and bounded: a hung Hub must not keep
    // the agent from exiting (offline is detected by heartbeat anyway; state is already persisted).
    await this.hubFetch('/node/v1/bye', { method: 'POST', body: '{}', signal: AbortSignal.timeout(1500) }).catch(() => {});
    await this.closeMcp();
    this.closed = true;
    this.store?.close();
    this.removeGitTmp();
  }

  private removeGitTmp(): void {
    if (this.gitTmp) rmSync(this.gitTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    this.gitTmp = null;
  }

  /** Test hook: die like `kill -9` — no flush, no final events, state file left as it is. */
  async crash(): Promise<void> {
    this.crashed = true;
    this.running = false;
    if (this.probeTimer) clearInterval(this.probeTimer);
    this.pollCtrl?.abort();
    for (const s of this.sessions.values()) if (s.state === 'running') s.stopRequest = 'cancel';
    this.store?.close();
    await this.closeMcp();
    this.removeGitTmp();
  }

  private async closeMcp(): Promise<void> {
    if (!this.mcpServer) return;
    const closed = new Promise<void>((r) => this.mcpServer!.close(() => r()));
    this.mcpServer.closeAllConnections();
    await closed;
    this.mcpServer = null;
  }

  private persist(s: LocalSession): void {
    if (this.crashed || this.closed || s.abandoned || !this.store) return;
    this.store.saveSession({ id: s.id, assignment: s.assignment, state: s.state, seq: s.seq, checkpoint: s.checkpoint, pauseReason: s.pauseReason, input: s.input });
  }

  /** Simulates losing the network path to the Hub (Tailscale down, Wi-Fi off…). */
  setPartitioned(value: boolean): void {
    this.partitioned = value;
    if (value) this.pollCtrl?.abort();
  }

  sessionState(sessionId: string): LocalSession['state'] | undefined {
    return this.sessions.get(sessionId)?.state;
  }

  /** For tests/diagnostics: the node-MCP token handed to a session's AI CLI. */
  sessionMcpToken(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.localToken;
  }

  // ───────────────────────────── Hub connection ─────────────────────────────

  private async hubFetch(path: string, init: RequestInit = {}, extraMs = 0): Promise<any> {
    if (this.partitioned) throw new Error('network_partition');
    // A hung Hub must not block the caller for minutes (R2; fetch alone waits ~300 s for headers): the
    // flush mutex would stall every later flush, including the publish loop's pre-permit flush and its cancel check.
    const limit = AbortSignal.timeout(this.opts.hubTimeoutMs + extraMs);
    const res = await fetch(`${this.opts.hubUrl}${path}`, {
      ...init,
      signal: init.signal ? AbortSignal.any([init.signal, limit]) : limit,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.opts.token}` },
    });
    if (!res.ok) throw new Error(`hub_${res.status}`);
    return res.json();
  }

  private async hello(): Promise<void> {
    const body: NodeHello = {
      name: this.opts.name,
      capabilities: {
        agents: Object.keys(this.opts.drivers).filter((a) => this.opts.policy.agents.includes(a)),
        modes: [...this.opts.policy.allowedModes],
        localAccounts: Object.entries(this.opts.localAccounts).map(([localRef, a]) => ({ localRef, provider: a.provider, ...(this.logins.has(localRef) ? { login: this.logins.get(localRef) } : {}) })),
        maxConcurrency: this.opts.policy.maxConcurrency,
        tools: this.tools,
        resources: localResources(this.opts.labels),
        permissions: { commands: (this.opts.policy.commands ?? []).map((c) => path.basename(c)), workspaceRoots: this.opts.policy.workspaceRoots.length, network: this.opts.network },
        ...(gitRepos(this.opts.policy).length ? { git: { version: this.gitVersion, repos: gitRepos(this.opts.policy) } } : {}),
      },
      sessions: [...this.sessions.values()]
        .filter((s) => s.state !== 'done')
        .map((s) => ({ sessionId: s.id, state: s.state as 'running' | 'paused' | 'idle', pauseReason: s.state === 'paused' ? s.pauseReason : undefined })),
      bootId: this.bootId,
    };
    await this.hubFetch('/node/v1/hello', { method: 'POST', body: JSON.stringify(body) });
  }

  private async pollLoop(): Promise<void> {
    while (this.running && !this.stopping) {
      try {
        if (!this.helloDone) {
          await this.hello();
          this.helloDone = true;
        }
        this.pollCtrl = new AbortController();
        const { commands } = (await this.hubFetch(`/node/v1/commands?wait=${this.opts.pollWaitMs}`, {
          signal: this.pollCtrl.signal,
        }, this.opts.pollWaitMs)) as { commands: NodeCommand[] };
        const ids: number[] = [];
        for (const c of commands) {
          if (!this.handled.has(c.id) && !this.store?.isHandled(c.id)) {
            this.handled.add(c.id);
            this.handle(c);
            this.store?.markHandled(c.id);
          }
          ids.push(c.id);
        }
        if (ids.length) await this.hubFetch('/node/v1/commands/ack', { method: 'POST', body: JSON.stringify({ ids }) });
      } catch (err) {
        this.helloDone = false;
        // Never fail silently: report why the Hub is unreachable, once per distinct reason (no secrets).
        const reason = (err as Error).message;
        if (this.running && reason !== this.lastHubError && !this.partitioned && reason !== 'This operation was aborted') {
          this.lastHubError = reason;
          console.warn(`[agent] ${this.opts.name}: hub request failed (${reason}); retrying every ${this.opts.retryMs} ms`);
        }
        if (this.running && !this.stopping) await sleep(this.opts.retryMs);
        continue;
      }
      this.lastHubError = null;
    }
  }

  private async flushLoop(): Promise<void> {
    while (this.running) {
      await sleep(this.opts.flushMs);
      await this.flush();
    }
    await this.flush();
  }

  private flushing: Promise<void> | null = null;

  /** One flush at a time: the loop and O8C-4's pre-permit flush must never send or splice the same batch twice. */
  private async flush(): Promise<void> {
    while (this.flushing) await this.flushing;
    this.flushing = this.flushOnce().finally(() => { this.flushing = null; });
    return this.flushing;
  }

  private async flushOnce(): Promise<void> {
    if (this.outbox.length === 0 || this.partitioned) return;
    // Batch by count and size (artifact events can carry up to ~256 KB of content).
    const batch: AgentEvent[] = [];
    let bytes = 0;
    for (const e of this.outbox) {
      const size = JSON.stringify(e).length;
      if (batch.length && (batch.length >= 200 || bytes + size > 2_000_000)) break;
      batch.push(e);
      bytes += size;
    }
    try {
      // Up to ~2 MB per batch: allow 1 s per 50 KB on top, so a slow uplink is not cut off and resent forever.
      await this.hubFetch('/node/v1/events', { method: 'POST', body: JSON.stringify({ events: batch }) }, Math.ceil(bytes / 50));
      // Only drop after the Hub acknowledged them; a crash before this line replays them and the
      // Hub deduplicates by (sessionId, seq).
      this.outbox.splice(0, batch.length);
      this.store?.deleteEvents(batch);
    } catch {
      this.helloDone = false;
    }
  }

  // ───────────────────────────── commands ─────────────────────────────

  private handle(c: NodeCommand): void {
    if (c.type === 'start') {
      const a = c.assignment;
      // Relative workspace → inside this node's first workspace root (still checked by the policy below).
      if (!path.isAbsolute(a.spec.workspace) && this.opts.policy.workspaceRoots[0]) {
        a.spec = { ...a.spec, workspace: path.join(this.opts.policy.workspaceRoots[0], a.spec.workspace) };
      }
      if (this.sessions.has(a.sessionId)) return;
      const s: LocalSession = {
        id: a.sessionId, assignment: a, state: 'running', seq: 0, checkpoint: a.checkpoint,
        stopRequest: null, pauseReason: 'user', localToken: randomBytes(18).toString('base64url'),
      };
      this.sessions.set(s.id, s);
      this.persist(s);
      // I5: the Hub's local (no AI) account may only drive execution drivers on this node.
      const reason = checkAssignment(this.opts.policy, a, this.activeCount() - 1)
        ?? (a.provider === 'local' && this.opts.drivers[a.spec.agent]?.kind !== 'execution' ? 'policy:local_account_ai_driver' : null)
        // D9: a Git session takes its code from the repo, never from Hub artifact inputs.
        ?? (a.spec.git && a.spec.inputs?.length ? 'policy:git_inputs' : null);
      if (reason) {
        s.state = 'done';
        this.persist(s);
        this.emit(s, 'state', { state: 'rejected', reason });
        return;
      }
      this.launch(s);
      return;
    }
    const s = this.sessions.get(c.sessionId);
    if (!s) return; // unknown to this process (e.g. node restarted): hello reconciliation handles it
    if (c.type === 'pause') {
      if (s.state === 'running') {
        s.stopRequest = 'pause';
        s.pauseReason = c.reason;
      } else if (s.state === 'paused') {
        this.emit(s, 'state', { state: 'paused', reason: s.pauseReason, checkpoint: s.checkpoint });
      }
    } else if (c.type === 'resume') {
      if (s.state === 'paused') {
        if (c.gatewayToken) s.assignment.gatewayToken = c.gatewayToken;
        this.launch(s);
      } else if (s.state === 'running') {
        this.emit(s, 'state', { state: 'running' });
      }
    } else if (c.type === 'message') {
      if (s.state !== 'idle') {
        this.emit(s, 'instruction', { messageId: c.messageId, state: 'rejected', reason: `session is ${s.state}` });
        return;
      }
      if (c.gatewayToken) s.assignment.gatewayToken = c.gatewayToken;
      s.input = c.text;
      this.persist(s);
      this.emit(s, 'instruction', { messageId: c.messageId, state: 'acknowledged' });
      this.launch(s);
    } else if (c.type === 'close') {
      if (s.state === 'idle' || s.state === 'paused') {
        s.state = 'done';
        this.persist(s);
        const git = s.assignment.spec.git;
        const head = git && this.git?.head(s.id);
        if (git && head) this.emit(s, 'git', { kind: 'completion', repo: git.repo, branch: git.branch, headSha: head });
        this.emit(s, 'state', { state: 'completed', summary: 'closed by owner' });
        this.endGit(s);
      }
    } else if (c.type === 'cancel') {
      if (s.state === 'running') s.stopRequest = 'cancel';
      else if (s.state === 'paused' || s.state === 'idle') {
        s.state = 'done';
        this.persist(s);
        this.emit(s, 'state', { state: 'cancelled' });
        this.endGit(s);
      }
    }
  }

  private activeCount(): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s.state === 'running') n++;
    return n;
  }

  private launch(s: LocalSession): void {
    if (this.crashed) return;
    const driver = this.opts.drivers[s.assignment.spec.agent];
    s.state = 'running';
    s.stopRequest = null;
    this.persist(s);
    this.emit(s, 'state', { state: 'running' });
    if (!driver) return this.finish(s, { kind: 'failed', error: 'driver_missing' });
    let access: ModelAccess;
    try {
      access = this.resolveAccess(s.assignment);
    } catch (err) {
      return this.finish(s, { kind: 'failed', error: (err as Error).message });
    }
    const ctx: DriverContext = {
      sessionId: s.id,
      mode: s.assignment.mode,
      spec: s.assignment.spec,
      checkpoint: s.checkpoint,
      input: s.input,
      access,
      fetch: access.viaHub ? this.hubRoutedFetch : fetch,
      progress: (text, data) => this.emit(s, 'progress', { text, ...data }),
      usage: (u) => this.emit(s, 'usage', { ...u }),
      artifact: (a) => this.emit(s, 'artifact', { ...a }),
      quotaStatus: (q) => this.emit(s, 'quota', { kind: 'status', status: q.status, windows: q.windows, source: q.source }),
      saveCheckpoint: (cp) => {
        s.checkpoint = cp;
        this.persist(s);
      },
      stopRequested: () => s.stopRequest,
      pauseReason: () => s.pauseReason,
      mcp: this.mcpUrl ? { url: this.mcpUrl, token: s.localToken } : undefined,
    };
    const inputs = s.assignment.spec.inputs ?? [];
    // O4: an orchestrator turn gets a fresh job token from the Hub (the previous one is revoked).
    const fleet = s.assignment.spec.role === 'orchestrator'
      ? this.fetchFleetToken(s.id).then((f) => {
        s.fleetToken = f.token;
        ctx.fleet = { url: `${this.opts.hubUrl}/mcp`, token: f.token, tools: f.tools };
      })
      : Promise.resolve();
    const staged = inputs.length && !s.assignment.inputsStaged
      ? stageInputs(s.assignment.spec.workspace, inputs, (id) => this.fetchInput(s.id, id)).then((n) => {
        s.assignment.inputsStaged = true;
        this.persist(s);
        this.emit(s, 'progress', { text: `staged ${inputs.length} input file(s) (${n} fetched, SHA-256 verified)`, action: 'inputs', files: inputs.length });
      })
      : Promise.resolve();
    // O8b: a Git session runs in its own worktree of the repo, made (or reused after a restart) here.
    const git = s.assignment.spec.git;
    const worktree = git
      ? this.gitOp(s, () => this.gitEngine().prepare(s.id, git, s.assignment.spec.workspace)).then(({ record, claim }) => {
        if (claim) this.emit(s, 'git', claim);
        ctx.spec = { ...ctx.spec, workspace: record.path };
      }, (err) => {
        if (err instanceof GitEngineError) this.emit(s, 'git', { ...err.claim });
        throw err;
      })
      : Promise.resolve();
    // R6: a durable stop() that came while this was being set up: do not start the AI, pause right here.
    const run = (): Promise<DriverOutcome> => s.abandoned || (this.stopping && s.stopRequest === 'pause')
      ? Promise.resolve({ kind: 'paused', reason: s.pauseReason ?? 'recovery', checkpoint: s.checkpoint })
      : driver.run(ctx);
    Promise.all([staged, fleet, worktree]).then(run).then(
      async (o) => this.finish(s, await this.afterTurn(s, o)),
      (err) => this.finish(s, { kind: 'failed', error: String((err as Error)?.message ?? err) }),
    );
  }

  /** The node's Git engine (state under the agent's state dir, or a private temp dir without one). */
  private gitEngine(): GitEngine {
    if (!this.git) {
      let stateDir = this.opts.stateDir;
      if (!stateDir) {
        stateDir = mkdtempSync(path.join(tmpdir(), 'fleet-agent-git-'));
        chmodSync(stateDir, 0o700);
        this.gitTmp = stateDir;
      }
      this.git = new GitEngine({ stateDir, policy: this.opts.policy, nodeName: this.opts.name });
    }
    return this.git;
  }

  /**
   * O8b: after a completed turn of a Git session, commit what changed (agent identity, checks first)
   * and report the claim. A failed commit fails the session. Never throws.
   */
  private async afterTurn(s: LocalSession, o: DriverOutcome): Promise<DriverOutcome> {
    const git = s.assignment.spec.git;
    // R6: an abandoned session (stop() stored it as paused) must not commit late: its resume does that.
    if (!git || o.kind !== 'completed' || this.crashed || s.abandoned) return o;
    const engine = this.gitEngine();
    let claim: Awaited<ReturnType<GitEngine['afterTurn']>>;
    try {
      claim = await this.gitOp(s, () => engine.afterTurn(s.id, git));
    } catch {
      claim = { kind: 'failed', repo: git.repo, branch: git.branch, stage: 'commit', reason: 'commit_failed' };
    }
    if (this.crashed || s.abandoned) return o;
    this.emit(s, 'git', { ...claim });
    if (claim.kind === 'failed') return { kind: 'failed', error: `git_${claim.stage}_failed: ${claim.reason}` };
    if (!s.assignment.spec.interactive) {
      // O8c: a finished task with commits is published to its fleet branch (publish: branch only).
      const head = engine.head(s.id) ?? git.baseSha;
      if (git.publish === 'branch' && head !== git.baseSha) {
        const published = await this.publishWithPermit(s, git, head);
        if (this.crashed) return o;
        if (published) return published;
      }
      if (claim.kind !== 'completion') this.emit(s, 'git', { kind: 'completion', repo: git.repo, branch: git.branch, headSha: head });
    }
    return o;
  }

  /**
   * O8C-4 (A-21): every push needs a fresh one-time permit from the Hub, which checks D23 on GitHub at
   * that moment. Denied, unreachable or unclear → no push; wait (exponential backoff) and ask again
   * with a NEW permit, never reusing one. The push itself is bounded by the permit's lifetime. The
   * result is reported synchronously; if the answer is lost, the next permit request learns whether
   * the claim was accepted (and pushing the same head again is a no-op). Stops when the session is
   * cancelled or the agent stops. Returns null when published, else the failed outcome.
   */
  private async publishWithPermit(s: LocalSession, git: SessionGit, head: string): Promise<DriverOutcome | null> {
    const engine = this.gitEngine();
    const { initialMs, maxMs } = this.opts.publishRetry;
    let delay = initialMs;
    const call = async (path: string, body: unknown): Promise<Record<string, unknown> | null> => {
      if (this.partitioned) return null;
      try {
        const res = await fetch(`${this.opts.hubUrl}/node/v1/sessions/${encodeURIComponent(s.id)}/${path}`, {
          method: 'POST', headers: { authorization: `Bearer ${this.opts.token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
          // A stop ends only the permit request (the live D23 check); a claim after a push must still be delivered.
          signal: path === 'publish-permit' ? AbortSignal.any([AbortSignal.timeout(45_000), this.stopCtrl.signal]) : AbortSignal.timeout(45_000),
        });
        return res.ok ? (await res.json()) as Record<string, unknown> : null;
      } catch {
        return null;
      }
    };
    // Cancel ends the attempt; a pause (owner pause, or agent stop/restart) keeps it: it resumes from its
    // last checkpoint like any paused session and asks for a new permit then. Neither ever pushes.
    const halted = (): DriverOutcome | null => {
      if (this.crashed) return { kind: 'cancelled' };
      if (s.stopRequest === 'cancel') return { kind: 'cancelled' };
      if (s.stopRequest === 'pause' || !this.running) return { kind: 'paused', reason: s.pauseReason ?? 'recovery', checkpoint: s.checkpoint };
      return null;
    };
    const wait = async () => {
      const until = Date.now() + delay;
      delay = Math.min(delay * 2, maxMs);
      while (Date.now() < until && !halted()) await sleep(Math.min(200, until - Date.now()));
    };
    const ref = { repo: git.repo, branch: git.branch, headSha: head };
    for (;;) {
      const stop = halted();
      if (stop) return stop;
      // The Hub decides on the claims it has: deliver this session's pending events (the commit) first.
      await this.flush();
      if (this.outbox.some((e) => e.sessionId === s.id)) { await wait(); continue; }
      const askedAt = Date.now();
      const answer = await call('publish-permit', ref);
      if (answer?.alreadyClaimed === true) return null;
      if (typeof answer?.denied === 'string') {
        if (answer.denied === 'attempt_cancelled') return { kind: 'cancelled' };
        if (answer.retry !== true) return { kind: 'failed', error: `git_publish_failed: permit_refused:${String(answer.denied).slice(0, 80)}` };
        await wait();
        continue;
      }
      const permitId = typeof answer?.permitId === 'string' ? answer.permitId : null;
      const ttl = Number(answer?.expiresInMs);
      if (!permitId || !Number.isFinite(ttl)) { await wait(); continue; } // unreachable or unclear: ask again later
      // The permit's lifetime counts from when it was requested; keep 10 s for the claim. Too little
      // left, or stopped meanwhile (the Hub then revoked it too): no push, ask again later.
      const left = askedAt + ttl - 10_000 - Date.now();
      const late = halted();
      if (late) return late;
      if (left < 2_000) { await wait(); continue; }
      // The push and its claim are one Git operation for stop() (R6): a landed push is claimed before exit.
      const { pushed, claim } = await this.gitOp(s, async () => {
        const p = await engine.publish(s.id, git, { timeoutMs: left });
        if (p.kind === 'failed' || this.crashed) return { pushed: p, claim: null };
        return { pushed: p, claim: await call(`publish-permit/${encodeURIComponent(permitId)}/claim`, p) };
      });
      if (this.crashed) return { kind: 'cancelled' };
      if (pushed.kind === 'failed') {
        const why = halted();
        if (why?.kind === 'cancelled') return why; // cancelled while pushing: not a failure (no retry)
        // As before O8C-4: a failed push (remote, guard, credential or timeout) fails the attempt.
        this.emit(s, 'git', { ...pushed });
        return { kind: 'failed', error: `git_publish_failed: ${pushed.reason}` };
      }
      if (claim?.accepted === true) return null;
      const refused = typeof claim?.refused === 'string' ? claim.refused : null;
      // Lost answer, an expired permit, or a permit the Hub no longer knows (restarted, or the attempt was
      // cancelled meanwhile): ask again. The next request re-checks everything and says if the attempt
      // is gone (cancelled) or already claimed. Any other refusal is final.
      if (refused && refused !== 'publish_permit_expired' && refused !== 'publish_permit_unknown') return { kind: 'failed', error: `git_publish_failed: claim_refused:${refused.slice(0, 80)}` };
      await wait();
    }
  }

  private async fetchFleetToken(sessionId: string): Promise<{ token: string; tools: string[] }> {
    if (this.partitioned) throw new Error('orchestrator_token_unavailable: network_partition');
    const res = await fetch(`${this.opts.hubUrl}/node/v1/sessions/${encodeURIComponent(sessionId)}/fleet-token`, {
      method: 'POST', headers: { authorization: `Bearer ${this.opts.token}`, 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`orchestrator_token_unavailable: hub refused (${res.status})`);
    const body = (await res.json()) as { token?: unknown; tools?: unknown };
    if (typeof body.token !== 'string' || !Array.isArray(body.tools)) throw new Error('orchestrator_token_unavailable: bad response');
    return { token: body.token, tools: body.tools.filter((t): t is string => typeof t === 'string' && /^[a-z_]{1,64}$/.test(t)) };
  }

  /** O2b: one dependency artifact, authorized by the Hub for THIS node's session only. */
  private async fetchInput(sessionId: string, artifactId: number): Promise<Buffer> {
    if (this.partitioned) throw new Error('input_rejected: network_partition');
    const res = await fetch(`${this.opts.hubUrl}/node/v1/artifacts/${artifactId}?sessionId=${encodeURIComponent(sessionId)}`, {
      headers: { authorization: `Bearer ${this.opts.token}` }, signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`input_rejected: hub refused artifact ${artifactId} (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > INPUT_LIMITS.fileBytes) throw new Error(`input_rejected: artifact ${artifactId} too large`);
    return buf;
  }

  /** Model traffic to the Hub gateway shares the Hub network path (and its partitions). */
  private hubRoutedFetch: typeof fetch = (input, init) => {
    if (this.partitioned) return Promise.reject(new Error('network_partition'));
    return fetch(input, init);
  };

  /** The only place where execution modes differ on the node. */
  private resolveAccess(a: SessionAssignment): ModelAccess {
    if (a.provider === 'local') {
      // Built-in local account: no provider, no credential, no model access of any kind.
      return { baseUrl: '', headers: {}, env: {}, viaHub: false };
    }
    if (a.mode === 'node_subscription') {
      const local = this.opts.localAccounts[a.localRef ?? ''];
      if (!local || local.provider !== a.provider) throw new Error('local_account_missing');
      const env = local.env ?? {};
      const bad = Object.keys(env).find((k) => PROFILE_ENV_FORBIDDEN.test(k));
      if (bad) throw new Error(`local_account_env_forbidden:${bad}`);
      return {
        baseUrl: local.baseUrl ?? '',
        headers: local.token ? { authorization: `Bearer ${local.token}` } : {},
        env: { ...env }, // real CLIs use their own on-disk login, selected by profile env
        viaHub: false,
      };
    }
    if (!a.gatewayToken) throw new Error('gateway_token_missing');
    const baseUrl = `${this.opts.hubUrl}/gateway/${a.provider}`;
    return {
      baseUrl,
      headers: { authorization: `Bearer ${a.gatewayToken}` },
      env: { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: a.gatewayToken },
      viaHub: true,
    };
  }

  private finish(s: LocalSession, o: DriverOutcome): void {
    if (this.crashed || s.abandoned) return; // a killed process reports nothing; an abandoned one already did
    this.finishState(s, o);
    this.persist(s);
    this.endGit(s);
  }

  /** A Git session that is over: forget its record (its worktree stays; a retry here replaces it). */
  private endGit(s: LocalSession): void {
    if (s.state === 'done' && s.assignment.spec.git && this.git) this.git.forget(s.id);
  }

  private finishState(s: LocalSession, o: DriverOutcome): void {
    switch (o.kind) {
      case 'completed':
        this.emit(s, 'result', { summary: o.summary });
        if (s.assignment.spec.interactive) {
          // Interactive: keep the session (and its workspace) and wait for the next instruction.
          s.state = 'idle';
          s.input = undefined;
          this.emit(s, 'state', { state: 'awaiting_input', summary: o.summary });
        } else {
          s.state = 'done';
          this.emit(s, 'state', { state: 'completed', summary: o.summary });
        }
        break;
      case 'paused':
        s.state = 'paused';
        s.pauseReason = o.reason;
        s.checkpoint = o.checkpoint;
        if (o.signal) this.emit(s, 'quota', { ...o.signal });
        this.emit(s, 'state', { state: 'paused', reason: o.reason, checkpoint: o.checkpoint });
        break;
      case 'cancelled':
        s.state = 'done';
        this.emit(s, 'state', { state: 'cancelled' });
        break;
      case 'failed':
        s.state = 'done';
        this.emit(s, 'state', { state: 'failed', error: o.error });
        break;
    }
  }

  /** Persist first, then queue for sending (persist-before-send). */
  private emit(s: LocalSession, type: AgentEventType, data: Record<string, unknown>): void {
    if (this.crashed || this.closed || s.abandoned) return;
    const e: AgentEvent = { sessionId: s.id, seq: ++s.seq, type, data: this.redact(data, s) as Record<string, unknown>, ts: Date.now() };
    this.store?.appendEvent(e);
    this.outbox.push(e);
  }

  /** Never ship credentials in events: known tokens plus policy regexes. */
  private redact(v: unknown, s: LocalSession): unknown {
    if (typeof v === 'string') {
      let out = v;
      const secrets = [s.assignment.gatewayToken, s.localToken, s.fleetToken, this.opts.token,
        ...Object.values(this.opts.localAccounts).map((a) => a.token)].filter((x): x is string => !!x && x.length >= 8);
      for (const secret of secrets) out = out.split(secret).join('[REDACTED]');
      for (const re of this.redactors) out = out.replace(re, '[REDACTED]');
      return out;
    }
    if (Array.isArray(v)) return v.map((x) => this.redact(x, s));
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, this.redact(x, s)]));
    }
    return v;
  }

  // ───────────────────────────── node-level MCP server ─────────────────────────────

  private nodeTools(): McpTool<{ session: LocalSession }>[] {
    return [
      {
        name: 'node_info',
        description: 'Capabilities of this node and its current load.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        handler: () => ({
          name: this.opts.name,
          agents: Object.keys(this.opts.drivers),
          modes: this.opts.policy.allowedModes,
          maxConcurrency: this.opts.policy.maxConcurrency,
          activeSessions: this.activeCount(),
        }),
      },
      {
        name: 'session_report_progress',
        description: 'Report interim progress for the calling session; streamed live to the Hub and PWA.',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' }, percent: { type: 'number' } },
          required: ['text'],
          additionalProperties: false,
        },
        handler: (args: { text?: unknown; percent?: unknown }, ctx) => {
          if (typeof args.text !== 'string' || !args.text) throw new ToolError('invalid_text');
          if (ctx.session.state !== 'running') throw new ToolError('session_not_running');
          this.emit(ctx.session, 'progress', {
            text: args.text.slice(0, 4000),
            ...(typeof args.percent === 'number' ? { percent: args.percent } : {}),
            via: 'mcp',
          });
          return { ok: true };
        },
      },
    ];
  }

  private async startMcp(): Promise<void> {
    const tools = this.nodeTools();
    this.mcpServer = http.createServer(async (req, res) => {
      try {
        if (req.url !== '/mcp') return sendJson(res, 404, { error: 'not_found' });
        // Streamable HTTP: no server-initiated SSE stream offered → 405 on GET, per MCP spec.
        if (req.method !== 'POST') return sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
        const token = requestToken(req);
        const session = token ? [...this.sessions.values()].find((s) => s.localToken === token) : undefined;
        if (!session) return sendJson(res, 401, { error: 'unauthenticated' });
        const out = await handleMcpRequest(await readJson(req), tools, { session }, `ai-fleet-node:${this.opts.name}`);
        if (out === null) {
          res.writeHead(202).end();
          return;
        }
        sendJson(res, 200, out);
      } catch {
        if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' });
      }
    });
    await new Promise<void>((r) => this.mcpServer!.listen(0, '127.0.0.1', r));
    this.mcpUrl = `http://127.0.0.1:${(this.mcpServer.address() as AddressInfo).port}/mcp`;
  }
}
