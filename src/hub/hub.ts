import http from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { EventEmitter } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Store } from './store.ts';
import { assertMasterKey, decryptSecret, encryptSecret } from './secrets.ts';
import { buildHubTools } from './tools.ts';
import { handoffBrief, ORCHESTRATOR_KEY, orchestratorBrief } from './orchestrator.ts';
import { applyGitClaim, ATTEMPT_RESETTABLE, sanitizeGitClaim, type GitClaim, type GitState } from './git-guard.ts';
import { PERMIT_TTL_MS, PermitStore } from './publish-permit.ts';
import { gitLinks, isSha, isValidBaseRef, isValidFleetBranch, normalizeRepo, repoScopeGap, taskBranch } from '../shared/git.ts';
import { requirementText, safeRelPath, satisfies, statusFromSession, TASK_KEY, TASK_LIMITS, validateRequires } from './tasks.ts';
import { applySignal, isAvailable, parseRateLimit, type QuotaState } from '../shared/quota.ts';
import { HttpError, readJson, readRaw, requestToken, sendJson } from '../shared/http.ts';
import { handleMcpRequest, ToolError, type McpTool } from '../shared/mcp.ts';
import {
  EXECUTION_MODES,
  isExecutionDriver,
  isTerminal,
  type AgentEvent,
  type ExecutionMode,
  type NodeCapabilities,
  type LoginInfo,
  type NodeCommandPayload,
  type NodeHello,
  type QuotaPolicy,
  type QuotaSignal,
  type QuotaSource,
  type QuotaWindowStatus,
  type SessionSpec,
  type SessionState,
  INPUT_LIMITS,
  type JobGrant,
  type ResolvedInput,
  type TaskGitSpec,
  type TaskInput,
  type TaskKind,
  type TaskRequires,
  type TaskStatus,
  TERMINAL_TASK_STATUSES,
} from '../shared/types.ts';

export interface HubOptions {
  dbPath: string;
  masterKey: Buffer;
  port?: number;
  host?: string;
  /** provider id → upstream base URL for the hub_api gateway, e.g. { anthropic: 'https://api.anthropic.com' } */
  upstreams?: Record<string, string>;
  tickMs?: number;
  /** A node with no poll for this long is offline; its sessions become `disconnected`. */
  nodeTimeoutMs?: number;
  /** A `disconnected` session becomes `lost` after this grace period. */
  lostAfterMs?: number;
  maxPollWaitMs?: number;
  /** Serve the PWA from this directory at /app/ in LIVE mode (same origin as the MCP API). */
  uiDir?: string;
  /**
   * Mode B (Hub-owned API credentials + gateway) is a dormant extension: off unless enabled
   * (FLEET_EXT_HUB_API=1). When off, nothing in the Hub can use, mint or route hub_api.
   */
  extHubApi?: boolean;
}

export interface HubCtx {
  tenantId: string;
  /** For a job token: the owner who created the job (the token acts on their behalf, within it). */
  userId: string;
  role: 'owner' | 'member';
  /** O3: set when the caller is a job-scoped orchestrator token, never an owner or user token. */
  job?: { id: string; grant: JobGrant };
}

/** O3: the only tools a job-scoped orchestrator token can see or call. */
export const JOB_TOKEN_TOOLS: readonly string[] = [
  'fleet_capabilities', 'job_get', 'task_create', 'task_get', 'task_list', 'task_wait', 'task_result', 'task_artifact',
  'task_send', 'task_cancel', 'task_retry', 'approval_request', 'approval_wait', 'approval_list', 'report_publish', 'report_list',
  'orchestrator_checkpoint',
];
const JOB_TOKEN_LIMITS = { maxTasks: TASK_LIMITS.tasksPerJob, defaultTtlMs: 12 * 3_600_000, maxTtlMs: 7 * 24 * 3_600_000 };

interface TokenRow { hash: string; kind: string; tenant_id: string; subject_id: string; scope: string | null; expires_at: number | null; revoked: number }
interface UserRow { id: string; tenant_id: string; email: string; role: 'owner' | 'member' }
interface NodeRow { id: string; tenant_id: string; name: string; capabilities: string; online: number; last_seen_at: number | null; boot_id: string | null }
interface AccountRow {
  id: string; tenant_id: string; provider: string; mode: ExecutionMode; scope: 'personal' | 'tenant';
  owner_user_id: string | null; label: string; secret_enc: string | null; policy: string;
  quota_status: 'available' | 'exhausted'; quota_reset_at: number | null; quota_source: QuotaSource | null;
  spent_usd: number; quota_windows: string | null; quota_windows_at: number | null;
}
interface SessionRow {
  id: string; tenant_id: string; created_by: string; account_id: string; mode: ExecutionMode;
  node_id: string | null; state: SessionState; desired: 'running' | 'paused' | 'cancelled';
  pause_reason: string | null; spec: string; checkpoint: string | null; rejected_by: string;
  summary: string | null; error: string | null; created_at: number; updated_at: number; disconnected_at: number | null;
  pin_node_id: string | null;
  task_id: string | null;
}
interface JobRow {
  id: string; tenant_id: string; title: string; status: 'open' | 'closed' | 'cancelled'; created_by: string; created_at: number; updated_at: number;
  grant: string | null; orchestrator_task_id: string | null; goal: string | null; checkpoint: string | null; checkpoint_at: number | null;
}
interface TaskRow {
  id: string; tenant_id: string; job_id: string; key: string | null; title: string; kind: TaskKind;
  spec: string; requires: string; depends_on: string; inputs: string; node_id: string | null; account_id: string | null;
  status: TaskStatus; wait_reason: string | null; current_session_id: string | null; attempts: number; max_attempts: number;
  summary: string | null; error: string | null; created_by: string; created_at: number; updated_at: number; finished_at: number | null;
}
interface GitWorkspaceRow {
  id: string; tenant_id: string; job_id: string; task_id: string; session_id: string | null; node_id: string | null;
  repo: string; branch: string; base_ref: string; publish: 'none' | 'branch';
  base_sha: string | null; head_sha: string | null; remote_head_sha: string | null; diff_base_sha: string | null;
  state: GitState; verified_at: number | null; last_error: string | null; created_at: number; updated_at: number;
  review_approval_id: string | null; reviewed_sha: string | null; pr_number: number | null; pr_state: string | null; ci_state: string | null; merge_sha: string | null;
}
/** Why a Git task cannot get a session in O8a: nothing resolves base_sha until O8d. */
/** O8f-1: the requester of Hub-created, SHA-bound review approvals. */
export const REVIEW_ACTOR = 'hub:review';
/** O8d-10: with the GitHub integration on, a Git task without a base is being resolved on GitHub. */
export const GIT_BASE_RESOLVING = 'git: resolving the base commit on GitHub';
export const GIT_BASE_WAIT = 'git: base commit not resolved — GitHub Read Integration (O8d) not configured';
interface ApprovalRow {
  id: string; tenant_id: string; job_id: string; task_id: string | null; requested_by: string; question: string; options: string;
  multi: number; allow_text: number; status: 'pending' | 'answered' | 'cancelled' | 'expired'; answer: string | null;
  answered_by: string | null; created_at: number; answered_at: number | null; expires_at: number;
}
interface InstructionRow { id: string; session_id: string; text: string; state: string; created_at: number; sent_at: number | null; delivered_at: number | null; acked_at: number | null; reason: string | null }

/** quota and recovery pauses resume automatically (desired stays running); user pauses never do. */
const PAUSE_REASONS: string[] = ['user', 'quota', 'recovery'];

/** ToS guardrail: consumer subscriptions are single-person; keep their usage shaped like one person's. */
export const SUBSCRIPTION_MAX_CONCURRENCY = 3;
const ACTIVE = `('assigned','running','resuming')`;
const EMPTY_CAPS: NodeCapabilities = { agents: [], modes: [], localAccounts: [], maxConcurrency: 0 };

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const isTaskTerminal = (st: TaskStatus) => TERMINAL_TASK_STATUSES.includes(st);
/** Reason a reasoning task waits when no node can run it with an available AI account. */
export const NO_AI_NODE = 'no AI-capable node';
const newToken = (prefix: string) => `${prefix}_${randomBytes(24).toString('base64url')}`;

export class Hub {
  readonly store: Store;
  url = '';
  private opts: Required<Omit<HubOptions, 'upstreams' | 'uiDir'>> & { upstreams: Record<string, string>; uiDir?: string };
  /** Execution modes this Hub serves (hub_api only with the extension enabled). */
  readonly modes: readonly ExecutionMode[];
  private server: http.Server | null = null;
  private timer: NodeJS.Timeout | null = null;
  private bus = new EventEmitter();
  private tools: McpTool<HubCtx>[];
  private jobTools: McpTool<HubCtx>[];

  constructor(opts: HubOptions) {
    assertMasterKey(opts.masterKey);
    this.opts = {
      port: 0,
      host: '127.0.0.1',
      upstreams: {},
      tickMs: 1000,
      nodeTimeoutMs: 45_000,
      lostAfterMs: 10 * 60_000,
      maxPollWaitMs: 25_000,
      extHubApi: false,
      ...opts,
    };
    this.modes = this.opts.extHubApi ? EXECUTION_MODES : ['node_subscription'];
    // A long-poll must return well before the heartbeat timeout, or a waiting node looks offline.
    this.opts.maxPollWaitMs = Math.max(100, Math.min(this.opts.maxPollWaitMs, Math.floor(this.opts.nodeTimeoutMs / 2)));
    this.store = new Store(opts.dbPath);
    this.bus.setMaxListeners(0);
    this.tools = buildHubTools(this);
    this.jobTools = this.tools.filter((t) => JOB_TOKEN_TOOLS.includes(t.name));
  }

  // ───────────────────────────── lifecycle ─────────────────────────────

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      this.route(req, res).catch((err) => this.fail(res, err));
    });
    await new Promise<void>((resolve) => this.server!.listen(this.opts.port, this.opts.host, resolve));
    const addr = this.server.address() as AddressInfo;
    this.url = `http://${this.opts.host}:${addr.port}`;
    this.timer = setInterval(() => this.tickSafe(), this.opts.tickMs);
    return this.url;
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.bus.emit('shutdown');
    if (this.server) {
      const closed = new Promise<void>((r) => this.server!.close(() => r()));
      this.server.closeAllConnections();
      await closed;
    }
    this.store.close();
  }

  /** Bootstrap without OAuth (prototype). Production: Google OIDC → users row → session cookie. */
  bootstrapTenant(name: string, ownerEmail: string): { tenantId: string; userId: string; token: string } {
    const tenantId = randomUUID();
    this.store.run('INSERT INTO tenants (id, name, created_at) VALUES (?,?,?)', tenantId, name, Date.now());
    const { userId, token } = this.addUser(tenantId, ownerEmail, 'owner');
    this.localAccountId(tenantId);
    return { tenantId, userId, token };
  }

  addUser(tenantId: string, email: string, role: 'owner' | 'member'): { userId: string; token: string } {
    const userId = randomUUID();
    this.store.run('INSERT INTO users (id, tenant_id, email, role) VALUES (?,?,?,?)', userId, tenantId, email, role);
    const token = newToken('fus');
    this.store.run('INSERT INTO tokens (hash, kind, tenant_id, subject_id) VALUES (?,?,?,?)', sha256(token), 'user', tenantId, userId);
    return { userId, token };
  }

  // ───────────────────────────── HTTP routing ─────────────────────────────

  private async route(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://hub');
    const p = url.pathname;
    if (p === '/healthz') return sendJson(res, 200, { ok: true });
    if (this.opts.uiDir && req.method === 'GET' && (p === '/' || p === '/app')) {
      res.writeHead(302, { location: '/app/' }).end();
      return;
    }
    if (this.opts.uiDir && req.method === 'GET' && p.startsWith('/app/')) return this.serveApp(p.slice('/app/'.length), res);
    if (p.startsWith('/gateway/')) {
      // Disabled extension: the route does not exist (no auth probe, no token check).
      if (!this.opts.extHubApi) throw new HttpError(404, 'not_found');
      return this.gateway(req, res, url);
    }
    if (p === '/mcp') return this.mcp(req, res);
    if (p === '/node/v1/enroll' && req.method === 'POST') return sendJson(res, 200, this.enroll(await readJson(req)));
    if (p.startsWith('/node/v1/')) {
      const node = this.authNode(req);
      if (p === '/node/v1/hello' && req.method === 'POST') return sendJson(res, 200, this.hello(node, await readJson(req)));
      if (p === '/node/v1/commands' && req.method === 'GET') return this.pollCommands(node, url, res);
      if (p === '/node/v1/commands/ack' && req.method === 'POST') return sendJson(res, 200, this.ackCommands(node, await readJson(req)));
      if (p === '/node/v1/events' && req.method === 'POST') return sendJson(res, 200, this.ingestEvents(node, await readJson(req, 8_000_000)));
      if (p === '/node/v1/bye' && req.method === 'POST') return sendJson(res, 200, this.bye(node));
      const ft = p.match(/^\/node\/v1\/sessions\/([\w-]{1,64})\/fleet-token$/);
      if (ft && req.method === 'POST') return sendJson(res, 200, this.issueOrchestratorToken(node, ft[1]!));
      // O8C-4: a push needs a fresh one-time permit (live D23 check); its result is reported synchronously.
      const pp = p.match(/^\/node\/v1\/sessions\/([\w-]{1,64})\/publish-permit$/);
      if (pp && req.method === 'POST') return sendJson(res, 200, await this.requestPublishPermit(node, pp[1]!, await readJson(req)));
      const pc = p.match(/^\/node\/v1\/sessions\/([\w-]{1,64})\/publish-permit\/([\w-]{20,64})\/claim$/);
      if (pc && req.method === 'POST') return sendJson(res, 200, this.claimWithPermit(node, pc[1]!, pc[2]!, await readJson(req)));
      const art = p.match(/^\/node\/v1\/artifacts\/(\d{1,12})$/);
      if (art && req.method === 'GET') return this.serveInputArtifact(node, Number(art[1]), url.searchParams.get('sessionId') ?? '', res);
    }
    throw new HttpError(404, 'not_found');
  }

  /**
   * PWA static files (public assets; all data goes through the token-protected MCP endpoint).
   * `config.json` tells the PWA it runs in LIVE mode against this Hub.
   */
  private async serveApp(rel: string, res: http.ServerResponse): Promise<void> {
    const security = {
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    };
    if (rel === 'config.json') return sendJson(res, 200, { mode: 'live', hub: { version: '0.2.0' }, extensions: this.opts.extHubApi ? ['hub_api'] : [] }, security);
    const root = await realpath(this.opts.uiDir!);
    let decoded: string;
    try { decoded = decodeURIComponent(rel || 'index.html'); } catch { throw new HttpError(400, 'bad_path'); }
    const file = path.resolve(root, decoded);
    if (file !== root && !file.startsWith(root + path.sep)) throw new HttpError(404, 'not_found');
    const real = await realpath(file).catch(() => null);
    if (!real || (real !== root && !real.startsWith(root + path.sep))) throw new HttpError(404, 'not_found');
    const body = await readFile(real).catch(() => null);
    if (!body) throw new HttpError(404, 'not_found');
    const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.png': 'image/png' };
    res.writeHead(200, { 'content-type': types[path.extname(real)] ?? 'application/octet-stream', ...security });
    res.end(body);
  }

  private fail(res: http.ServerResponse, err: unknown): void {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (err instanceof HttpError) return sendJson(res, err.status, { error: err.code, message: err.message });
    console.error('[hub] internal error', err);
    sendJson(res, 500, { error: 'internal_error' });
  }

  private authToken(req: http.IncomingMessage, kind: 'user' | 'node' | 'gateway'): TokenRow {
    const token = requestToken(req);
    if (!token) throw new HttpError(401, 'unauthenticated');
    const row = this.store.get<TokenRow>('SELECT * FROM tokens WHERE hash = ? AND kind = ? AND revoked = 0', sha256(token), kind);
    if (!row || (row.expires_at !== null && row.expires_at < Date.now())) throw new HttpError(401, 'unauthenticated');
    return row;
  }

  private authNode(req: http.IncomingMessage): NodeRow {
    const tok = this.authToken(req, 'node');
    const node = this.store.get<NodeRow>('SELECT * FROM nodes WHERE id = ? AND tenant_id = ?', tok.subject_id, tok.tenant_id);
    if (!node) throw new HttpError(401, 'unauthenticated');
    return node;
  }

  private async mcp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    const token = requestToken(req);
    if (!token) throw new HttpError(401, 'unauthenticated');
    const tok = this.store.get<TokenRow>(`SELECT * FROM tokens WHERE hash = ? AND kind IN ('user','job') AND revoked = 0`, sha256(token));
    if (!tok || (tok.expires_at !== null && tok.expires_at < Date.now())) throw new HttpError(401, 'unauthenticated');
    let ctx: HubCtx;
    let tools = this.tools;
    if (tok.kind === 'job') {
      // O3: a job token works only while its job is open, only inside that job, only with the
      // orchestrator toolset. It is never an owner token and never reaches accounts or nodes.
      const job = this.store.get<JobRow>('SELECT * FROM jobs WHERE id = ? AND tenant_id = ?', tok.subject_id, tok.tenant_id);
      if (!job || job.status !== 'open') throw new HttpError(401, 'unauthenticated');
      ctx = { tenantId: job.tenant_id, userId: job.created_by, role: 'member', job: { id: job.id, grant: JSON.parse(tok.scope ?? '{}') as JobGrant } };
      tools = this.jobTools;
    } else {
      const user = this.store.get<UserRow>('SELECT * FROM users WHERE id = ? AND tenant_id = ?', tok.subject_id, tok.tenant_id);
      if (!user) throw new HttpError(401, 'unauthenticated');
      ctx = { tenantId: user.tenant_id, userId: user.id, role: user.role };
    }
    const out = await handleMcpRequest(await readJson(req), tools, ctx, 'ai-fleet-hub');
    if (out === null) {
      res.writeHead(202).end();
      return;
    }
    sendJson(res, 200, out);
  }

  // ───────────────────────────── node protocol ─────────────────────────────

  private enroll(body: { code?: string; name?: string }): { nodeId: string; token: string } {
    if (typeof body.code !== 'string' || typeof body.name !== 'string' || !body.name.trim()) throw new HttpError(400, 'invalid_request');
    const now = Date.now();
    return this.store.tx(() => {
      const row = this.store.get<{ tenant_id: string; created_by: string }>(
        'SELECT tenant_id, created_by FROM enrollment_codes WHERE hash = ? AND used_at IS NULL AND expires_at > ?',
        sha256(body.code!), now);
      if (!row) throw new HttpError(401, 'invalid_enrollment_code');
      this.store.run('UPDATE enrollment_codes SET used_at = ? WHERE hash = ?', now, sha256(body.code!));
      const nodeId = randomUUID();
      this.store.run('INSERT INTO nodes (id, tenant_id, name, created_at) VALUES (?,?,?,?)', nodeId, row.tenant_id, body.name!.trim(), now);
      const token = newToken('fnd');
      this.store.run('INSERT INTO tokens (hash, kind, tenant_id, subject_id) VALUES (?,?,?,?)', sha256(token), 'node', row.tenant_id, nodeId);
      this.audit(row.tenant_id, `user:${row.created_by}`, 'node.enroll', nodeId, { name: body.name });
      this.nodeEvent(row.tenant_id, nodeId, 'enrolled', { name: body.name!.trim() });
      return { nodeId, token };
    });
  }

  private hello(node: NodeRow, body: NodeHello): { nodeId: string } {
    const caps = sanitizeCapabilities(body.capabilities, this.modes);
    const reported = new Map((Array.isArray(body.sessions) ? body.sessions : []).map((s) => [String(s.sessionId), {
      state: s.state === 'paused' ? 'paused' as const : s.state === 'idle' ? 'idle' as const : 'running' as const,
      pauseReason: PAUSE_REASONS.includes(s.pauseReason as string) ? (s.pauseReason as string) : 'user',
    }]));
    const now = Date.now();
    this.store.tx(() => {
      const bootId = typeof body.bootId === 'string' ? body.bootId.slice(0, 64) : null;
      if (node.last_seen_at === null) this.nodeEvent(node.tenant_id, node.id, 'online', { first: true });
      else if (node.online === 0) this.nodeEvent(node.tenant_id, node.id, 'reconnected', { offlineForMs: now - node.last_seen_at });
      if (bootId && node.boot_id && bootId !== node.boot_id) this.nodeEvent(node.tenant_id, node.id, 'restarted', { reason: 'agent process restarted' });
      this.store.run('UPDATE nodes SET capabilities = ?, online = 1, last_seen_at = ?, boot_id = COALESCE(?, boot_id) WHERE id = ?', JSON.stringify(caps), now, bootId, node.id);
      // Reconcile what the Hub believes runs on this node with what the node actually holds.
      const mine = this.store.all<SessionRow>(
        `SELECT * FROM sessions WHERE node_id = ? AND state IN ('running','resuming','disconnected','paused','awaiting_input')`, node.id);
      for (const s of mine) {
        const r = reported.get(s.id);
        reported.delete(s.id);
        if (r) {
          // A resume we issued is still waiting to be delivered: let it arrive instead of resetting
          // to paused and issuing a second resume (which would revoke the first one's token).
          if (s.state === 'resuming' && this.store.get(
            `SELECT id FROM commands WHERE node_id = ? AND session_id = ? AND acked = 0 AND json_extract(payload,'$.type') = 'resume'`, node.id, s.id)) continue;
          // The node is authoritative for what it actually holds (e.g. paused after a restart).
          if (s.state === 'disconnected' || s.state === 'resuming' || (s.state === 'running' && r.state !== 'running')) {
            this.updateSession(s.id, r.state === 'paused'
              ? { state: 'paused', pause_reason: r.pauseReason, disconnected_at: null }
              : r.state === 'idle' ? { state: 'awaiting_input', disconnected_at: null } : { state: 'running', disconnected_at: null });
            this.hubEvent(s, 'reconnected', { nodeId: node.id, state: r.state, pauseReason: r.state === 'paused' ? r.pauseReason : undefined });
          }
          continue;
        }
        const pendingStart = this.store.get<{ id: number }>(
          `SELECT id FROM commands WHERE node_id = ? AND session_id = ? AND acked = 0 AND json_extract(payload,'$.type') = 'start'`,
          node.id, s.id);
        if (pendingStart) {
          this.updateSession(s.id, { state: 'assigned', disconnected_at: null });
          continue;
        }
        this.markTerminal(s, 'lost', 'node_no_longer_holds_session');
      }
      // Sessions the node still runs but the Hub already gave up on: stop them (no duplicate work).
      for (const [sessionId] of reported) {
        const s = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ? AND tenant_id = ?', sessionId, node.tenant_id);
        if (s && isTerminal(s.state)) this.enqueue(node.id, { type: 'cancel', sessionId });
      }
      // I2: lost attempts this node no longer holds are confirmed released (a retry may now run).
      for (const s of this.store.all<SessionRow>(`SELECT * FROM sessions WHERE node_id = ? AND state = 'lost' AND task_id IS NOT NULL`, node.id)) {
        if (!reported.has(s.id)) this.markReleased(s, 'node no longer holds it');
      }
    });
    this.schedule();
    return { nodeId: node.id };
  }

  private async pollCommands(node: NodeRow, url: URL, res: http.ServerResponse): Promise<void> {
    if (!this.touchNode(node.id)) throw new HttpError(409, 'hello_required');
    const wait = Math.min(Math.max(Number(url.searchParams.get('wait') ?? 0) || 0, 0), this.opts.maxPollWaitMs);
    let cmds = this.pendingCommands(node.id);
    if (cmds.length === 0 && wait > 0) {
      await this.waitFor(`node:${node.id}`, wait);
      cmds = this.pendingCommands(node.id);
    }
    if (!this.touchNode(node.id)) throw new HttpError(409, 'hello_required');
    sendJson(res, 200, { commands: cmds });
  }

  private pendingCommands(nodeId: string) {
    // A `start` for a session cancelled or finished before delivery is dropped (acked), so a revoked
    // attempt never starts on the node (G2RO-F3 review). The matching `cancel` is then a no-op there.
    const dropped = this.store.all<{ id: number; session_id: string }>(`SELECT id, session_id FROM commands WHERE node_id = ? AND acked = 0
      AND json_extract(payload,'$.type') = 'start' AND session_id IN (SELECT id FROM sessions WHERE desired = 'cancelled' OR state IN ('completed','failed','cancelled','lost'))`, nodeId);
    for (const c of dropped) {
      this.store.tx(() => {
        this.store.run('UPDATE commands SET acked = 1 WHERE id = ? AND acked = 0', c.id);
        // Only a session still `assigned` is known not to have started; otherwise the node may have
        // started it (an ack can be lost), and its own `cancelled` report ends it.
        const sess = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', c.session_id);
        if (sess && sess.state === 'assigned') this.markTerminal(sess, 'cancelled', 'cancelled_before_start');
      });
    }
    return this.store
      .all<{ id: number; payload: string }>('SELECT id, payload FROM commands WHERE node_id = ? AND acked = 0 ORDER BY id LIMIT 100', nodeId)
      .map((c) => ({ id: c.id, ...JSON.parse(c.payload) }));
  }

  /** Returns false when the Hub had marked the node offline: it must re-hello so we can reconcile. */
  private touchNode(nodeId: string): boolean {
    const n = this.store.get<{ online: number }>('SELECT online FROM nodes WHERE id = ?', nodeId);
    if (!n || n.online === 0) return false;
    this.store.run('UPDATE nodes SET last_seen_at = ? WHERE id = ?', Date.now(), nodeId);
    return true;
  }

  private ackCommands(node: NodeRow, body: { ids?: unknown }): { acked: number } {
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is number => Number.isInteger(x)) : [];
    let acked = 0;
    for (const id of ids) {
      const changed = Number(this.store.run('UPDATE commands SET acked = 1 WHERE id = ? AND node_id = ? AND acked = 0', id, node.id).changes);
      acked += changed;
      if (!changed) continue;
      // An acknowledged `message` command means the node has the instruction.
      const c = this.store.get<{ payload: string }>('SELECT payload FROM commands WHERE id = ?', id);
      const payload = c ? JSON.parse(c.payload) : null;
      if (payload?.type === 'message') {
        this.store.run(`UPDATE instructions SET state = 'delivered', delivered_at = ? WHERE id = ? AND state = 'sent'`, Date.now(), payload.messageId);
        this.bus.emit(`session:${payload.sessionId}`);
      }
    }
    return { acked };
  }

  /** Graceful agent shutdown: mark offline now instead of waiting for the heartbeat timeout. */
  private bye(node: NodeRow): { ok: true } {
    this.store.run('UPDATE nodes SET online = 0 WHERE id = ?', node.id);
    this.nodeEvent(node.tenant_id, node.id, 'offline', { reason: 'agent stopped (graceful)' });
    return { ok: true };
  }

  private nodeEvent(tenantId: string, nodeId: string, type: string, data: Record<string, unknown>): void {
    this.store.run('INSERT INTO node_events (tenant_id, node_id, type, data, ts) VALUES (?,?,?,?,?)', tenantId, nodeId, type, JSON.stringify(data), Date.now());
  }

  private ingestEvents(node: NodeRow, body: { events?: AgentEvent[] }): { accepted: number } {
    const events = Array.isArray(body.events) ? body.events.slice(0, 500) : [];
    let accepted = 0;
    const touched = new Set<string>();
    this.store.tx(() => {
      for (const e of events) {
        if (this.applyNodeEvent(node, e)) {
          accepted++;
          touched.add(e.sessionId);
        }
      }
    });
    for (const id of touched) this.bus.emit(`session:${id}`);
    this.schedule();
    return { accepted };
  }

  private applyNodeEvent(node: NodeRow, e: AgentEvent): boolean {
    if (!e || typeof e.sessionId !== 'string' || !Number.isInteger(e.seq) || e.seq < 1) return false;
    const s = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ? AND tenant_id = ?', e.sessionId, node.tenant_id);
    if (!s) return false;
    if (s.node_id !== node.id) {
      // Least privilege: a node may only report on sessions currently assigned to it.
      this.audit(node.tenant_id, `node:${node.id}`, 'event.rejected_foreign_session', s.id, { type: e.type });
      return false;
    }
    let data: Record<string, unknown> = e.data && typeof e.data === 'object' ? e.data : {};
    if (e.type === 'git') {
      // D-O8a.3: a Git claim is applied (and only then stored as an event) or refused — a refused
      // claim is audited but never enters the session stream, the PWA or the orchestrator's view.
      const c = sanitizeGitClaim(data);
      if ('error' in c) {
        this.audit(node.tenant_id, `node:${node.id}`, 'git.event_rejected', s.id, { reason: c.error });
        return false;
      }
      if (this.store.get('SELECT 1 FROM events WHERE session_id = ? AND seq = ?', s.id, e.seq)) return false; // duplicate delivery
      // O8C-4: a push claim counts only through a publish permit (claimWithPermit), never on the event stream.
      const refused = c.kind === 'push' ? 'publish_claim_requires_permit' : this.applyGitClaimFor(node, s, c);
      if (refused) {
        this.audit(node.tenant_id, `node:${node.id}`, 'git.claim_refused', s.id, { kind: c.kind, reason: refused });
        return false;
      }
      data = { ...c };
    }
    let artifact: { path: string; size: number; sha256: string; content: string | null } | null = null;
    if (e.type === 'artifact') {
      artifact = sanitizeArtifact(data);
      if (!artifact) {
        this.audit(node.tenant_id, `node:${node.id}`, 'artifact.rejected', s.id, { path: String(data.path ?? '').slice(0, 200) });
        return false;
      }
      // Content lives in the artifacts table; the event log keeps metadata only.
      data = { path: artifact.path, size: artifact.size, sha256: artifact.sha256, inline: artifact.content !== null };
    }
    const ins = this.store.run(
      'INSERT OR IGNORE INTO events (tenant_id, session_id, seq, source, type, data, ts) VALUES (?,?,?,?,?,?,?)',
      s.tenant_id, s.id, e.seq, `node:${node.id}`, String(e.type), JSON.stringify(data), Number(e.ts) || Date.now());
    if (Number(ins.changes) === 0) return false; // duplicate delivery (retry after timeout / reconnect)

    if (artifact) {
      this.store.run('INSERT OR IGNORE INTO artifacts (tenant_id, session_id, path, size, sha256, content, created_at) VALUES (?,?,?,?,?,?,?)',
        s.tenant_id, s.id, artifact.path, artifact.size, artifact.sha256, artifact.content, Date.now());
    }
    if (e.type === 'instruction' && typeof data.messageId === 'string') {
      if (data.state === 'acknowledged') this.store.run(`UPDATE instructions SET state = 'acknowledged', acked_at = ? WHERE id = ? AND session_id = ? AND state IN ('sent','delivered')`, Date.now(), data.messageId, s.id);
      if (data.state === 'rejected') this.store.run(`UPDATE instructions SET state = 'rejected', reason = ? WHERE id = ? AND session_id = ?`, String(data.reason ?? '').slice(0, 300), data.messageId, s.id);
    }
    // I5: the built-in local account has no provider and no AI quota; nodes cannot give it one.
    const local = (e.type === 'quota' || e.type === 'usage') && this.account(s.account_id).provider === 'local';
    if (e.type === 'state') this.onNodeState(s, data);
    else if (local) { /* ignored */ }
    else if (e.type === 'quota' && data.kind === 'status') this.onQuotaStatus(s.account_id, sanitizeWindows(data.windows), `node:${node.id}`);
    else if (e.type === 'quota') this.onQuotaSignal(s.account_id, sanitizeSignal(data), `node:${node.id}`);
    else if (e.type === 'usage' && s.mode === 'node_subscription') {
      this.store.run('INSERT INTO usage (account_id, session_id, input_tokens, output_tokens, cost_usd, ts, cache_creation_tokens, cache_read_tokens) VALUES (?,?,?,?,NULL,?,?,?)',
        s.account_id, s.id, toInt(data.inputTokens), toInt(data.outputTokens), Date.now(), toInt(data.cacheCreationTokens), toInt(data.cacheReadTokens));
    }
    return true;
  }

  private onNodeState(s: SessionRow, d: Record<string, unknown>): void {
    const st = String(d.state);
    if (isTerminal(s.state)) {
      if (s.state === 'lost' && st === 'completed') {
        // `lost` was only the Hub's inference; the node finished the work while unreachable.
        // (A late cancelled/failed is usually our own zombie cancel or revoked token: keep `lost`.)
        this.updateSession(s.id, { state: 'completed', summary: typeof d.summary === 'string' ? d.summary.slice(0, 4000) : null, error: null });
        this.hubEvent(s, 'late_result_accepted', { state: st });
        this.markReleased(s, 'late result');
      } else if ((st === 'running' || st === 'paused') && s.node_id) {
        // Zombie: the Hub already gave up on it; stop it rather than risk duplicate work.
        this.enqueue(s.node_id, { type: 'cancel', sessionId: s.id });
      } else if (s.state === 'lost' && (st === 'cancelled' || st === 'failed')) {
        this.markReleased(s, `node reported ${st}`);
      }
      return;
    }
    switch (st) {
      case 'running':
        this.updateSession(s.id, { state: 'running', pause_reason: null, disconnected_at: null });
        if (s.desired === 'cancelled') this.enqueue(s.node_id!, { type: 'cancel', sessionId: s.id });
        else if (s.desired === 'paused') this.enqueue(s.node_id!, { type: 'pause', sessionId: s.id, reason: 'user' });
        break;
      case 'paused':
        if (s.state === 'resuming') {
          // Stale: the node emitted this pause before it received our resume (e.g. the recovery
          // pause replayed after a restart). Node events arrive in seq order, so a NEW pause always
          // follows a 'running' event. Keep the fresh gateway token and the resuming state.
          if (d.checkpoint !== undefined) this.updateSession(s.id, { checkpoint: JSON.stringify(d.checkpoint) });
          break;
        }
        this.updateSession(s.id, {
          state: 'paused',
          pause_reason: PAUSE_REASONS.includes(String(d.reason)) ? String(d.reason) : 'user',
          checkpoint: d.checkpoint === undefined ? s.checkpoint : JSON.stringify(d.checkpoint),
        });
        this.revokeGatewayTokens(s.id);
        if (s.desired === 'cancelled') this.enqueue(s.node_id!, { type: 'cancel', sessionId: s.id });
        break;
      case 'awaiting_input':
        this.updateSession(s.id, { state: 'awaiting_input', pause_reason: null, summary: typeof d.summary === 'string' ? d.summary.slice(0, 4000) : null, error: null });
        this.revokeGatewayTokens(s.id);
        this.deliverNextInstruction(this.session(s.id));
        break;
      case 'completed':
      case 'failed':
      case 'cancelled':
        this.updateSession(s.id, {
          state: st,
          summary: typeof d.summary === 'string' ? d.summary.slice(0, 4000) : null,
          error: typeof d.error === 'string' ? d.error.slice(0, 1000) : null,
        });
        this.revokeGatewayTokens(s.id);
        break;
      case 'rejected': {
        const rejected: string[] = JSON.parse(s.rejected_by);
        rejected.push(s.node_id!);
        this.updateSession(s.id, { state: 'queued', node_id: null, rejected_by: JSON.stringify(rejected) });
        this.revokeGatewayTokens(s.id);
        this.hubEvent(s, 'rejected_by_node', { nodeId: s.node_id, reason: String(d.reason ?? 'unknown') });
        break;
      }
    }
  }

  // ───────────────────────────── quota ─────────────────────────────

  onQuotaSignal(accountId: string, signal: QuotaSignal, reporter: string): void {
    const a = this.store.get<AccountRow>('SELECT * FROM accounts WHERE id = ?', accountId);
    if (!a) return;
    const now = Date.now();
    const before = quotaOf(a);
    const next = applySignal(before, signal, JSON.parse(a.policy) as QuotaPolicy, now);
    this.store.run('UPDATE accounts SET quota_status = ?, quota_reset_at = ?, quota_source = ?, quota_updated_at = ? WHERE id = ?',
      next.status, next.resetAt, next.source, now, accountId);
    this.store.run('INSERT INTO quota_signals (account_id, kind, reset_at, source, reporter, raw, ts) VALUES (?,?,?,?,?,?,?)',
      accountId, signal.kind, next.resetAt, next.source ?? signal.source, reporter, signal.raw?.slice(0, 300) ?? null, now);
    if (isAvailable(before, now) && !isAvailable(next, now)) {
      // Quota is per account: pause every active session on it, on every node.
      const active = this.store.all<SessionRow>(`SELECT * FROM sessions WHERE account_id = ? AND state IN ${ACTIVE} AND desired = 'running'`, accountId);
      for (const s of active) if (s.node_id) this.enqueue(s.node_id, { type: 'pause', sessionId: s.id, reason: 'quota' });
      this.audit(a.tenant_id, reporter, 'quota.exhausted', accountId, { resetAt: next.resetAt, source: next.source });
    }
  }

  /**
   * Proactive per-window status from a CLI (mode A). Stored per ACCOUNT (any node may report it).
   * A `rejected` window is an exhaustion signal; a high utilization only holds NEW work (running
   * sessions continue until the provider says stop). A node can never clear an exhaustion this way.
   */
  onQuotaStatus(accountId: string, windows: QuotaWindowStatus[], reporter: string): void {
    const a = this.store.get<AccountRow>('SELECT * FROM accounts WHERE id = ?', accountId);
    if (!a || windows.length === 0) return;
    const now = Date.now();
    this.store.run('UPDATE accounts SET quota_windows = ?, quota_windows_at = ? WHERE id = ?', JSON.stringify(windows), now, accountId);
    const rejected = windows.filter((w) => w.status === 'rejected');
    if (rejected.length) {
      const resetAt = Math.max(...rejected.map((w) => w.resetsAt ?? 0)) || undefined;
      this.onQuotaSignal(accountId, { kind: 'exhausted', resetAt, source: 'cli_status', raw: `rate_limit_event ${rejected.map((w) => w.name).join(',')} rejected` }, reporter);
    }
  }

  /** Why an account may not take NEW work right now (null = it may). */
  accountBlocked(a: AccountRow, now = Date.now()): string | null {
    if (!isAvailable(quotaOf(a), now)) return 'exhausted';
    const threshold = (JSON.parse(a.policy) as QuotaPolicy).pauseAtUtilization ?? 0.95;
    for (const w of liveWindows(a, now)) {
      if (w.status !== 'allowed' && w.status !== 'allowed_warning') return `window ${w.name} ${w.status}`;
      if (w.utilization >= threshold) return `window ${w.name} at ${Math.round(w.utilization * 100)}% (pause at ${Math.round(threshold * 100)}%)`;
    }
    return null;
  }

  // ───────────────────────────── scheduler & timers ─────────────────────────────

  private tickSafe(): void {
    try {
      this.tick();
    } catch (err) {
      console.error('[hub] tick failed', err);
    }
  }

  tick(): void {
    const now = Date.now();
    this.store.tx(() => {
      for (const n of this.store.all<NodeRow>('SELECT * FROM nodes WHERE online = 1 AND last_seen_at < ?', now - this.opts.nodeTimeoutMs)) {
        this.store.run('UPDATE nodes SET online = 0 WHERE id = ?', n.id);
        this.nodeEvent(n.tenant_id, n.id, 'offline', { reason: 'no heartbeat', lastSeenAt: n.last_seen_at });
        for (const s of this.store.all<SessionRow>(`SELECT * FROM sessions WHERE node_id = ? AND state IN ${ACTIVE}`, n.id)) {
          this.updateSession(s.id, { state: 'disconnected', disconnected_at: now });
          this.hubEvent(s, 'disconnected', { nodeId: n.id });
        }
      }
      for (const s of this.store.all<SessionRow>(`SELECT * FROM sessions WHERE state = 'disconnected' AND disconnected_at < ?`, now - this.opts.lostAfterMs)) {
        this.markTerminal(s, 'lost', 'node_disconnected');
      }
      this.closeApprovals(null, 'expired');
      for (const a of this.store.all<AccountRow>(`SELECT * FROM accounts WHERE quota_status = 'exhausted' AND quota_reset_at IS NOT NULL AND quota_reset_at <= ?`, now)) {
        this.store.run(`UPDATE accounts SET quota_status = 'available', quota_reset_at = NULL, quota_source = 'reset_elapsed', quota_updated_at = ? WHERE id = ?`, now, a.id);
        this.store.run('INSERT INTO quota_signals (account_id, kind, reset_at, source, reporter, raw, ts) VALUES (?,?,?,?,?,?,?)',
          a.id, 'available', null, 'reset_elapsed', 'hub', null, now);
      }
    });
    this.schedule();
  }

  schedule(): void {
    this.store.tx(() => {
      const now = Date.now();
      // 0) Reasoning tasks waiting for an AI-capable node: dispatch once one is available.
      for (const t of this.store.all<TaskRow>(`SELECT * FROM tasks WHERE status = 'queued' AND current_session_id IS NULL ORDER BY created_at`)) {
        this.startAttempt(t);
      }
      // 1) Resume paused sessions that want to run (quota pauses resume automatically; user pauses do not).
      for (const s of this.store.all<SessionRow>(`SELECT * FROM sessions WHERE state = 'paused' AND desired = 'running' AND node_id IS NOT NULL ORDER BY updated_at`)) {
        if (!this.modes.includes(s.mode)) continue;
        const a = this.account(s.account_id);
        const node = this.store.get<NodeRow>('SELECT * FROM nodes WHERE id = ?', s.node_id!);
        if (!node || node.online === 0 || this.accountBlocked(a, now)) continue;
        if (!this.accountHasCapacity(a) || !this.nodeHasCapacity(node)) continue;
        const gatewayToken = s.mode === 'hub_api' ? this.issueGatewayToken(s) : undefined;
        this.updateSession(s.id, { state: 'resuming' });
        this.enqueue(node.id, { type: 'resume', sessionId: s.id, gatewayToken });
        this.hubEvent(s, 'resume_requested', { nodeId: node.id });
      }
      // 2) Place queued sessions. A session never changes account (no silent account switching).
      for (const s of this.store.all<SessionRow>(`SELECT * FROM sessions WHERE state = 'queued' AND desired = 'running' ORDER BY created_at`)) {
        if (!this.modes.includes(s.mode)) {
          this.waitingEvent(s, 'hub_api extension disabled');
          continue;
        }
        // G2RO-F3: a Git attempt is re-checked when it is placed, not only when it was created. While it
        // waited for a node, its repo may have left a scope or the D23 publishing gate may have closed.
        // Then it stays queued with the reason (A-10) and is not assigned.
        const gitGap = s.task_id ? this.gitPlacementGap(s.task_id) : null;
        if (gitGap) {
          this.holdGitAttempt(s, gitGap);
          continue;
        }
        if (s.task_id) this.clearGitHold(s.task_id);
        const a = this.account(s.account_id);
        if (this.accountBlocked(a, now) || !this.accountHasCapacity(a)) continue;
        const spec = JSON.parse(s.spec) as SessionSpec;
        const candidates = this.eligibleNodes(s, a, spec, true);
        if (candidates.length === 0) this.explainWait(s, a);
        if (candidates.length === 0 && s.task_id) this.explainTaskWait(s, a, spec);
        if (candidates.length === 0) {
          if (JSON.parse(s.rejected_by).length > 0 && this.eligibleNodes(s, a, spec, false).length === 0) {
            this.markTerminal(s, 'failed', 'no_eligible_node_after_policy_rejections');
          }
          continue;
        }
        const node = candidates.sort((x, y) => this.nodeLoad(x.id) - this.nodeLoad(y.id))[0]!;
        const binding = this.store.get<{ local_ref: string }>('SELECT local_ref FROM account_bindings WHERE account_id = ? AND node_id = ?', a.id, node.id);
        const gatewayToken = s.mode === 'hub_api' ? this.issueGatewayToken(s) : undefined;
        this.updateSession(s.id, { state: 'assigned', node_id: node.id });
        this.enqueue(node.id, {
          type: 'start',
          assignment: {
            sessionId: s.id, mode: s.mode, provider: a.provider, accountId: a.id,
            localRef: binding?.local_ref, gatewayToken, spec,
            checkpoint: s.checkpoint ? JSON.parse(s.checkpoint) : undefined,
          },
        });
        this.hubEvent(s, 'assigned', { nodeId: node.id });
      }
    });
  }

  private eligibleNodes(s: SessionRow, a: AccountRow, spec: SessionSpec, requireLive: boolean): NodeRow[] {
    const rejected = new Set<string>(JSON.parse(s.rejected_by));
    const task = s.task_id ? this.task(s.task_id) : null;
    const requires: TaskRequires = task ? JSON.parse(task.requires) : {};
    const local = a.provider === 'local';
    // I5: the local account runs execution drivers only, and never a reasoning task.
    if (local && (!isExecutionDriver(spec.agent) || task?.kind === 'reasoning')) return [];
    return this.store.all<NodeRow>('SELECT * FROM nodes WHERE tenant_id = ?', s.tenant_id).filter((n) => {
      if (rejected.has(n.id)) return false;
      if (s.pin_node_id && n.id !== s.pin_node_id) return false;
      const caps = parseCaps(n.capabilities);
      if (!caps.modes.includes(s.mode) || !caps.agents.includes(spec.agent)) return false;
      if (task && !satisfies(caps, requires)) return false;
      if (requires.nodeIds && !requires.nodeIds.includes(n.id)) return false;
      if (spec.git && !nodeAllowsRepo(caps, spec.git.repo, spec.git.publish)) return false;
      if (s.mode === 'node_subscription' && !local) {
        const b = this.store.get<{ local_ref: string }>('SELECT local_ref FROM account_bindings WHERE account_id = ? AND node_id = ?', a.id, n.id);
        const login = b && caps.localAccounts.find((l) => l.localRef === b.local_ref && l.provider === a.provider);
        if (!login) return false;
        // A node that checked its CLI login must have a verified subscription login (never an API key).
        if (login.login && !login.login.eligible) return false;
      }
      if (!requireLive) return true;
      return n.online === 1 && this.nodeHasCapacity(n);
    });
  }

  /** Tell the owner (once per reason) why a queued session can't be placed — e.g. no verified login. */
  private explainWait(s: SessionRow, a: AccountRow): void {
    if (s.mode !== 'node_subscription') return;
    const nodes = this.store.all<NodeRow>('SELECT * FROM nodes WHERE tenant_id = ? AND online = 1', s.tenant_id);
    const unverified = nodes.filter((n) => {
      const b = this.store.get<{ local_ref: string }>('SELECT local_ref FROM account_bindings WHERE account_id = ? AND node_id = ?', a.id, n.id);
      const l = b && parseCaps(n.capabilities).localAccounts.find((x) => x.localRef === b.local_ref);
      return !!(l && l.login && !l.login.eligible);
    });
    if (!unverified.length) return;
    this.waitingEvent(s, `no online node with a verified subscription login for ${a.label} (${unverified.map((n) => n.name).join(', ')}: not logged in or not a subscription login)`);
  }

  /** A `waiting` event, once per distinct reason. */
  private waitingEvent(s: SessionRow, reason: string): void {
    const last = this.store.get<{ data: string }>(`SELECT data FROM events WHERE session_id = ? AND type = 'waiting' ORDER BY id DESC LIMIT 1`, s.id);
    if (!last || JSON.parse(last.data).reason !== reason) this.hubEvent(s, 'waiting', { reason });
  }

  private nodeLoad(nodeId: string): number {
    return this.store.get<{ c: number }>(`SELECT COUNT(*) AS c FROM sessions WHERE node_id = ? AND state IN ${ACTIVE}`, nodeId)!.c;
  }

  private nodeHasCapacity(n: NodeRow): boolean {
    return this.nodeLoad(n.id) < parseCaps(n.capabilities).maxConcurrency;
  }

  private accountHasCapacity(a: AccountRow): boolean {
    const policy = JSON.parse(a.policy) as QuotaPolicy;
    const c = this.store.get<{ c: number }>(`SELECT COUNT(*) AS c FROM sessions WHERE account_id = ? AND state IN ('assigned','running','resuming','disconnected')`, a.id)!.c;
    return c < policy.maxConcurrentSessions;
  }

  private issueGatewayToken(s: SessionRow): string {
    if (!this.opts.extHubApi) throw new Error('hub_api extension disabled: no gateway token may be minted');
    this.revokeGatewayTokens(s.id);
    const token = newToken('fgw');
    this.store.run('INSERT INTO tokens (hash, kind, tenant_id, subject_id, scope, expires_at) VALUES (?,?,?,?,?,?)',
      sha256(token), 'gateway', s.tenant_id, s.id, s.account_id, Date.now() + 12 * 3_600_000);
    return token;
  }

  private revokeGatewayTokens(sessionId: string): void {
    this.store.run(`UPDATE tokens SET revoked = 1 WHERE kind = 'gateway' AND subject_id = ?`, sessionId);
  }

  private enqueue(nodeId: string, payload: NodeCommandPayload): void {
    const sessionId = 'sessionId' in payload ? payload.sessionId : payload.assignment.sessionId;
    this.store.run('INSERT INTO commands (node_id, session_id, payload, created_at) VALUES (?,?,?,?)', nodeId, sessionId, JSON.stringify(payload), Date.now());
    queueMicrotask(() => this.bus.emit(`node:${nodeId}`));
  }

  private waitFor(event: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.bus.off(event, done);
        this.bus.off('shutdown', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.bus.on(event, done);
      this.bus.on('shutdown', done);
    });
  }

  // ───────────────────────────── hub_api gateway (mode B) ─────────────────────────────

  private async gateway(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    const m = url.pathname.match(/^\/gateway\/([a-z0-9_-]+)(\/.*)$/);
    if (!m) throw new HttpError(404, 'not_found');
    const [, provider, rest] = m as unknown as [string, string, string];
    const tok = this.authToken(req, 'gateway');
    const s = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ? AND tenant_id = ?', tok.subject_id, tok.tenant_id);
    if (!s || s.mode !== 'hub_api' || s.desired !== 'running' || !['assigned', 'running', 'resuming', 'disconnected'].includes(s.state)) {
      throw new HttpError(403, 'session_not_active');
    }
    const a = this.account(s.account_id);
    if (a.provider !== provider || tok.scope !== a.id || !a.secret_enc) throw new HttpError(403, 'account_scope_violation');
    const upstream = this.opts.upstreams[provider];
    if (!upstream) throw new HttpError(502, 'no_upstream_for_provider');

    const policy = JSON.parse(a.policy) as QuotaPolicy;
    const now = Date.now();
    const isMessages = rest.startsWith('/v1/messages') && !rest.includes('count_tokens');
    if (policy.budgetUsd !== undefined && a.spent_usd >= policy.budgetUsd) {
      this.onQuotaSignal(a.id, { kind: 'exhausted', resetAt: null, source: 'hub_budget' }, 'gateway');
      return quota429(res, null, 'budget_exceeded');
    }
    if (!isAvailable(quotaOf(a), now)) return quota429(res, a.quota_reset_at, 'quota_exhausted');
    if (isMessages) {
      for (const w of policy.windows) {
        if (!w.maxRequests) continue;
        const rows = this.store.all<{ ts: number }>('SELECT ts FROM usage WHERE account_id = ? AND ts > ? ORDER BY ts', a.id, now - w.durationMs);
        if (rows.length >= w.maxRequests) {
          const resetAt = rows[0]!.ts + w.durationMs;
          this.onQuotaSignal(a.id, { kind: 'exhausted', resetAt, source: 'hub_window', raw: `window ${w.name}` }, 'gateway');
          return quota429(res, resetAt, `window_${w.name}`);
        }
      }
    }

    const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readRaw(req);
    const headers: Record<string, string> = {};
    for (const h of ['content-type', 'accept', 'anthropic-version', 'anthropic-beta']) {
      const v = req.headers[h];
      if (typeof v === 'string') headers[h] = v;
    }
    headers['x-api-key'] = decryptSecret(this.opts.masterKey, a.secret_enc, a.id);

    let up: Response;
    try {
      up = await fetch(upstream + rest + url.search, { method: req.method, headers, body });
    } catch {
      throw new HttpError(502, 'upstream_unreachable');
    }
    const outHeaders: Record<string, string> = {};
    up.headers.forEach((v, k) => {
      if (k === 'content-type' || k === 'retry-after' || k === 'request-id' || k.startsWith('anthropic-ratelimit')) outHeaders[k] = v;
    });
    if (up.status === 429) {
      const text = await up.text();
      this.onQuotaSignal(a.id, parseRateLimit(429, up.headers, text, now)!, 'gateway');
      res.writeHead(429, outHeaders);
      res.end(text);
      return;
    }
    res.writeHead(up.status, outHeaders);
    let captured = '';
    const decoder = new TextDecoder();
    if (up.body) {
      for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) {
        res.write(chunk);
        if (captured.length < 4_000_000) captured += decoder.decode(chunk, { stream: true });
      }
    }
    res.end();
    if (up.ok && isMessages) {
      const u = extractUsage(up.headers.get('content-type') ?? '', captured);
      const price = policy.priceUsdPerMTok;
      const cost = price ? (u.input * price.input + u.output * price.output) / 1e6 : null;
      this.store.run('INSERT INTO usage (account_id, session_id, input_tokens, output_tokens, cost_usd, ts) VALUES (?,?,?,?,?,?)',
        a.id, s.id, u.input, u.output, cost, Date.now());
      if (cost) this.store.run('UPDATE accounts SET spent_usd = spent_usd + ? WHERE id = ?', cost, a.id);
    }
  }

  // ───────────────────────────── service API (exposed via MCP tools) ─────────────────────────────

  listNodes(ctx: HubCtx) {
    return this.store.all<NodeRow>('SELECT * FROM nodes WHERE tenant_id = ? ORDER BY name', ctx.tenantId).map((n) => ({
      id: n.id, name: n.name, online: n.online === 1, lastSeenAt: n.last_seen_at,
      capabilities: parseCaps(n.capabilities), activeSessions: this.nodeLoad(n.id),
    }));
  }

  /**
   * O1 capability registry: what each node can run — drivers, probed tools, resources, declared
   * permissions — and which AI accounts are usable there right now (computed, never stored).
   * No local refs, profile paths, emails or credentials leave the Hub.
   */
  capabilities(ctx: HubCtx, args: { nodeId?: string }) {
    const nodes = args.nodeId
      ? this.store.all<NodeRow>('SELECT * FROM nodes WHERE id = ? AND tenant_id = ?', String(args.nodeId), ctx.tenantId)
      : this.store.all<NodeRow>('SELECT * FROM nodes WHERE tenant_id = ? ORDER BY name', ctx.tenantId);
    if (args.nodeId && !nodes.length) throw new ToolError('not_found', 'node not found');
    const grant = ctx.job?.grant;
    const accounts = this.store.all<AccountRow>(`SELECT * FROM accounts WHERE tenant_id = ? AND provider != 'local' ORDER BY created_at`, ctx.tenantId)
      .filter((a) => this.modes.includes(a.mode) && (!grant?.allowedAccountIds || grant.allowedAccountIds.includes(a.id)));
    const now = Date.now();
    // O8a: a job token sees only the repos it may use (job grant ∩ its own grant); none without a grant.
    const repoFilter = ctx.job ? this.tokenRepos(ctx) : null;
    // A job token sees only the nodes its grant allows.
    return nodes.filter((n) => !grant?.allowedNodeIds || grant.allowedNodeIds.includes(n.id)).map((n) => {
      const caps = parseCaps(n.capabilities);
      return {
        nodeId: n.id, name: n.name, online: n.online === 1, lastSeenAt: n.last_seen_at,
        load: this.nodeLoad(n.id), maxConcurrency: caps.maxConcurrency,
        drivers: caps.agents.map((d) => ({ name: d, kind: isExecutionDriver(d) ? 'execution' : 'ai' })),
        tools: caps.tools ?? [],
        resources: caps.resources ?? null,
        permissions: caps.permissions ?? null,
        git: caps.git ? { version: caps.git.version, repos: repoFilter ? caps.git.repos.filter((x) => repoFilter.includes(x.repo)) : caps.git.repos } : null,
        ai: accounts.flatMap((a) => {
          const v = this.aiAvailability(n, a, now);
          return v ? [{ accountId: a.id, provider: a.provider, label: a.label, drivers: v.drivers, available: v.reason === null, reason: v.reason,
            quota: Object.fromEntries(liveWindows(a, now).map((w) => [w.name, w.utilization])) }] : [];
        }),
      };
    });
  }

  /**
   * Can `a` run AI work on node `n`? null = the account is not set up there at all; otherwise the
   * AI drivers it would use and why it is unavailable right now (reason null = available).
   */
  private aiAvailability(n: NodeRow, a: AccountRow, now = Date.now()): { drivers: string[]; reason: string | null } | null {
    if (a.provider === 'local' || a.mode !== 'node_subscription') return null;
    const caps = parseCaps(n.capabilities);
    const b = this.store.get<{ local_ref: string }>('SELECT local_ref FROM account_bindings WHERE account_id = ? AND node_id = ?', a.id, n.id);
    const login = b && caps.localAccounts.find((l) => l.localRef === b.local_ref && l.provider === a.provider);
    if (!login) return null;
    const drivers = caps.agents.filter((d) => !isExecutionDriver(d));
    let reason: string | null = null;
    if (n.online !== 1) reason = 'node offline';
    else if (!drivers.length) reason = 'no AI driver on this node';
    else if (login.login && !login.login.eligible) reason = login.login.loggedIn ? 'not a subscription login' : 'not logged in';
    else reason = this.accountBlocked(a, now);
    return { drivers, reason };
  }

  createEnrollmentCode(ctx: HubCtx) {
    requireOwner(ctx);
    const code = randomBytes(12).toString('base64url');
    const expiresAt = Date.now() + 15 * 60_000;
    this.store.run('INSERT INTO enrollment_codes (hash, tenant_id, created_by, expires_at) VALUES (?,?,?,?)', sha256(code), ctx.tenantId, ctx.userId, expiresAt);
    this.audit(ctx.tenantId, `user:${ctx.userId}`, 'enrollment_code.create', null, {});
    return { code, expiresAt };
  }

  registerAccount(ctx: HubCtx, args: { provider?: string; mode?: string; label?: string; secret?: string; policy?: Partial<QuotaPolicy> }) {
    requireOwner(ctx);
    const mode = args.mode as ExecutionMode;
    if (!EXECUTION_MODES.includes(mode)) throw new ToolError('invalid_mode');
    if (!this.modes.includes(mode)) throw new ToolError('extension_disabled', 'hub_api (Hub-owned API credentials) is a disabled extension; set FLEET_EXT_HUB_API=1 to enable it.');
    if (!args.provider || !/^[a-z0-9_-]+$/.test(args.provider)) throw new ToolError('invalid_provider');
    if (args.provider === 'local') throw new ToolError('reserved_provider', 'Every tenant has a built-in local (no AI) account; it cannot be registered.');
    if (!args.label) throw new ToolError('invalid_label');
    const policy = normalizePolicy(mode, args.policy);
    const id = randomUUID();
    let secretEnc: string | null = null;
    if (mode === 'node_subscription') {
      if (args.secret !== undefined) {
        throw new ToolError('secret_not_allowed', 'Subscription credentials stay on the node; the Hub never stores them.');
      }
    } else {
      if (!args.secret) throw new ToolError('secret_required', 'hub_api accounts need an API credential.');
      secretEnc = encryptSecret(this.opts.masterKey, args.secret, id);
    }
    this.store.run(
      'INSERT INTO accounts (id, tenant_id, provider, mode, scope, owner_user_id, label, secret_enc, policy, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, ctx.tenantId, args.provider, mode, mode === 'node_subscription' ? 'personal' : 'tenant',
      mode === 'node_subscription' ? ctx.userId : null, args.label, secretEnc, JSON.stringify(policy), Date.now());
    this.audit(ctx.tenantId, `user:${ctx.userId}`, 'account.register', id, { provider: args.provider, mode });
    return this.accountView(this.account(id));
  }

  bindAccount(ctx: HubCtx, args: { accountId?: string; nodeId?: string; localRef?: string }) {
    requireOwner(ctx);
    const a = this.accountFor(ctx, String(args.accountId));
    if (a.mode !== 'node_subscription') throw new ToolError('invalid_mode', 'Only node_subscription accounts are bound to nodes.');
    const node = this.store.get<NodeRow>('SELECT * FROM nodes WHERE id = ? AND tenant_id = ?', String(args.nodeId), ctx.tenantId);
    if (!node) throw new ToolError('not_found', 'node not found');
    if (!args.localRef) throw new ToolError('invalid_local_ref');
    this.store.run('INSERT OR REPLACE INTO account_bindings (account_id, node_id, local_ref) VALUES (?,?,?)', a.id, node.id, args.localRef);
    this.audit(ctx.tenantId, `user:${ctx.userId}`, 'account.bind', a.id, { nodeId: node.id, localRef: args.localRef });
    this.schedule();
    return { accountId: a.id, nodeId: node.id, localRef: args.localRef };
  }

  listAccounts(ctx: HubCtx) {
    return this.store.all<AccountRow>('SELECT * FROM accounts WHERE tenant_id = ? ORDER BY created_at', ctx.tenantId).map((a) => this.accountView(a));
  }

  resetQuota(ctx: HubCtx, args: { accountId?: string }) {
    requireOwner(ctx);
    const a = this.accountFor(ctx, String(args.accountId));
    this.onQuotaSignal(a.id, { kind: 'available', source: 'manual' }, `user:${ctx.userId}`);
    this.schedule();
    return this.accountView(this.account(a.id));
  }

  createSession(ctx: HubCtx, args: { accountId?: string; spec?: Partial<SessionSpec>; nodeId?: string }) {
    const a = this.accountFor(ctx, String(args.accountId));
    if (!this.modes.includes(a.mode)) throw new ToolError('extension_disabled', `${a.mode} is a disabled extension`);
    if (a.scope === 'personal' && a.owner_user_id !== ctx.userId) {
      throw new ToolError('account_scope_violation', 'Personal subscription accounts can only be used by their owner.');
    }
    const spec = validateSpec(args.spec);
    if (a.provider === 'local') {
      // I5: the local account runs real processes on the owner's nodes: owner only, no AI driver.
      requireOwner(ctx);
      if (!isExecutionDriver(spec.agent)) throw new ToolError('invalid_spec', `the local account runs execution drivers only, not ${spec.agent}`);
    }
    let pin: string | null = null;
    if (args.nodeId !== undefined && args.nodeId !== null && args.nodeId !== '') {
      const n = this.store.get<NodeRow>('SELECT * FROM nodes WHERE id = ? AND tenant_id = ?', String(args.nodeId), ctx.tenantId);
      if (!n) throw new ToolError('not_found', 'node not found');
      pin = n.id;
    }
    const id = randomUUID();
    const now = Date.now();
    this.store.run(
      `INSERT INTO sessions (id, tenant_id, created_by, account_id, mode, state, desired, spec, created_at, updated_at, pin_node_id) VALUES (?,?,?,?,?,'queued','running',?,?,?,?)`,
      id, ctx.tenantId, ctx.userId, a.id, a.mode, JSON.stringify(spec), now, now, pin);
    this.audit(ctx.tenantId, `user:${ctx.userId}`, 'session.create', id, { accountId: a.id, agent: spec.agent });
    const s = this.session(id);
    this.hubEvent(s, 'created', { accountId: a.id });
    this.schedule();
    return this.sessionView(this.session(id));
  }

  getSession(ctx: HubCtx, args: { sessionId?: string }) {
    return this.sessionView(this.sessionFor(ctx, String(args.sessionId)));
  }

  listSessions(ctx: HubCtx, args: { state?: string }) {
    const rows = args.state
      ? this.store.all<SessionRow>('SELECT * FROM sessions WHERE tenant_id = ? AND state = ? ORDER BY created_at', ctx.tenantId, args.state)
      : this.store.all<SessionRow>('SELECT * FROM sessions WHERE tenant_id = ? ORDER BY created_at', ctx.tenantId);
    return rows.map((s) => this.sessionView(s));
  }

  /** Live IN_PROGRESS stream for PWA/orchestrators: cursor-based, optional long-poll. */
  async sessionEvents(ctx: HubCtx, args: { sessionId?: string; after?: number; limit?: number; waitMs?: number }) {
    const s = this.sessionFor(ctx, String(args.sessionId));
    const after = Number(args.after ?? 0) || 0;
    const limit = Math.min(Math.max(Number(args.limit ?? 200) || 200, 1), 1000);
    const query = () => this.store.all<{ id: number; seq: number | null; source: string; type: string; data: string; ts: number }>(
      'SELECT id, seq, source, type, data, ts FROM events WHERE session_id = ? AND tenant_id = ? AND id > ? ORDER BY id LIMIT ?',
      s.id, ctx.tenantId, after, limit);
    let rows = query();
    const waitMs = Math.min(Number(args.waitMs ?? 0) || 0, 25_000);
    if (rows.length === 0 && waitMs > 0) {
      await this.waitFor(`session:${s.id}`, waitMs);
      rows = query();
    }
    return {
      session: this.sessionView(this.session(s.id)),
      events: rows.map((r) => ({ ...r, data: JSON.parse(r.data) })),
      cursor: rows.length ? rows[rows.length - 1]!.id : after,
    };
  }

  pauseSession(ctx: HubCtx, args: { sessionId?: string }) {
    const s = this.sessionFor(ctx, String(args.sessionId));
    if (isTerminal(s.state)) throw new ToolError('invalid_state', `session is ${s.state}`);
    this.updateSession(s.id, { desired: 'paused' });
    if (s.state === 'queued') this.updateSession(s.id, { state: 'paused', pause_reason: 'user' });
    else if (s.node_id && ['assigned', 'running', 'resuming'].includes(s.state)) this.enqueue(s.node_id, { type: 'pause', sessionId: s.id, reason: 'user' });
    else if (s.state === 'paused') this.updateSession(s.id, { pause_reason: 'user' });
    this.audit(ctx.tenantId, `user:${ctx.userId}`, 'session.pause', s.id, {});
    return this.sessionView(this.session(s.id));
  }

  resumeSession(ctx: HubCtx, args: { sessionId?: string }) {
    const s = this.sessionFor(ctx, String(args.sessionId));
    if (isTerminal(s.state)) throw new ToolError('invalid_state', `session is ${s.state}`);
    this.updateSession(s.id, { desired: 'running' });
    if (s.state === 'paused' && !s.node_id) this.updateSession(s.id, { state: 'queued', pause_reason: null });
    this.audit(ctx.tenantId, `user:${ctx.userId}`, 'session.resume', s.id, {});
    this.schedule();
    return this.sessionView(this.session(s.id));
  }

  /** Send an instruction to an interactive session. Delivered now if it is waiting, otherwise queued. */
  sendInstruction(ctx: HubCtx, args: { sessionId?: string; text?: string }) {
    const s = this.sessionFor(ctx, String(args.sessionId));
    if (isTerminal(s.state)) throw new ToolError('invalid_state', `session is ${s.state}`);
    const spec = JSON.parse(s.spec) as SessionSpec;
    if (!spec.interactive) throw new ToolError('not_interactive', 'Instructions need an interactive session.');
    const text = typeof args.text === 'string' ? args.text : '';
    if (!text.trim() || text.length > 16_000) throw new ToolError('invalid_text', 'text must be 1–16000 characters');
    const id = randomUUID();
    this.store.run(`INSERT INTO instructions (id, tenant_id, session_id, text, state, created_by, created_at) VALUES (?,?,?,?,'queued',?,?)`, id, ctx.tenantId, s.id, text, ctx.userId, Date.now());
    this.audit(ctx.tenantId, actorOf(ctx), 'session.send', s.id, { instructionId: id, length: text.length });
    this.hubEvent(s, 'instruction_queued', { instructionId: id });
    if (s.state === 'awaiting_input') this.deliverNextInstruction(this.session(s.id));
    return { instruction: this.instructionView(this.store.get<InstructionRow>('SELECT * FROM instructions WHERE id = ?', id)!), session: this.sessionView(this.session(s.id)) };
  }

  private deliverNextInstruction(s: SessionRow): void {
    if (s.state !== 'awaiting_input' || !s.node_id) return;
    const next = this.store.get<InstructionRow>(`SELECT * FROM instructions WHERE session_id = ? AND state = 'queued' ORDER BY created_at LIMIT 1`, s.id);
    if (!next || !this.modes.includes(s.mode)) return;
    const gatewayToken = s.mode === 'hub_api' ? this.issueGatewayToken(s) : undefined;
    this.store.run(`UPDATE instructions SET state = 'sent', sent_at = ? WHERE id = ?`, Date.now(), next.id);
    this.updateSession(s.id, { state: 'resuming' });
    this.enqueue(s.node_id, { type: 'message', sessionId: s.id, messageId: next.id, text: next.text, gatewayToken });
    this.hubEvent(s, 'instruction_sent', { instructionId: next.id, nodeId: s.node_id });
  }

  closeSession(ctx: HubCtx, args: { sessionId?: string }) {
    const s = this.sessionFor(ctx, String(args.sessionId));
    if (isTerminal(s.state)) return this.sessionView(s);
    if (s.state !== 'awaiting_input' && s.state !== 'paused') throw new ToolError('invalid_state', `close an interactive session while it waits (it is ${s.state})`);
    this.store.run(`UPDATE instructions SET state = 'cancelled' WHERE session_id = ? AND state = 'queued'`, s.id);
    this.updateSession(s.id, { state: 'completed', desired: 'cancelled' });
    this.revokeGatewayTokens(s.id);
    if (s.node_id) this.enqueue(s.node_id, { type: 'close', sessionId: s.id });
    this.hubEvent(s, 'closed', { by: ctx.userId });
    this.audit(ctx.tenantId, `user:${ctx.userId}`, 'session.close', s.id, {});
    return this.sessionView(this.session(s.id));
  }

  /** Artifact list (metadata), or one artifact with its content when artifactId is given. */
  sessionArtifacts(ctx: HubCtx, args: { sessionId?: string; artifactId?: number }) {
    const s = this.sessionFor(ctx, String(args.sessionId));
    if (args.artifactId !== undefined) {
      const a = this.store.get<any>('SELECT * FROM artifacts WHERE id = ? AND session_id = ? AND tenant_id = ?', Number(args.artifactId), s.id, ctx.tenantId);
      if (!a) throw new ToolError('not_found', 'artifact not found');
      return { id: a.id, path: a.path, size: a.size, sha256: a.sha256, createdAt: a.created_at, contentBase64: a.content };
    }
    return this.store.all<any>('SELECT id, path, size, sha256, content IS NOT NULL AS inline, created_at FROM artifacts WHERE session_id = ? AND tenant_id = ? ORDER BY id', s.id, ctx.tenantId)
      .map((a) => ({ id: a.id, path: a.path, size: a.size, sha256: a.sha256, inline: a.inline === 1, createdAt: a.created_at }));
  }

  nodeHistory(ctx: HubCtx, args: { nodeId?: string; limit?: number }) {
    const n = this.store.get<NodeRow>('SELECT * FROM nodes WHERE id = ? AND tenant_id = ?', String(args.nodeId), ctx.tenantId);
    if (!n) throw new ToolError('not_found', 'node not found');
    const limit = Math.min(Math.max(Number(args.limit ?? 100) || 100, 1), 1000);
    return this.store.all<{ id: number; type: string; data: string; ts: number }>('SELECT id, type, data, ts FROM node_events WHERE node_id = ? AND tenant_id = ? ORDER BY id DESC LIMIT ?', n.id, ctx.tenantId, limit)
      .map((e) => ({ ...e, data: JSON.parse(e.data) }));
  }

  private instructionView(i: InstructionRow) {
    return { id: i.id, text: i.text, state: i.state, createdAt: i.created_at, sentAt: i.sent_at, deliveredAt: i.delivered_at, acknowledgedAt: i.acked_at, reason: i.reason };
  }

  cancelSession(ctx: HubCtx, args: { sessionId?: string }) {
    const s = this.sessionFor(ctx, String(args.sessionId));
    if (isTerminal(s.state)) return this.sessionView(s);
    this.updateSession(s.id, { desired: 'cancelled' });
    this.store.run(`UPDATE instructions SET state = 'cancelled' WHERE session_id = ? AND state = 'queued'`, s.id);
    if (!s.node_id || s.state === 'queued') this.markTerminal(s, 'cancelled', 'cancelled_before_start');
    else this.enqueue(s.node_id, { type: 'cancel', sessionId: s.id });
    this.audit(ctx.tenantId, `user:${ctx.userId}`, 'session.cancel', s.id, {});
    return this.sessionView(this.session(s.id));
  }

  // ───────────────────────────── jobs & tasks (O2) ─────────────────────────────
  // Tools act on logical tasks; the Hub turns each attempt into a session. Owner only until
  // job-scoped orchestrator tokens arrive (O3).

  createJob(ctx: HubCtx, args: { title?: string; allowedRepos?: unknown }) {
    requireOwner(ctx);
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    if (!title || title.length > 200) throw new ToolError('invalid_spec', 'title must be 1–200 characters');
    // O8a: the owner's explicit repo grant for this job (absent = no Git tasks in this job).
    const allowedRepos = validateRepoList(args.allowedRepos);
    const id = randomUUID();
    const now = Date.now();
    this.store.run(`INSERT INTO jobs (id, tenant_id, title, status, created_by, created_at, updated_at, grant) VALUES (?,?,?,'open',?,?,?,?)`,
      id, ctx.tenantId, title, ctx.userId, now, now, allowedRepos ? JSON.stringify({ allowedRepos }) : null);
    this.audit(ctx.tenantId, `user:${ctx.userId}`, 'job.create', id, allowedRepos ? { allowedRepos } : {});
    return this.jobView(this.jobFor(ctx, id));
  }

  getJob(ctx: HubCtx, args: { jobId?: string }) {
    return this.jobView(this.jobFor(ctx, String(args.jobId)));
  }

  listJobs(ctx: HubCtx, args: { status?: string }) {
    const rows = args.status
      ? this.store.all<JobRow>('SELECT * FROM jobs WHERE tenant_id = ? AND status = ? ORDER BY created_at', ctx.tenantId, String(args.status))
      : this.store.all<JobRow>('SELECT * FROM jobs WHERE tenant_id = ? ORDER BY created_at', ctx.tenantId);
    return rows.map((j) => this.jobView(j));
  }

  cancelJob(ctx: HubCtx, args: { jobId?: string }) {
    requireOwner(ctx);
    const j = this.jobFor(ctx, String(args.jobId));
    this.store.tx(() => {
      for (const t of this.store.all<TaskRow>('SELECT * FROM tasks WHERE job_id = ? ORDER BY created_at', j.id)) this.cancelTaskRow(t, 'job cancelled');
      this.store.run(`UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE id = ? AND status = 'open'`, Date.now(), j.id);
      this.revokeJobTokens(j.id);
      this.closeApprovals(j.id, 'cancelled');
    });
    this.audit(ctx.tenantId, `user:${ctx.userId}`, 'job.cancel', j.id, {});
    this.schedule();
    return this.jobView(this.jobFor(ctx, j.id));
  }

  /**
   * O4: start an orchestrated job. The Hub creates the job and its orchestrator task — a reasoning
   * session of an existing AI CLI on an AI-capable node — which then plans and dispatches the work
   * through the Fleet MCP with a job-scoped token. The grant bounds what the orchestrator may do.
   */
  orchestrate(ctx: HubCtx, args: {
    goal?: string; title?: string; agent?: string; model?: string; accountId?: string; nodeId?: string;
    maxTasks?: number; allowedNodeIds?: string[]; allowedAccountIds?: string[]; maxHandovers?: number; allowedRepos?: string[];
  }) {
    requireOwner(ctx);
    const maxHandovers = args.maxHandovers === undefined ? 2 : Number(args.maxHandovers);
    if (!Number.isInteger(maxHandovers) || maxHandovers < 0 || maxHandovers > TASK_LIMITS.maxAttempts - 1) throw new ToolError('invalid_spec', `maxHandovers must be 0–${TASK_LIMITS.maxAttempts - 1}`);
    const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
    if (!goal || goal.length > 16_000) throw new ToolError('invalid_spec', 'goal must be 1–16000 characters');
    const agent = args.agent ?? 'claude-code';
    if (isExecutionDriver(agent)) throw new ToolError('invalid_spec', 'the orchestrator needs an AI driver');
    const grant = this.validateGrant(ctx.tenantId, args);
    const job = this.createJob(ctx, { title: args.title ?? goal.split('\n')[0]!.slice(0, 120) });
    this.store.run('UPDATE jobs SET grant = ?, goal = ? WHERE id = ?', JSON.stringify(grant), goal, job.id);
    const task = this.createTask(ctx, {
      jobId: job.id, key: ORCHESTRATOR_KEY, title: 'Orchestrator', kind: 'reasoning', nodeId: args.nodeId, accountId: args.accountId,
      maxAttempts: 1 + maxHandovers,
      spec: { agent, prompt: orchestratorBrief(goal, job.id, JOB_TOKEN_TOOLS, grant.allowedRepos ?? []), ...(args.model ? { model: args.model } : {}) },
    }, { role: 'orchestrator' });
    this.store.run('UPDATE jobs SET orchestrator_task_id = ? WHERE id = ?', task.id, job.id);
    this.audit(ctx.tenantId, actorOf(ctx), 'job.orchestrate', job.id, { agent, grant });
    return { job: this.jobView(this.job(job.id)), orchestrator: this.taskView(this.task(task.id)!) };
  }

  /** Owner: no new tasks; running ones finish. Revokes the job's orchestrator tokens. */
  closeJob(ctx: HubCtx, args: { jobId?: string }) {
    requireOwner(ctx);
    const j = this.jobFor(ctx, String(args.jobId));
    this.store.run(`UPDATE jobs SET status = 'closed', updated_at = ? WHERE id = ? AND status = 'open'`, Date.now(), j.id);
    this.revokeJobTokens(j.id);
    this.closeApprovals(j.id, 'cancelled');
    this.audit(ctx.tenantId, actorOf(ctx), 'job.close', j.id, {});
    return this.jobView(this.jobFor(ctx, j.id));
  }

  /** Content of one artifact produced by any attempt of a task (base64). */
  taskArtifact(ctx: HubCtx, args: { taskId?: string; artifactId?: number }) {
    const t = this.taskFor(ctx, String(args.taskId));
    const a = this.store.get<any>(`SELECT a.* FROM artifacts a JOIN sessions s ON s.id = a.session_id WHERE a.id = ? AND a.tenant_id = ? AND s.task_id = ?`, Number(args.artifactId), ctx.tenantId, t.id);
    if (!a) throw new ToolError('not_found', 'artifact not found');
    return { id: a.id, path: a.path, size: a.size, sha256: a.sha256, contentBase64: a.content };
  }

  createTask(ctx: HubCtx, args: {
    jobId?: string; key?: string; title?: string; kind?: string; spec?: Record<string, unknown>; requires?: unknown;
    dependsOn?: unknown; inputs?: unknown; nodeId?: string; accountId?: string; maxAttempts?: number; git?: unknown;
  }, internal: { role?: 'orchestrator' } = {}) {
    requireTaskWriter(ctx);
    const job = this.jobFor(ctx, String(args.jobId));
    if (job.status !== 'open') throw new ToolError('invalid_state', `job is ${job.status}`);
    const grant = ctx.job?.grant;
    const kind = args.kind as TaskKind;
    if (kind !== 'execution' && kind !== 'reasoning') throw new ToolError('invalid_spec', 'kind must be execution or reasoning');
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    if (!title || title.length > 200) throw new ToolError('invalid_spec', 'title must be 1–200 characters');
    if (args.key !== undefined && (typeof args.key !== 'string' || !TASK_KEY.test(args.key))) throw new ToolError('invalid_spec', 'key must match [A-Za-z0-9][A-Za-z0-9_-]{0,63}');
    if (args.key && this.store.get('SELECT id FROM tasks WHERE job_id = ? AND key = ?', job.id, args.key)) throw new ToolError('invalid_spec', `key ${args.key} already used in this job`);
    const count = this.store.get<{ c: number }>('SELECT COUNT(*) AS c FROM tasks WHERE job_id = ?', job.id)!.c;
    if (count >= TASK_LIMITS.tasksPerJob) throw new ToolError('limit_exceeded', `at most ${TASK_LIMITS.tasksPerJob} tasks per job`);
    const planned = this.store.get<{ c: number }>(`SELECT COUNT(*) AS c FROM tasks WHERE job_id = ? AND json_extract(spec, '$.role') IS NULL`, job.id)!.c;
    if (grant && planned >= grant.maxTasks) throw new ToolError('limit_exceeded', `this job token may create at most ${grant.maxTasks} tasks`);
    const id = randomUUID();
    const rawSpec = args.spec && typeof args.spec === 'object' ? args.spec : {};
    const agent = typeof rawSpec.agent === 'string' && rawSpec.agent ? rawSpec.agent : kind === 'execution' ? 'script-runner' : 'claude-code';
    // I5: execution tasks use execution drivers only; reasoning tasks never do.
    if (kind === 'execution' && !isExecutionDriver(agent)) throw new ToolError('invalid_spec', `execution tasks run execution drivers only, not ${agent}`);
    if (kind === 'reasoning' && isExecutionDriver(agent)) throw new ToolError('invalid_spec', `reasoning tasks need an AI driver, not ${agent}`);
    const spec = validateSpec({ ...rawSpec, agent, workspace: typeof rawSpec.workspace === 'string' ? rawSpec.workspace : `jobs/${job.id}/${args.key ?? id}` } as Partial<SessionSpec>);
    if (internal.role) spec.role = internal.role; // Hub-set only: never from tool arguments
    const requires = validateRequires(args.requires);
    // Grant restrictions travel with the task, so placement enforces them (Hub-set fields only).
    if (grant?.allowedNodeIds) requires.nodeIds = [...grant.allowedNodeIds];
    if (grant?.allowedAccountIds) requires.accountIds = [...grant.allowedAccountIds];
    const deps = this.resolveDependsOn(job, args.dependsOn);
    const inputs = validateInputs(args.inputs, deps, (ref) => this.taskInJob(job.id, ref));
    // O8a: Git tasks need the repo in node allowlist ∩ installation ∩ job grant (fail closed).
    const git = args.git === undefined || args.git === null ? null : validateGitSpec(args.git);
    if (git) {
      if (internal.role) throw new ToolError('invalid_spec', 'the orchestrator task cannot have a Git workspace');
      if (inputs.length) throw new ToolError('invalid_spec', 'Git tasks take code from GitHub, never from Hub artifact inputs (D9)');
      // O8a-F1: the nodes that could take this task: the pin ∩ the grant's nodes ∩ requires.nodeIds.
      let candidates: string[] | null = null;
      const narrow = (ids: readonly string[] | undefined | null) => { if (ids) candidates = candidates ? candidates.filter((x) => ids.includes(x)) : [...ids]; };
      narrow(args.nodeId ? [String(args.nodeId)] : null);
      narrow(grant?.allowedNodeIds);
      narrow((requires as { nodeIds?: string[] }).nodeIds);
      const gap = this.gitScopeGap(ctx, job, git, candidates);
      if (gap) throw new ToolError('repo_not_allowed', `repo ${git.repo} is not in the ${gap}`);
      // O8e-1: a Git task builds on at most one Git dependency of the same repo, whose verified head
      // becomes its base; that dependency must publish, or the base could never be verified.
      const sameRepo = deps.map((d) => this.gitWorkspace(d.id)).filter((w): w is GitWorkspaceRow => !!w && w.repo === git.repo);
      if (sameRepo.length > 1) throw new ToolError('invalid_spec', 'a Git task can build on at most one Git dependency of the same repo');
      if (sameRepo[0] && sameRepo[0].publish !== 'branch') throw new ToolError('invalid_spec', 'a Git dependency must publish its branch (publish: branch) to be a base');
    }
    let pin: string | null = null;
    if (args.nodeId !== undefined && args.nodeId !== null && args.nodeId !== '') {
      const n = this.store.get<NodeRow>('SELECT * FROM nodes WHERE id = ? AND tenant_id = ?', String(args.nodeId), ctx.tenantId);
      if (!n) throw new ToolError('not_found', 'node not found');
      if (grant?.allowedNodeIds && !grant.allowedNodeIds.includes(n.id)) throw new ToolError('forbidden', 'node not allowed for this job token');
      pin = n.id;
    }
    let accountId: string | null = null;
    if (args.accountId !== undefined && args.accountId !== null && args.accountId !== '') {
      const a = this.accountFor(ctx, String(args.accountId));
      if (kind === 'execution') {
        if (a.provider !== 'local') throw new ToolError('invalid_spec', 'execution tasks always run on the built-in local account');
      } else {
        if (a.provider === 'local') throw new ToolError('invalid_spec', 'reasoning tasks can never run on the local (no AI) account');
        if (grant?.allowedAccountIds && !grant.allowedAccountIds.includes(a.id)) throw new ToolError('forbidden', 'account not allowed for this job token');
        if (!this.modes.includes(a.mode)) throw new ToolError('extension_disabled', `${a.mode} is a disabled extension`);
        if (a.scope === 'personal' && a.owner_user_id !== ctx.userId) throw new ToolError('account_scope_violation', 'Personal subscription accounts can only be used by their owner.');
        accountId = a.id;
      }
    }
    const maxAttempts = args.maxAttempts === undefined ? 1 : Number(args.maxAttempts);
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > TASK_LIMITS.maxAttempts) throw new ToolError('invalid_spec', `maxAttempts must be 1–${TASK_LIMITS.maxAttempts}`);
    const now = Date.now();
    this.store.tx(() => {
      this.store.run(`INSERT INTO tasks (id, tenant_id, job_id, key, title, kind, spec, requires, depends_on, inputs, node_id, account_id, status, max_attempts, created_by, created_at, updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'blocked',?,?,?,?)`,
        id, ctx.tenantId, job.id, args.key ?? null, title, kind, JSON.stringify(spec), JSON.stringify(requires), JSON.stringify(deps.map((d) => d.id)), JSON.stringify(inputs),
        pin, accountId, maxAttempts, ctx.userId, now, now);
      this.audit(ctx.tenantId, actorOf(ctx), 'task.create', id, { jobId: job.id, kind, agent, dependsOn: deps.length, ...(git ? { repo: git.repo } : {}) });
      if (git) {
        // The branch is built here, from the job and task ids — never by the caller or the node.
        this.store.run(`INSERT INTO git_workspaces (id, tenant_id, job_id, task_id, repo, branch, base_ref, publish, state, created_at, updated_at)
          VALUES (?,?,?,?,?,?,?,?,'pending',?,?)`, randomUUID(), ctx.tenantId, job.id, id, git.repo, taskBranch(job.id, id), git.baseRef, git.publish, now, now);
      }
      this.evaluateDependencies(this.task(id)!);
    });
    this.schedule();
    return this.taskView(this.task(id)!);
  }

  getTask(ctx: HubCtx, args: { taskId?: string }) {
    return this.taskView(this.taskFor(ctx, String(args.taskId)));
  }

  listTasks(ctx: HubCtx, args: { jobId?: string; status?: string }) {
    const job = this.jobFor(ctx, String(args.jobId));
    const rows = args.status
      ? this.store.all<TaskRow>('SELECT * FROM tasks WHERE job_id = ? AND tenant_id = ? AND status = ? ORDER BY created_at', job.id, ctx.tenantId, String(args.status))
      : this.store.all<TaskRow>('SELECT * FROM tasks WHERE job_id = ? AND tenant_id = ? ORDER BY created_at', job.id, ctx.tenantId);
    return rows.map((t) => this.taskView(t));
  }

  /** Long-poll until any/all of the tasks are terminal (or the timeout passes). */
  async waitTasks(ctx: HubCtx, args: { taskIds?: unknown; mode?: string; timeoutMs?: number }) {
    const ids = Array.isArray(args.taskIds) ? [...new Set(args.taskIds.map(String))] : [];
    if (!ids.length || ids.length > 100) throw new ToolError('invalid_spec', 'taskIds must list 1–100 tasks');
    for (const id of ids) this.taskFor(ctx, id);
    const mode = args.mode === 'any' ? 'any' : 'all';
    const deadline = Date.now() + Math.min(Math.max(Number(args.timeoutMs ?? 0) || 0, 0), 30_000);
    for (;;) {
      const rows = ids.map((id) => this.task(id)!);
      const done = rows.filter((t) => isTaskTerminal(t.status));
      const satisfied = mode === 'any' ? done.length > 0 : done.length === rows.length;
      const left = deadline - Date.now();
      if (satisfied || left <= 0) {
        return { satisfied, done: done.map((t) => this.taskView(t)), pending: rows.filter((t) => !isTaskTerminal(t.status)).map((t) => ({ id: t.id, key: t.key, status: t.status, waitReason: t.wait_reason })) };
      }
      await this.waitFor('task', left);
    }
  }

  taskResult(ctx: HubCtx, args: { taskId?: string }) {
    const t = this.taskFor(ctx, String(args.taskId));
    const artifacts = t.status === 'completed' && t.current_session_id
      ? this.store.all<any>('SELECT id, path, size, sha256, content IS NOT NULL AS inline FROM artifacts WHERE session_id = ? AND tenant_id = ? ORDER BY id', t.current_session_id, ctx.tenantId)
        .map((a) => ({ id: a.id, path: a.path, size: a.size, sha256: a.sha256, inline: a.inline === 1 }))
      : [];
    return { id: t.id, key: t.key, status: t.status, summary: t.summary, error: t.error, attempts: t.attempts, sessionId: t.current_session_id, artifacts, git: this.gitView(t.id) };
  }

  sendTask(ctx: HubCtx, args: { taskId?: string; text?: string }) {
    const t = this.taskFor(ctx, String(args.taskId));
    if (isTaskTerminal(t.status) || !t.current_session_id) throw new ToolError('invalid_state', `task is ${t.status}`);
    return this.sendInstruction(ctx, { sessionId: t.current_session_id, text: args.text });
  }

  cancelTask(ctx: HubCtx, args: { taskId?: string }) {
    requireTaskWriter(ctx);
    const t = this.taskFor(ctx, String(args.taskId));
    this.store.tx(() => this.cancelTaskRow(t, ctx.job ? 'cancelled by the orchestrator' : 'cancelled by owner'));
    this.audit(ctx.tenantId, actorOf(ctx), 'task.cancel', t.id, {});
    this.schedule();
    return this.taskView(this.task(t.id)!);
  }

  /**
   * Explicit new attempt for a failed task. I2: a lost attempt may still run on a partitioned
   * node, so it must be confirmed released first (or the owner forces it, audited).
   */
  retryTask(ctx: HubCtx, args: { taskId?: string; force?: boolean }) {
    requireTaskWriter(ctx);
    // Overriding I2 is a human decision: a job token can never force a retry.
    if (args.force === true && ctx.job) throw new ToolError('forbidden', 'only the owner can force a retry');
    const t = this.taskFor(ctx, String(args.taskId));
    if (t.status !== 'failed') throw new ToolError('invalid_state', `only failed tasks can be retried (task is ${t.status})`);
    if (this.job(t.job_id).status !== 'open') throw new ToolError('invalid_state', 'job is not open');
    if ((JSON.parse(t.depends_on) as string[]).some((d) => this.task(d)?.status !== 'completed')) throw new ToolError('invalid_state', 'a dependency is no longer completed');
    const last = t.current_session_id ? this.session(t.current_session_id) : null;
    if (last && last.state === 'lost' && !this.isReleased(last.id)) {
      if (args.force !== true) throw new ToolError('previous_attempt_unconfirmed', 'the previous attempt was lost and may still run on its node; retry after it reconnects, or pass force: true');
      this.audit(ctx.tenantId, actorOf(ctx), 'task.retry_forced', t.id, { lostSessionId: last.id });
    }
    this.store.tx(() => {
      this.updateTask(t.id, { status: 'queued', error: null, summary: null, finished_at: null, wait_reason: null });
      this.startAttempt(this.task(t.id)!);
    });
    this.audit(ctx.tenantId, actorOf(ctx), 'task.retry', t.id, {});
    this.schedule();
    return this.taskView(this.task(t.id)!);
  }

  /**
   * Start the next attempt of a queued task: a new session. Execution tasks run on the tenant's
   * built-in local account; reasoning tasks wait (no session) until a node can run them with an
   * available AI account — while execution tasks keep running (no-AI rule).
   */
  private startAttempt(t: TaskRow): void {
    const spec = JSON.parse(t.spec) as SessionSpec;
    const pin = t.node_id;
    // O8a gate: a Git task gets a session only with a valid Hub-resolved base SHA and its repo
    // still in every scope. Nothing resolves base_sha before O8d, so Git tasks wait.
    const ws = this.gitWorkspace(t.id);
    if (ws) {
      if (!isSha(ws.base_sha)) this.baseFromDependency(t, ws);
      const gap = !isSha(this.gitWorkspace(t.id)!.base_sha) ? (this.gitBaseDependency(t.id) ? this.dependencyBaseWait(t.id) : this.gitIntegrationActive ? GIT_BASE_RESOLVING : GIT_BASE_WAIT)
        : !ATTEMPT_RESETTABLE.includes(ws.state) ? `git: workspace is ${ws.state}; a new attempt needs an owner decision (O8d/O8f)`
        : this.gitScopeGapForTask(t, ws)
          ?? (ws.publish === 'branch' && this.gitPublishGate ? this.gitPublishGate(t.tenant_id, ws.repo) : null);
      if (gap) {
        if (t.current_session_id !== null || t.wait_reason !== gap) this.updateTask(t.id, { status: 'queued', current_session_id: null, wait_reason: gap });
        return;
      }
      const fresh = this.gitWorkspace(t.id)!;
      spec.git = { repo: fresh.repo, branch: fresh.branch, baseSha: fresh.base_sha!, publish: fresh.publish };
    }
    let a: AccountRow | null;
    if (t.kind === 'execution') a = this.account(this.localAccountId(t.tenant_id));
    else a = this.pickAiAccount(t, spec);
    if (!a) {
      if (t.current_session_id !== null || t.wait_reason !== NO_AI_NODE) this.updateTask(t.id, { status: 'queued', current_session_id: null, wait_reason: NO_AI_NODE });
      return;
    }
    const inputs = this.resolveInputs(t);
    if ('error' in inputs) {
      this.updateTask(t.id, { status: 'failed', error: inputs.error, finished_at: Date.now(), wait_reason: null });
      this.audit(t.tenant_id, 'hub', 'task.inputs_rejected', t.id, { error: inputs.error });
      this.onTaskFinished(t.id);
      return;
    }
    if (inputs.list.length) spec.inputs = inputs.list;
    const id = randomUUID();
    const now = Date.now();
    if (ws && !this.bindGitWorkspace(ws, id)) {
      this.updateTask(t.id, { status: 'queued', current_session_id: null, wait_reason: 'git: workspace changed concurrently; retrying' });
      return;
    }
    this.store.run(
      `INSERT INTO sessions (id, tenant_id, created_by, account_id, mode, state, desired, spec, created_at, updated_at, pin_node_id, task_id) VALUES (?,?,?,?,?,'queued','running',?,?,?,?,?)`,
      id, t.tenant_id, t.created_by, a.id, a.mode, JSON.stringify(spec), now, now, pin, t.id);
    this.updateTask(t.id, { status: 'queued', current_session_id: id, attempts: t.attempts + 1, wait_reason: null });
    this.hubEvent(this.session(id), 'created', { accountId: a.id, taskId: t.id, attempt: t.attempts + 1 });
  }

  /** I5: only AI accounts (never local) with a node that can run this task right now. */
  private pickAiAccount(t: TaskRow, spec: SessionSpec): AccountRow | null {
    const requires = JSON.parse(t.requires) as TaskRequires;
    const accounts = t.account_id
      ? [this.account(t.account_id)]
      : this.store.all<AccountRow>(`SELECT * FROM accounts WHERE tenant_id = ? AND provider != 'local' ORDER BY created_at`, t.tenant_id)
        .filter((a) => a.scope !== 'personal' || a.owner_user_id === t.created_by);
    const nodes = this.store.all<NodeRow>('SELECT * FROM nodes WHERE tenant_id = ? AND online = 1', t.tenant_id)
      .filter((n) => (!t.node_id || n.id === t.node_id) && (!requires.nodeIds || requires.nodeIds.includes(n.id))
        && parseCaps(n.capabilities).agents.includes(spec.agent) && satisfies(parseCaps(n.capabilities), requires)
        && (!spec.git || nodeAllowsRepo(parseCaps(n.capabilities), spec.git.repo, spec.git.publish)));
    for (const a of accounts) {
      if (a.provider === 'local' || !this.modes.includes(a.mode)) continue;
      if (requires.accountIds && !requires.accountIds.includes(a.id)) continue;
      if (nodes.some((n) => this.aiAvailability(n, a)?.reason === null)) return a;
    }
    return null;
  }

  /** I1: derive the task's status from its current attempt (terminal task statuses are final). */
  private syncTask(taskId: string): void {
    const t = this.task(taskId);
    if (!t || isTaskTerminal(t.status) || !t.current_session_id) return;
    const s = this.session(t.current_session_id);
    const orchestrator = (JSON.parse(t.spec) as SessionSpec).role === 'orchestrator';
    // O6: a lost orchestrator is handed over to another AI-capable node. Safe despite I2 because
    // an orchestrator acts only through the Fleet MCP and its token is revoked once it is lost.
    if (orchestrator && s.state === 'lost' && t.attempts < t.max_attempts && this.job(t.job_id).status === 'open') {
      this.handOver(t, s);
      return;
    }
    // Automatic retry only after a reported failure, never after `lost` (it may still be running).
    // An orchestrator that failed by itself is not retried blindly (the owner decides).
    if (!orchestrator && s.state === 'failed' && t.attempts < t.max_attempts && this.job(t.job_id).status === 'open') {
      this.hubEvent(s, 'task_retry_scheduled', { taskId: t.id, attempt: t.attempts + 1 });
      this.startAttempt(t);
      return;
    }
    const status = statusFromSession(s.state);
    const fields: Record<string, string | number | null> = { status, wait_reason: s.state === 'queued' ? t.wait_reason : null };
    if (isTaskTerminal(status)) {
      fields.summary = s.summary;
      fields.error = s.state === 'lost' ? `attempt lost (${s.error ?? 'node disconnected'})` : s.error;
      fields.finished_at = Date.now();
    }
    if (status === t.status && fields.wait_reason === t.wait_reason && !isTaskTerminal(status)) return;
    this.updateTask(t.id, fields);
    if (isTaskTerminal(status)) this.onTaskFinished(t.id);
  }

  /** User/job cancellation is authoritative: the task is cancelled now; its attempt follows. */
  private cancelTaskRow(stale: TaskRow, reason: string): void {
    const t = this.task(stale.id)!; // re-read: a cascade may already have finished it
    if (isTaskTerminal(t.status)) return;
    this.updateTask(t.id, { status: 'cancelled', error: reason, finished_at: Date.now(), wait_reason: null });
    const s = t.current_session_id ? this.session(t.current_session_id) : null;
    if (s && !isTerminal(s.state)) this.cancelAttempt(s);
    this.onTaskFinished(t.id);
  }

  private cancelAttempt(s: SessionRow): void {
    this.permits.revokeSession(s.id);
    this.updateSession(s.id, { desired: 'cancelled' });
    this.store.run(`UPDATE instructions SET state = 'cancelled' WHERE session_id = ? AND state = 'queued'`, s.id);
    if (!s.node_id || s.state === 'queued') this.markTerminal(s, 'cancelled', 'cancelled_before_start');
    else this.enqueue(s.node_id, { type: 'cancel', sessionId: s.id });
  }

  /**
   * O2b: a task runs once every dependency completed; if one failed or was cancelled, it is
   * cancelled (and so are its own dependents). Otherwise it stays blocked.
   */
  private evaluateDependencies(t: TaskRow): void {
    if (isTaskTerminal(t.status) || t.status !== 'blocked') return;
    const deps = (JSON.parse(t.depends_on) as string[]).map((id) => this.task(id)!);
    const broken = deps.find((d) => d.status === 'failed' || d.status === 'cancelled');
    if (broken) return this.cancelTaskRow(t, `dependency ${broken.key ?? broken.id} failed`);
    const pending = deps.filter((d) => d.status !== 'completed');
    if (pending.length) {
      const reason = `waiting for ${pending.map((d) => d.key ?? d.id).join(', ')}`;
      if (t.wait_reason !== reason) this.updateTask(t.id, { wait_reason: reason });
      return;
    }
    this.updateTask(t.id, { status: 'queued', wait_reason: null });
    this.startAttempt(this.task(t.id)!);
  }

  /**
   * O8d-4: GitHub says a queued Git task's base ref does not exist. The task fails with that code
   * (its dependents follow, I3); its workspace stays `pending`, so a retry resolves the base again.
   * Only a queued task with no session and no resolved base is touched. Returns whether it failed.
   */
  failGitTaskBase(taskId: string, code: string): boolean {
    return this.store.tx(() => {
      const t = this.task(taskId);
      const ws = this.gitWorkspace(taskId);
      if (!t || !ws || t.status !== 'queued' || t.current_session_id !== null || ws.base_sha !== null) return false;
      this.updateTask(t.id, { status: 'failed', error: code, finished_at: Date.now(), wait_reason: null });
      this.audit(t.tenant_id, 'hub:github', 'git.base_unresolvable', t.id, { code, repo: ws.repo });
      this.onTaskFinished(t.id);
      return true;
    });
  }

  /**
   * O8d-6 (A-10): re-check the Git scope (job grant ∩ installation ∩ node allowlists) of running Git
   * attempts. An attempt whose repo left the scope is cancelled, and its task fails with the reason
   * (its later claims are refused). Queued tasks already wait with the reason at placement.
   * Returns the ids of the tasks it stopped.
   */
  enforceGitScope(tenantId: string): string[] {
    const stopped: string[] = [];
    this.store.tx(() => {
      // G2RO-F3 review: an attempt already assigned to a node (start not yet delivered) counts as dispatched.
      const rows = this.store.all<TaskRow>(`SELECT t.* FROM tasks t JOIN git_workspaces w ON w.task_id = t.id JOIN sessions s ON s.id = t.current_session_id
        WHERE t.tenant_id = ? AND (t.status = 'running' OR (t.status = 'queued' AND s.state = 'assigned'))`, tenantId);
      for (const t of rows) {
        const ws = this.gitWorkspace(t.id)!;
        const gap = this.gitScopeGapForTask(t, ws);
        if (!gap) continue;
        const reason = `git_scope_revoked: ${gap.replace(/^git: /, '')}`;
        this.updateTask(t.id, { status: 'failed', error: reason, finished_at: Date.now(), wait_reason: null });
        const s = this.session(t.current_session_id!);
        if (s && !isTerminal(s.state)) this.cancelAttempt(s);
        this.audit(tenantId, 'hub', 'git.scope_revoked', t.id, { repo: ws.repo, reason: gap });
        this.onTaskFinished(t.id);
        stopped.push(t.id);
      }
    });
    if (stopped.length) queueMicrotask(() => this.bus.emit('task'));
    return stopped;
  }

  /**
   * O8d-7 (D23): an optional gate for publishing Git tasks (`publish: branch`). When set, such a task
   * is dispatched only while the gate returns null; otherwise it waits with the gate's reason.
   * Wired to the ruleset monitor when the GitHub integration is on (O8d-10).
   */
  private gitPublishGate: ((tenantId: string, repo: string) => string | null) | null = null;
  /** O8C-4: the live D23 check behind every publish permit (GitHub, no cache). Null → publishing fails closed. */
  private gitPublishVerifier: ((tenantId: string, repo: string) => Promise<string | null>) | null = null;
  /** Clock for publish permits (tests move it to expire permits). */
  permitClock: () => number = () => Date.now();
  private readonly permits = new PermitStore(() => this.permitClock());

  setGitPublishVerifier(v: ((tenantId: string, repo: string) => Promise<string | null>) | null): void {
    this.gitPublishVerifier = v;
  }

  /**
   * O8C-4 (A-21): may this attempt push this head now? Checked against the live state, with D23 checked
   * on GitHub right now; every check is repeated after the (async) D23 call. Fails closed. A retryable
   * denial (D23, scope, verification error) becomes the task's wait_reason; the node asks again later.
   */
  async requestPublishPermit(node: NodeRow, sessionId: string, body: unknown): Promise<{ permitId: string; expiresInMs: number } | { alreadyClaimed: true } | { denied: string; retry: boolean }> {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const want = { repo: normalizeRepo(b.repo), branch: isValidFleetBranch(b.branch) ? String(b.branch) : null, headSha: isSha(b.headSha) ? String(b.headSha) : null };
    const check = () => this.publishAttemptCheck(node, sessionId, want);
    const first = check();
    if ('denied' in first || 'alreadyClaimed' in first) return this.permitDenied(node, sessionId, first);
    let d23: string | null;
    try {
      d23 = this.gitPublishVerifier ? await this.gitPublishVerifier(first.t.tenant_id, first.ws.repo)
        : 'git: publishing paused, the GitHub integration is not active, so the main ruleset cannot be verified (D23)';
    } catch {
      d23 = 'git: publishing paused, main ruleset unverified (verification error) (D23)';
    }
    const again = check(); // the attempt, workspace or scope may have changed while GitHub answered
    if ('denied' in again || 'alreadyClaimed' in again) return this.permitDenied(node, sessionId, again);
    if (d23) return this.permitDenied(node, sessionId, { denied: d23, retry: true });
    const permit = this.permits.issue({ nodeId: node.id, sessionId, repo: again.ws.repo, branch: again.ws.branch, headSha: again.ws.head_sha! });
    this.clearGitHold(again.t.id);
    this.audit(again.t.tenant_id, `node:${node.id}`, 'git.publish_permit_issued', again.t.id, { sessionId, branch: again.ws.branch, sha: again.ws.head_sha, expiresAt: permit.expiresAt });
    return { permitId: permit.id, expiresInMs: PERMIT_TTL_MS };
  }

  /** The synchronous part of a permit request: attempt, workspace, head and scope (no GitHub call). */
  private publishAttemptCheck(node: NodeRow, sessionId: string, want: { repo: string | null; branch: string | null; headSha: string | null }):
    { s: SessionRow; t: TaskRow; ws: GitWorkspaceRow } | { denied: string; retry: boolean } | { alreadyClaimed: true } {
    const no = (denied: string, retry = false) => ({ denied, retry });
    const s = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ? AND tenant_id = ?', sessionId, node.tenant_id);
    if (!s || s.node_id !== node.id) return no('not_your_session');
    if (isTerminal(s.state) || s.desired === 'cancelled') return no('attempt_cancelled');
    const t = s.task_id ? this.task(s.task_id) : undefined;
    const ws = t ? this.gitWorkspace(t.id) : undefined;
    if (!t || !ws || t.current_session_id !== s.id || ws.session_id !== s.id || isTaskTerminal(t.status)) return no('not_the_current_attempt');
    if (ws.publish !== 'branch') return no('not_publishing');
    if (!want.repo || !want.branch || !want.headSha) return no('bad_request');
    if (want.repo !== ws.repo || want.branch !== ws.branch) return no('publish_permit_mismatch');
    // The head was already claimed (a lost answer to an accepted claim): nothing more to push.
    if (['publish_claimed', 'remote_published', 'publish_unverified', 'reviewed', 'merged'].includes(ws.state) && ws.head_sha === want.headSha) return { alreadyClaimed: true };
    if (ws.state !== 'local_committed') return no(`workspace_is_${ws.state}`);
    if (ws.head_sha !== want.headSha) return no('head_mismatch');
    const gap = this.gitScopeGapForTask(t, ws);
    if (gap) return no(gap, true);
    return { s, t, ws };
  }

  private permitDenied(node: NodeRow, sessionId: string, r: { denied: string; retry: boolean } | { alreadyClaimed: true }): { denied: string; retry: boolean } | { alreadyClaimed: true } {
    if ('alreadyClaimed' in r) return r;
    const s = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ? AND tenant_id = ?', sessionId, node.tenant_id);
    const t = s?.task_id ? this.task(s.task_id) : undefined;
    if (s && t && r.retry) {
      if (t.wait_reason !== r.denied) this.updateTask(t.id, { wait_reason: r.denied });
      this.waitingEvent(s, r.denied);
    }
    this.audit(node.tenant_id, `node:${node.id}`, 'git.publish_permit_denied', t?.id ?? sessionId, { reason: r.denied.slice(0, 200), retry: r.retry });
    return r;
  }

  /**
   * O8C-4: the node reports its push with the permit. The permit is consumed first (atomically; any
   * mismatch burns it), then the usual claim guard applies. Only then is `publish_claimed` recorded,
   * and the push verifier checks the branch on GitHub as before.
   */
  claimWithPermit(node: NodeRow, sessionId: string, permitId: string, body: unknown): { accepted: true } | { refused: string } {
    const s = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ? AND tenant_id = ?', sessionId, node.tenant_id);
    if (!s || s.node_id !== node.id) return { refused: 'not_your_session' };
    const c = sanitizeGitClaim({ ...(body && typeof body === 'object' ? body : {}), kind: 'push' });
    if ('error' in c) return { refused: c.error };
    if (!c.headSha) return { refused: 'push_without_head' };
    const used = this.permits.consume(permitId, { nodeId: node.id, sessionId, repo: c.repo, branch: c.branch, headSha: c.headSha });
    const refused = used.ok ? this.applyGitClaimFor(node, s, c) : used.reason;
    if (refused) {
      this.audit(node.tenant_id, `node:${node.id}`, 'git.claim_refused', s.id, { kind: 'push', reason: refused });
      const t = s.task_id ? this.task(s.task_id) : undefined;
      const why = `git: publish claim refused (${refused}); the node asks for a new permit`;
      // Only on the task's live, current attempt (never on a finished task or one that moved on).
      if (t && !isTaskTerminal(t.status) && t.current_session_id === s.id && (refused === 'publish_permit_expired' || refused === 'publish_permit_unknown') && t.wait_reason !== why) {
        this.updateTask(t.id, { wait_reason: why });
      }
      return { refused };
    }
    this.hubEvent(s, 'git', { ...c, permit: 'consumed' });
    if (s.task_id) this.clearGitHold(s.task_id);
    return { accepted: true };
  }
  setGitPublishGate(gate: ((tenantId: string, repo: string) => string | null) | null): void {
    this.gitPublishGate = gate;
  }

  /** O8e-1: the Git dependency (same repo) whose verified head is this task's base, if any. */
  gitBaseDependency(taskId: string): GitWorkspaceRow | null {
    const t = this.task(taskId);
    const ws = this.gitWorkspace(taskId);
    if (!t || !ws) return null;
    for (const d of JSON.parse(t.depends_on) as string[]) {
      const dw = this.gitWorkspace(d);
      if (dw && dw.repo === ws.repo) return dw;
    }
    return null;
  }

  private static readonly VERIFIED: readonly string[] = ['remote_published', 'reviewed', 'merged'];

  /** O8e-1: take the base from the dependency's verified head (compare-and-set on an unset base). */
  private baseFromDependency(t: TaskRow, ws: GitWorkspaceRow): void {
    const dep = this.gitBaseDependency(t.id);
    if (!dep || !Hub.VERIFIED.includes(dep.state) || !isSha(dep.remote_head_sha)) return;
    const r = this.store.run(`UPDATE git_workspaces SET base_sha = ?, updated_at = ? WHERE id = ? AND base_sha IS NULL AND state = 'pending'`, dep.remote_head_sha, Date.now(), ws.id);
    if (Number(r.changes) === 1) this.audit(t.tenant_id, 'hub', 'git.base_from_dependency', t.id, { dependency: dep.task_id, baseSha: dep.remote_head_sha });
  }

  private dependencyBaseWait(taskId: string): string {
    const dep = this.gitBaseDependency(taskId)!;
    const d = this.task(dep.task_id);
    return `git: waiting for dependency ${d?.key ?? dep.task_id} to be verified on GitHub (now ${dep.state})`;
  }

  /**
   * O8f-1: one SHA-bound review approval per verified head. For each `remote_published` workspace
   * without a review for its current head, the Hub asks the owner in the Inbox. Approving marks
   * exactly that SHA `reviewed`; the owner merges in GitHub (D18). Returns the new approval ids.
   */
  openReviews(tenantId: string): string[] {
    const created: string[] = [];
    const rows = this.store.all<GitWorkspaceRow>(`SELECT w.* FROM git_workspaces w LEFT JOIN approvals a ON a.id = w.review_approval_id
      WHERE w.tenant_id = ? AND w.state = 'remote_published' AND w.remote_head_sha IS NOT NULL AND w.review_approval_id IS NULL`, tenantId);
    for (const w of rows) {
      const t = this.task(w.task_id);
      if (!t) continue;
      const sha = w.remote_head_sha!;
      const id = randomUUID();
      const now = Date.now();
      const options = [
        { id: `approve-${sha}`, label: `Approve ${sha.slice(0, 12)}`, description: `Marks exactly ${sha} as reviewed. You merge it in GitHub.` },
        { id: 'changes', label: 'Request changes' },
      ];
      const question = `Review "${t.title}" in ${w.repo}: branch ${w.branch}, ${w.diff_base_sha ? `${w.diff_base_sha.slice(0, 12)}…` : ''}${sha.slice(0, 12)}.`;
      this.store.tx(() => {
        const r = this.store.run(`UPDATE git_workspaces SET review_approval_id = ? WHERE id = ? AND review_approval_id IS NULL AND state = 'remote_published' AND remote_head_sha = ?`, id, w.id, sha);
        if (Number(r.changes) !== 1) return;
        this.store.run(`INSERT INTO approvals (id, tenant_id, job_id, task_id, requested_by, question, options, multi, allow_text, status, created_at, expires_at)
          VALUES (?,?,?,?,?,?,?,0,1,'pending',?,?)`, id, tenantId, w.job_id, w.task_id, REVIEW_ACTOR, question, JSON.stringify(options), now, now + 30 * 86_400_000);
        this.audit(tenantId, 'hub', 'git.review_requested', w.task_id, { approvalId: id, sha });
        created.push(id);
      });
    }
    return created;
  }

  /**
   * O8f-1: GitHub shows the task branch at a new SHA (someone pushed to it). A review of the old SHA
   * is stale: it is cancelled, and the workspace returns to `remote_published` at the new head when
   * that head still contains the base, else to `publish_unverified`. Compare-and-set on the old head.
   */
  gitBranchMoved(wsId: string, oldSha: string, newSha: string, containsBase: boolean): boolean {
    return this.store.tx(() => {
      const w = this.store.get<GitWorkspaceRow>('SELECT * FROM git_workspaces WHERE id = ?', wsId);
      if (!w || !['remote_published', 'reviewed'].includes(w.state) || w.remote_head_sha !== oldSha || !isSha(newSha)) return false;
      const state = containsBase ? 'remote_published' : 'publish_unverified';
      this.store.run(`UPDATE git_workspaces SET state = ?, remote_head_sha = ?, reviewed_sha = NULL, review_approval_id = NULL, last_error = ?, updated_at = ? WHERE id = ? AND remote_head_sha = ?`,
        state, containsBase ? newSha : w.remote_head_sha, containsBase ? null : 'branch_moved', Date.now(), w.id, oldSha);
      if (w.review_approval_id) {
        this.store.run(`UPDATE approvals SET status = 'cancelled', answered_at = ? WHERE id = ? AND status = 'pending'`, Date.now(), w.review_approval_id);
        this.bus.emit(`approval:${w.review_approval_id}`);
      }
      this.audit(w.tenant_id, 'hub:github', 'git.branch_moved', w.task_id, { from: oldSha, to: newSha, state });
      queueMicrotask(() => this.bus.emit('task'));
      return true;
    });
  }

  private gitIntegrationActive = false;
  /** O8d-10: the GitHub integration is running (changes the base wait reason only). */
  setGitIntegrationActive(on: boolean): void {
    this.gitIntegrationActive = on;
  }

  /** O8g-2: GitHub reader for diff and CI (set when the GitHub integration is on, O8d-10). */
  private gitDetailsReader: { read(tenantId: string, repo: string, base: string, head: string): Promise<unknown> } | null = null;
  setGitDetailsReader(r: { read(tenantId: string, repo: string, base: string, head: string): Promise<unknown> } | null): void {
    this.gitDetailsReader = r;
  }

  /** O8g-2: owner only. Diff statistics and check runs of a task's verified head, from GitHub. */
  async gitDetails(ctx: HubCtx, args: { taskId?: string }) {
    requireOwner(ctx);
    const t = this.taskFor(ctx, String(args.taskId));
    const w = this.gitWorkspace(t.id);
    if (!w) throw new ToolError('not_found', 'not a Git task');
    if (!isSha(w.diff_base_sha) || !isSha(w.remote_head_sha)) throw new ToolError('invalid_state', 'the task branch is not verified on GitHub yet');
    if (!this.gitDetailsReader) throw new ToolError('github_not_configured', 'the GitHub integration is not configured on this Hub');
    let details: unknown;
    try {
      details = await this.gitDetailsReader.read(t.tenant_id, w.repo, w.diff_base_sha!, w.remote_head_sha!);
    } catch (err) {
      throw new ToolError('github_unavailable', `GitHub could not be read (${(err as { code?: string })?.code ?? 'error'})`);
    }
    if (!details) throw new ToolError('github_not_configured', 'the GitHub integration is not configured on this Hub');
    return { taskId: t.id, repo: w.repo, base: w.diff_base_sha, head: w.remote_head_sha, ...(details as object) };
  }

  /** I3: re-evaluate direct dependents when a task finishes (cascades through cancelTaskRow). */
  private onTaskFinished(taskId: string): void {
    const t = this.task(taskId)!;
    const dependents = this.store.all<TaskRow>(`SELECT * FROM tasks WHERE job_id = ? AND status NOT IN ('completed','failed','cancelled') ORDER BY created_at`, t.job_id)
      .filter((d) => (JSON.parse(d.depends_on) as string[]).includes(taskId));
    for (const d of dependents) {
      const fresh = this.task(d.id)!;
      if (t.status === 'completed') this.evaluateDependencies(fresh);
      else this.cancelTaskRow(fresh, `dependency ${t.key ?? t.id} failed`);
    }
  }

  private taskInJob(jobId: string, ref: string): TaskRow | undefined {
    return this.store.get<TaskRow>('SELECT * FROM tasks WHERE job_id = ? AND (id = ? OR key = ?)', jobId, ref, ref);
  }

  private resolveDependsOn(job: JobRow, raw: unknown): TaskRow[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > TASK_LIMITS.dependsOn) throw new ToolError('invalid_spec', `dependsOn must list at most ${TASK_LIMITS.dependsOn} tasks`);
    const out = new Map<string, TaskRow>();
    for (const ref of raw) {
      // Only tasks that already exist in the SAME job: the graph is acyclic by construction.
      const d = typeof ref === 'string' ? this.taskInJob(job.id, ref) : undefined;
      if (!d || d.tenant_id !== job.tenant_id) throw new ToolError('not_found', `dependency ${String(ref).slice(0, 80)} not found in this job`);
      out.set(d.id, d);
    }
    return [...out.values()];
  }

  /**
   * I4 (resolve time): inputs come only from completed dependencies in the same tenant and job,
   * from their completed attempt, stored in the Hub, within limits. The result is a fixed list.
   */
  private resolveInputs(t: TaskRow): { list: ResolvedInput[] } | { error: string } {
    const inputs = JSON.parse(t.inputs) as TaskInput[];
    const deps = JSON.parse(t.depends_on) as string[];
    const list: ResolvedInput[] = [];
    const seen = new Set<string>();
    let total = 0;
    for (const inp of inputs) {
      const d = this.task(inp.fromTask);
      if (!d || d.tenant_id !== t.tenant_id || d.job_id !== t.job_id || !deps.includes(d.id)) return { error: 'input_not_authorized: not a dependency in this job' };
      if (d.status !== 'completed' || !d.current_session_id) return { error: `input_not_ready: ${d.key ?? d.id} has not completed` };
      const src = this.session(d.current_session_id);
      if (src.state !== 'completed' || src.tenant_id !== t.tenant_id || src.task_id !== d.id) return { error: `input_not_authorized: ${d.key ?? d.id} has no completed attempt` };
      // Latest version of each path produced by that attempt.
      const rows = this.store.all<{ id: number; path: string; size: number; sha256: string; inline: number }>(
        `SELECT id, path, size, sha256, content IS NOT NULL AS inline FROM artifacts WHERE session_id = ? AND tenant_id = ? AND id IN (SELECT MAX(id) FROM artifacts WHERE session_id = ? GROUP BY path) ORDER BY path`,
        src.id, t.tenant_id, src.id);
      const wanted = rows.filter((r) => !inp.paths || inp.paths.some((p) => (p.endsWith('/') ? r.path.startsWith(p) : r.path === p)));
      for (const p of inp.paths ?? []) {
        if (!p.endsWith('/') && !rows.some((r) => r.path === p)) return { error: `input_missing: ${d.key ?? d.id} produced no ${p}` };
      }
      const dir = inp.as ?? `inputs/${d.key ?? d.id}`;
      for (const r of wanted) {
        if (!r.inline) return { error: `input_not_transferable: ${r.path} was not stored in the Hub (too large)` };
        if (r.size > INPUT_LIMITS.fileBytes) return { error: `input_too_large: ${r.path} exceeds ${INPUT_LIMITS.fileBytes} bytes` };
        const dest = `${dir}/${r.path}`;
        if (!safeRelPath(dest)) return { error: `input_path_invalid: ${String(dest).slice(0, 120)}` };
        if (seen.has(dest)) return { error: `input_path_conflict: ${dest.slice(0, 120)}` };
        seen.add(dest);
        total += r.size;
        list.push({ artifactId: r.id, path: dest, size: r.size, sha256: r.sha256 });
      }
    }
    if (list.length > INPUT_LIMITS.files) return { error: `input_limit: more than ${INPUT_LIMITS.files} files` };
    if (total > INPUT_LIMITS.taskBytes) return { error: `input_limit: more than ${INPUT_LIMITS.taskBytes} bytes in total` };
    return { list };
  }

  /**
   * I4 (serve time): an artifact id is never a credential. Every request is re-authorized from
   * the node token: the session is this node's live attempt, the artifact is in that attempt's
   * resolved inputs, and it comes from a completed dependency in the same tenant and job. Every
   * refusal is the same 404 (and audited); stored content is re-hashed before it is served.
   */
  private serveInputArtifact(node: NodeRow, artifactId: number, sessionId: string, res: http.ServerResponse): void {
    const deny = (why: string) => {
      this.audit(node.tenant_id, `node:${node.id}`, 'artifact.fetch_denied', String(artifactId), { sessionId: sessionId.slice(0, 64), why });
      throw new HttpError(404, 'not_found');
    };
    const s = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ? AND tenant_id = ?', sessionId, node.tenant_id);
    if (!s || s.node_id !== node.id) return deny('session not assigned to this node');
    if (!['assigned', 'running', 'resuming'].includes(s.state) || s.desired === 'cancelled') return deny(`session ${s.state}`);
    const input = ((JSON.parse(s.spec) as SessionSpec).inputs ?? []).find((i) => i.artifactId === artifactId);
    if (!input) return deny('artifact not among the session inputs');
    const t = s.task_id ? this.task(s.task_id) : undefined;
    const a = this.store.get<{ id: number; tenant_id: string; session_id: string; size: number; sha256: string; content: string | null }>('SELECT * FROM artifacts WHERE id = ?', artifactId);
    if (!t || !a || a.tenant_id !== s.tenant_id || a.tenant_id !== t.tenant_id) return deny('tenant mismatch');
    const src = this.session(a.session_id);
    const dep = src?.task_id ? this.task(src.task_id) : undefined;
    if (!dep || dep.job_id !== t.job_id || dep.tenant_id !== t.tenant_id || !(JSON.parse(t.depends_on) as string[]).includes(dep.id) || dep.current_session_id !== src.id || dep.status !== 'completed') {
      return deny('artifact is not from a completed dependency in this job');
    }
    const bytes = a.content === null ? null : Buffer.from(a.content, 'base64');
    if (!bytes || bytes.length !== a.size || a.size !== input.size || a.sha256 !== input.sha256 || createHash('sha256').update(bytes).digest('hex') !== a.sha256) {
      this.audit(node.tenant_id, 'hub', 'artifact.corrupt', String(artifactId), { sessionId: s.id });
      throw new HttpError(404, 'not_found');
    }
    this.audit(node.tenant_id, `node:${node.id}`, 'artifact.transfer', String(artifactId), { taskId: t.id, fromTaskId: dep.id, fromNodeId: src.node_id, toNodeId: node.id, size: a.size });
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length), 'x-fleet-sha256': a.sha256, 'cache-control': 'no-store' });
    res.end(bytes);
  }

  /** O6: start the next orchestrator attempt from a handoff brief (it waits if no AI node exists). */
  private handOver(t: TaskRow, lost: SessionRow): void {
    const job = this.job(t.job_id);
    const fromNode = lost.node_id ? this.store.get<NodeRow>('SELECT * FROM nodes WHERE id = ?', lost.node_id)?.name ?? null : null;
    const tasks = this.store.all<TaskRow>('SELECT * FROM tasks WHERE job_id = ? AND id != ? ORDER BY created_at', job.id, t.id)
      .map((x) => ({ key: x.key, id: x.id, title: x.title, status: x.status, summary: x.summary, error: x.error }));
    const approvals = this.store.all<ApprovalRow>('SELECT * FROM approvals WHERE job_id = ? ORDER BY created_at', job.id)
      .map((a) => ({ id: a.id, question: a.question, status: a.status, answer: a.answer ? JSON.parse(a.answer) : null }));
    const base = JSON.parse(t.spec) as SessionSpec;
    const spec: SessionSpec = {
      ...base,
      prompt: handoffBrief(job.goal ?? base.prompt, job.id, JOB_TOKEN_TOOLS, {
        attempt: t.attempts + 1, fromNode, reason: lost.error ?? 'node unreachable',
        checkpoint: job.checkpoint ? { text: job.checkpoint, at: job.checkpoint_at ?? Date.now() } : null, tasks, approvals,
      }, (JSON.parse(job.grant ?? '{}') as JobGrant).allowedRepos ?? []),
    };
    this.hubEvent(lost, 'orchestrator_handover', { taskId: t.id, attempt: t.attempts + 1, fromNode });
    this.audit(t.tenant_id, 'hub', 'orchestrator.handover', job.id, { fromSessionId: lost.id, fromNode, attempt: t.attempts + 1 });
    this.store.run('INSERT INTO reports (id, tenant_id, job_id, task_id, kind, title, body, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      randomUUID(), t.tenant_id, job.id, t.id, 'interim', 'Orchestrator handover',
      `The orchestrator${fromNode ? ` on **${fromNode}**` : ''} stopped (${lost.error ?? 'node unreachable'}). A new orchestrator (attempt ${t.attempts + 1}) continues from the last checkpoint on another AI-capable node; execution tasks keep running.`,
      'hub', Date.now());
    // The handoff brief becomes the task's spec (so a handover that has to wait for an AI node
    // still starts from it), and a node pin does not survive: the pinned node is the one that failed.
    this.updateTask(t.id, { spec: JSON.stringify(spec), node_id: null });
    this.startAttempt(this.task(t.id)!);
  }

  /** O6: the orchestrator saves its plan state; a later handover starts from it. */
  saveCheckpoint(ctx: HubCtx, args: { jobId?: string; state?: string }) {
    requireTaskWriter(ctx);
    const job = this.jobFor(ctx, String(args.jobId));
    if (job.status !== 'open') throw new ToolError('invalid_state', `job is ${job.status}`);
    const state = typeof args.state === 'string' ? args.state : '';
    if (!state.trim() || state.length > 16_000) throw new ToolError('invalid_spec', 'state must be 1–16000 characters');
    const now = Date.now();
    this.store.run('UPDATE jobs SET checkpoint = ?, checkpoint_at = ?, updated_at = ? WHERE id = ?', state, now, now, job.id);
    this.audit(ctx.tenantId, actorOf(ctx), 'orchestrator.checkpoint', job.id, { length: state.length });
    return { jobId: job.id, savedAt: now };
  }

  // ───────────── O8a: Git contracts (no Git operations, no GitHub calls) ─────────────

  private gitWorkspace(taskId: string): GitWorkspaceRow | undefined {
    return this.store.get<GitWorkspaceRow>('SELECT * FROM git_workspaces WHERE task_id = ?', taskId);
  }

  /** Repos the tenant's GitHub installation covers. Empty in O8a: no integration is active yet. */
  private installationRepos(tenantId: string): string[] {
    const row = this.store.get<{ repos: string }>('SELECT repos FROM github_integration WHERE tenant_id = ?', tenantId);
    try { return row ? (JSON.parse(row.repos) as unknown[]).map(normalizeRepo).filter((r): r is string => !!r) : []; } catch { return []; }
  }

  /** Repos some node of the tenant allows (with enough access for the publish mode). */
  private nodeRepos(tenantId: string, publish: 'none' | 'branch', nodeIds: readonly string[] | null = null): string[] {
    // O8a-F1: only nodes that could take the task (pin, grant, requires) count; offline ones still do.
    return [...new Set(this.store.all<NodeRow>('SELECT * FROM nodes WHERE tenant_id = ?', tenantId)
      .filter((n) => !nodeIds || nodeIds.includes(n.id))
      .flatMap((n) => (parseCaps(n.capabilities).git?.repos ?? []).filter((r) => publish === 'none' || r.access === 'push-fleet').map((r) => r.repo)))];
  }

  /** A job token's repos: the job grant ∩ the token's own grant (a token grant is always a subset). */
  private tokenRepos(ctx: HubCtx): string[] {
    const jobRepos = (JSON.parse(this.job(ctx.job!.id).grant ?? '{}') as JobGrant).allowedRepos ?? [];
    return jobRepos.filter((r) => (ctx.job!.grant.allowedRepos ?? []).includes(r));
  }

  /** D-O8a.1 at creation: job grant (∩ the job token's own grant) ∩ installation ∩ node allowlists. */
  private gitScopeGap(ctx: HubCtx, job: JobRow, git: TaskGitSpec, nodeIds: readonly string[] | null = null): string | null {
    const scope = ctx.job ? this.tokenRepos(ctx) : (JSON.parse(job.grant ?? '{}') as JobGrant).allowedRepos;
    return repoScopeGap(git.repo, { job: scope, installation: this.installationRepos(job.tenant_id), nodes: this.nodeRepos(job.tenant_id, git.publish, nodeIds) });
  }

  /**
   * G2RO-F3: what blocks placing a Git task's waiting attempt now: a scope gap, or for `publish: branch`
   * the D23 publishing gate. Null for non-Git tasks and when placement may proceed.
   */
  private gitPlacementGap(taskId: string): string | null {
    const t = this.task(taskId);
    const ws = t ? this.gitWorkspace(t.id) : undefined;
    if (!t || !ws) return null;
    return this.gitScopeGapForTask(t, ws) ?? (ws.publish === 'branch' && this.gitPublishGate ? this.gitPublishGate(t.tenant_id, ws.repo) : null);
  }

  /**
   * The gap is gone: drop a scope or D23 reason left by holdGitAttempt, so a later blocker (quota,
   * capacity, no node) is not reported as a Git one. Other reasons are left alone.
   */
  private clearGitHold(taskId: string): void {
    const t = this.task(taskId);
    const r = t?.wait_reason;
    if (t && r && ((r.startsWith('git: repo ') && r.includes(' is no longer in the ')) || r.endsWith('(D23)') || r.startsWith('git: publish claim refused ('))) this.updateTask(t.id, { wait_reason: null });
  }

  /** Keep a waiting Git attempt queued with the reason (A-10): no node, no command, the session stays `queued`. */
  private holdGitAttempt(s: SessionRow, reason: string): void {
    const t = this.task(s.task_id!)!;
    if (t.wait_reason !== reason) this.updateTask(t.id, { wait_reason: reason });
    this.waitingEvent(s, reason);
  }

  /** The same scopes re-checked before every attempt (a grant or installation may have changed). */
  private gitScopeGapForTask(t: TaskRow, ws: GitWorkspaceRow): string | null {
    const jobRepos = (JSON.parse(this.job(t.job_id).grant ?? '{}') as JobGrant).allowedRepos;
    const gap = repoScopeGap(ws.repo, { job: jobRepos, installation: this.installationRepos(t.tenant_id), nodes: this.nodeRepos(t.tenant_id, ws.publish) });
    return gap ? `git: repo ${ws.repo} is no longer in the ${gap}` : null;
  }

  /**
   * D-O8a.2/3 fencing: a new attempt owns the workspace. Node-claimed state is reset to `pending`
   * with no head, so the attempt starts its own chain from base_sha and never inherits the previous
   * attempt's (unverified, possibly other-node) commits. Compare-and-set: false if the row changed.
   */
  private bindGitWorkspace(ws: GitWorkspaceRow, sessionId: string): boolean {
    const r = this.store.run(`UPDATE git_workspaces SET session_id = ?, node_id = NULL, state = 'pending', head_sha = NULL, updated_at = ?
      WHERE id = ? AND state = ? AND head_sha IS ? AND session_id IS ?`, sessionId, Date.now(), ws.id, ws.state, ws.head_sha, ws.session_id);
    if (Number(r.changes) !== 1) return false;
    if (ws.session_id || ws.state !== 'pending' || ws.head_sha) {
      this.audit(ws.tenant_id, 'hub', 'git.workspace_reset', ws.task_id, { fromSessionId: ws.session_id, fromState: ws.state, fromHeadSha: ws.head_sha, toSessionId: sessionId });
    }
    return true;
  }

  /**
   * D-O8a.3 / D15: a node's Git event is a claim. It may move the workspace only along
   * pending → workspace_ready → local_committed → publish_claimed, from the attempt the workspace
   * is bound to, while it is the task's current, live attempt on the node that holds it. Verified
   * states are never set from a node event. Returns the refusal reason, or null when accepted.
   */
  private applyGitClaimFor(node: NodeRow, s: SessionRow, claim: GitClaim): string | null {
    const ws = s.task_id ? this.gitWorkspace(s.task_id) : undefined;
    if (!ws || ws.tenant_id !== s.tenant_id) return 'no_git_workspace';
    if (this.task(ws.task_id)?.current_session_id !== s.id) return 'not_the_current_attempt';
    if (ws.session_id !== s.id) return 'not_the_workspace_attempt';
    if (isTerminal(s.state)) return 'attempt_not_live';
    // A cancelled attempt (by the owner, or because its repo left the scope, O8d-6) claims nothing more.
    if (s.desired === 'cancelled' || isTaskTerminal(this.task(ws.task_id)!.status)) return 'attempt_cancelled';
    const r = applyGitClaim(ws, claim);
    if ('refused' in r) return r.refused;
    if (r.state === ws.state && r.headSha === ws.head_sha) return null; // informational
    // Compare-and-set on the row we validated against (a later verifier may write concurrently).
    const u = this.store.run(`UPDATE git_workspaces SET state = ?, head_sha = ?, node_id = ?, updated_at = ?
      WHERE id = ? AND session_id = ? AND state = ? AND head_sha IS ? AND (node_id IS NULL OR node_id = ?)`,
      r.state, r.headSha, node.id, Date.now(), ws.id, s.id, ws.state, ws.head_sha, node.id);
    if (Number(u.changes) !== 1) return 'concurrent_update';
    queueMicrotask(() => this.bus.emit('task'));
    return null;
  }

  private gitView(taskId: string) {
    const w = this.gitWorkspace(taskId);
    if (!w) return null;
    return {
      repo: w.repo, branch: w.branch, baseRef: w.base_ref, publish: w.publish, state: w.state,
      baseSha: w.base_sha, headSha: w.head_sha, remoteHeadSha: w.remote_head_sha, diffBaseSha: w.diff_base_sha,
      verified: ['remote_published', 'reviewed', 'merged'].includes(w.state), verifiedAt: w.verified_at,
      reviewedSha: w.reviewed_sha, prNumber: w.pr_number, prState: w.pr_state, ciState: w.ci_state, mergeSha: w.merge_sha,
      links: gitLinks({ repo: w.repo, branch: w.branch, diffBaseSha: w.diff_base_sha, remoteHeadSha: w.remote_head_sha, prNumber: w.pr_number }),
    };
  }

  /** Why a task's queued attempt has no node yet (shown as the task's wait_reason). */
  private explainTaskWait(s: SessionRow, a: AccountRow, spec: SessionSpec): void {
    const t = this.task(s.task_id!)!;
    const req = requirementText(spec.agent, JSON.parse(t.requires) as TaskRequires);
    const reason = this.eligibleNodes(s, a, spec, false).length ? `waiting for a free online node with ${req}` : `no online node with ${req}`;
    if (t.wait_reason !== reason) this.updateTask(t.id, { wait_reason: reason });
  }

  private markReleased(s: SessionRow, why: string): void {
    if (!s.task_id || this.isReleased(s.id)) return;
    this.hubEvent(s, 'released', { reason: why });
  }

  private isReleased(sessionId: string): boolean {
    return !!this.store.get(`SELECT id FROM events WHERE session_id = ? AND type = 'released' LIMIT 1`, sessionId);
  }

  /** The tenant's built-in local (no AI) account: no provider credential, no quota, execution only. */
  localAccountId(tenantId: string): string {
    const row = this.store.get<{ id: string }>(`SELECT id FROM accounts WHERE tenant_id = ? AND provider = 'local' AND scope = 'tenant' ORDER BY created_at LIMIT 1`, tenantId);
    if (row) return row.id;
    const id = randomUUID();
    this.store.run(
      `INSERT INTO accounts (id, tenant_id, provider, mode, scope, owner_user_id, label, secret_enc, policy, created_at) VALUES (?,?,'local','node_subscription','tenant',NULL,'Local execution (no AI)',NULL,?,?)`,
      id, tenantId, JSON.stringify({ windows: [], fallbackCooldownMs: 60_000, maxConcurrentSessions: 64 }), Date.now());
    return id;
  }

  private updateTask(id: string, fields: Record<string, string | number | null>): void {
    const keys = Object.keys(fields);
    this.store.run(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...keys.map((k) => fields[k]!), Date.now(), id);
    queueMicrotask(() => this.bus.emit('task'));
  }

  private task(id: string): TaskRow | undefined {
    return this.store.get<TaskRow>('SELECT * FROM tasks WHERE id = ?', id);
  }

  private taskFor(ctx: HubCtx, id: string): TaskRow {
    const t = this.store.get<TaskRow>('SELECT * FROM tasks WHERE id = ? AND tenant_id = ?', id, ctx.tenantId);
    if (!t || (ctx.job && t.job_id !== ctx.job.id)) throw new ToolError('not_found', 'task not found');
    return t;
  }

  /**
   * O3: mint a job-scoped orchestrator token (returned once; only its hash is stored). Used when
   * the Hub starts an orchestrator session (O4); never handed to a user interface.
   */
  issueJobToken(jobId: string, opts: { maxTasks?: number; allowedNodeIds?: string[]; allowedAccountIds?: string[]; allowedRepos?: string[]; ttlMs?: number; sessionId?: string } = {}): string {
    const job = this.store.get<JobRow>('SELECT * FROM jobs WHERE id = ?', jobId);
    if (!job || job.status !== 'open') throw new ToolError('invalid_state', 'job tokens are only issued for open jobs');
    const grant: JobGrant = { ...this.validateGrant(job.tenant_id, opts), ...(opts.sessionId ? { sessionId: opts.sessionId } : {}) };
    const ttl = Math.min(Math.max(opts.ttlMs ?? JOB_TOKEN_LIMITS.defaultTtlMs, 1000), JOB_TOKEN_LIMITS.maxTtlMs);
    const token = newToken('fjb');
    this.store.run('INSERT INTO tokens (hash, kind, tenant_id, subject_id, scope, expires_at) VALUES (?,?,?,?,?,?)',
      sha256(token), 'job', job.tenant_id, job.id, JSON.stringify(grant), Date.now() + ttl);
    this.audit(job.tenant_id, 'hub', 'job_token.issue', job.id, { ...grant, ttlMs: ttl });
    return token;
  }

  private validateGrant(tenantId: string, opts: { maxTasks?: unknown; allowedNodeIds?: unknown; allowedAccountIds?: unknown; allowedRepos?: unknown }): JobGrant {
    const maxTasks = opts.maxTasks === undefined ? 50 : Number(opts.maxTasks);
    if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > JOB_TOKEN_LIMITS.maxTasks) throw new ToolError('invalid_spec', 'maxTasks out of range');
    const ids = (list: unknown, table: 'nodes' | 'accounts') => {
      if (list === undefined || list === null) return undefined;
      if (!Array.isArray(list) || list.length > 100) throw new ToolError('invalid_spec', `${table} must be a list`);
      return list.map((id) => {
        if (typeof id !== 'string' || !this.store.get(`SELECT id FROM ${table} WHERE id = ? AND tenant_id = ?`, id, tenantId)) throw new ToolError('not_found', `${table.slice(0, -1)} not found`);
        return id;
      });
    };
    const grant: JobGrant = { maxTasks };
    const nodes = ids(opts.allowedNodeIds, 'nodes');
    const accounts = ids(opts.allowedAccountIds, 'accounts');
    if (nodes) grant.allowedNodeIds = nodes;
    if (accounts) grant.allowedAccountIds = accounts;
    const repos = validateRepoList(opts.allowedRepos);
    if (repos) grant.allowedRepos = repos;
    return grant;
  }

  private revokeSessionJobTokens(sessionId: string): void {
    this.store.run(`UPDATE tokens SET revoked = 1 WHERE kind = 'job' AND revoked = 0 AND json_extract(scope, '$.sessionId') = ?`, sessionId);
  }

  /**
   * O4: the node asks for its orchestrator session's Fleet MCP token right before it starts the
   * CLI. Node-authenticated; only for an orchestrator session assigned to THIS node and live; the
   * previous token of that session is revoked; the token is returned once and only its hash stored.
   */
  private issueOrchestratorToken(node: NodeRow, sessionId: string): { token: string; tools: readonly string[] } {
    const s = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ? AND tenant_id = ?', sessionId, node.tenant_id);
    const deny = (why: string): never => {
      this.audit(node.tenant_id, `node:${node.id}`, 'job_token.denied', sessionId.slice(0, 64), { why });
      throw new HttpError(404, 'not_found');
    };
    if (!s || s.node_id !== node.id || !['assigned', 'running', 'resuming'].includes(s.state) || s.desired !== 'running') return deny('session not live on this node');
    if ((JSON.parse(s.spec) as SessionSpec).role !== 'orchestrator' || !s.task_id) return deny('not an orchestrator session');
    const t = this.task(s.task_id)!;
    const job = this.job(t.job_id);
    if (job.status !== 'open' || job.orchestrator_task_id !== t.id || t.current_session_id !== s.id) return deny('job closed or attempt superseded');
    this.revokeSessionJobTokens(s.id);
    const grant = JSON.parse(job.grant ?? '{}') as JobGrant;
    const token = this.issueJobToken(job.id, { ...grant, sessionId: s.id });
    return { token, tools: JOB_TOKEN_TOOLS };
  }

  private revokeJobTokens(jobId: string): void {
    this.store.run(`UPDATE tokens SET revoked = 1 WHERE kind = 'job' AND subject_id = ?`, jobId);
  }

  private job(id: string): JobRow {
    return this.store.get<JobRow>('SELECT * FROM jobs WHERE id = ?', id)!;
  }

  private jobFor(ctx: HubCtx, id: string): JobRow {
    const j = this.store.get<JobRow>('SELECT * FROM jobs WHERE id = ? AND tenant_id = ?', id, ctx.tenantId);
    // Tenant isolation AND job scope: a job token cannot even see that another job exists.
    if (!j || (ctx.job && j.id !== ctx.job.id)) throw new ToolError('not_found', 'job not found');
    return j;
  }

  private jobView(j: JobRow) {
    const counts = Object.fromEntries(this.store.all<{ status: string; c: number }>('SELECT status, COUNT(*) AS c FROM tasks WHERE job_id = ? GROUP BY status', j.id).map((r) => [r.status, r.c]));
    return { id: j.id, title: j.title, status: j.status, tasks: counts, orchestratorTaskId: j.orchestrator_task_id, grant: j.grant ? JSON.parse(j.grant) : null,
      goal: j.goal, checkpointAt: j.checkpoint_at,
      createdBy: j.created_by, createdAt: j.created_at, updatedAt: j.updated_at };
  }

  private taskView(t: TaskRow) {
    const s = t.current_session_id ? this.session(t.current_session_id) : null;
    return {
      id: t.id, jobId: t.job_id, key: t.key, title: t.title, kind: t.kind, status: t.status, waitReason: t.wait_reason,
      spec: JSON.parse(t.spec) as SessionSpec, requires: JSON.parse(t.requires) as TaskRequires, dependsOn: JSON.parse(t.depends_on) as string[], inputs: JSON.parse(t.inputs),
      pinnedNodeId: t.node_id, accountId: t.account_id, attempts: t.attempts, maxAttempts: t.max_attempts,
      session: s ? { id: s.id, state: s.state, nodeId: s.node_id, accountId: s.account_id, pauseReason: s.pause_reason } : null,
      summary: t.summary, error: t.error, createdAt: t.created_at, updatedAt: t.updated_at, finishedAt: t.finished_at,
      git: this.gitView(t.id),
    };
  }

  // ───────────────────────────── approvals & reports (O5) ─────────────────────────────
  // The orchestrator asks; only a human owner decides. Reports are what the owner reads.

  requestApproval(ctx: HubCtx, args: { jobId?: string; taskId?: string; question?: string; options?: unknown; multiSelect?: boolean; allowText?: boolean; expiresInMs?: number }) {
    requireTaskWriter(ctx);
    const job = this.jobFor(ctx, String(args.jobId));
    if (job.status !== 'open') throw new ToolError('invalid_state', `job is ${job.status}`);
    const question = typeof args.question === 'string' ? args.question.trim() : '';
    if (!question || question.length > 4000) throw new ToolError('invalid_spec', 'question must be 1–4000 characters');
    const options = validateOptions(args.options);
    const allowText = args.allowText === undefined ? true : args.allowText === true;
    if (!options.length && !allowText) throw new ToolError('invalid_spec', 'give options, allow a free-text answer, or both');
    let taskId: string | null = null;
    if (args.taskId) taskId = this.taskFor(ctx, String(args.taskId)).id;
    if (taskId && this.task(taskId)!.job_id !== job.id) throw new ToolError('not_found', 'task not found');
    const pending = this.store.get<{ c: number }>(`SELECT COUNT(*) AS c FROM approvals WHERE job_id = ? AND status = 'pending'`, job.id)!.c;
    if (pending >= 20) throw new ToolError('limit_exceeded', 'at most 20 pending approvals per job');
    const ttl = Math.min(Math.max(Number(args.expiresInMs ?? 7 * 86_400_000) || 0, 60_000), 30 * 86_400_000);
    const id = randomUUID();
    const now = Date.now();
    this.store.run(`INSERT INTO approvals (id, tenant_id, job_id, task_id, requested_by, question, options, multi, allow_text, status, created_at, expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?)`, id, ctx.tenantId, job.id, taskId, actorOf(ctx), question, JSON.stringify(options), args.multiSelect === true ? 1 : 0, allowText ? 1 : 0, now, now + ttl);
    this.audit(ctx.tenantId, actorOf(ctx), 'approval.request', id, { jobId: job.id, options: options.length });
    return this.approvalView(this.approval(id)!);
  }

  /** Long-poll until the approval is decided (answered, cancelled or expired). */
  async waitApproval(ctx: HubCtx, args: { approvalId?: string; timeoutMs?: number }) {
    const a = this.approvalFor(ctx, String(args.approvalId));
    const deadline = Date.now() + Math.min(Math.max(Number(args.timeoutMs ?? 0) || 0, 0), 30_000);
    for (;;) {
      const cur = this.approval(a.id)!;
      const left = deadline - Date.now();
      if (cur.status !== 'pending' || left <= 0) return this.approvalView(cur);
      await this.waitFor(`approval:${a.id}`, left);
    }
  }

  listApprovals(ctx: HubCtx, args: { jobId?: string; status?: string }) {
    const job = args.jobId ? this.jobFor(ctx, String(args.jobId)) : null;
    if (ctx.job && !job) throw new ToolError('invalid_spec', 'jobId required');
    const where = ['tenant_id = ?'];
    const params: (string | number)[] = [ctx.tenantId];
    if (job) { where.push('job_id = ?'); params.push(job.id); }
    if (args.status) { where.push('status = ?'); params.push(String(args.status)); }
    return this.store.all<ApprovalRow>(`SELECT * FROM approvals WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT 200`, ...params).map((a) => this.approvalView(a));
  }

  /** Owner only — a job token can never answer its own question. */
  answerApproval(ctx: HubCtx, args: { approvalId?: string; choices?: unknown; text?: string }) {
    requireOwner(ctx);
    const a = this.approvalFor(ctx, String(args.approvalId));
    if (a.status !== 'pending') throw new ToolError('invalid_state', `approval is ${a.status}`);
    // O8f-1: a review is bound to one exact SHA; once the branch moved it can no longer be answered.
    const review = a.requested_by === REVIEW_ACTOR ? this.store.get<GitWorkspaceRow>('SELECT * FROM git_workspaces WHERE review_approval_id = ?', a.id) : undefined;
    const bound = a.requested_by === REVIEW_ACTOR ? (JSON.parse(a.options) as { id: string }[]).find((o) => o.id.startsWith('approve-'))?.id.slice(8) : undefined;
    if (a.requested_by === REVIEW_ACTOR && (!review || review.state !== 'remote_published' || review.remote_head_sha !== bound)) {
      this.store.run(`UPDATE approvals SET status = 'cancelled', answered_at = ? WHERE id = ? AND status = 'pending'`, Date.now(), a.id);
      this.audit(ctx.tenantId, actorOf(ctx), 'git.review_stale', a.id, { boundSha: bound ?? null, now: review?.remote_head_sha ?? null });
      this.bus.emit(`approval:${a.id}`);
      throw new ToolError('invalid_state', 'stale_review: the branch moved since this review was requested');
    }
    const options = JSON.parse(a.options) as { id: string }[];
    const choices = args.choices === undefined ? [] : Array.isArray(args.choices) ? [...new Set(args.choices.map(String))] : null;
    if (!choices || choices.some((c) => !options.some((o) => o.id === c))) throw new ToolError('invalid_spec', 'choices must be ids of the offered options');
    if (!a.multi && choices.length > 1) throw new ToolError('invalid_spec', 'choose one option');
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (text && !a.allow_text) throw new ToolError('invalid_spec', 'this question takes no free-text answer');
    if (text.length > 4000) throw new ToolError('invalid_spec', 'text too long');
    if (!choices.length && !text) throw new ToolError('invalid_spec', 'answer with a choice or text');
    this.store.run(`UPDATE approvals SET status = 'answered', answer = ?, answered_by = ?, answered_at = ? WHERE id = ? AND status = 'pending'`,
      JSON.stringify({ choices, text: text || null }), ctx.userId, Date.now(), a.id);
    this.audit(ctx.tenantId, actorOf(ctx), 'approval.answer', a.id, { choices: choices.length, text: !!text });
    if (review && bound && choices.includes(`approve-${bound}`)) {
      const r = this.store.run(`UPDATE git_workspaces SET state = 'reviewed', reviewed_sha = ?, updated_at = ? WHERE id = ? AND state = 'remote_published' AND remote_head_sha = ? AND review_approval_id = ?`,
        bound, Date.now(), review.id, bound, a.id);
      if (Number(r.changes) === 1) this.audit(ctx.tenantId, actorOf(ctx), 'git.reviewed', review.task_id, { sha: bound });
      queueMicrotask(() => this.bus.emit('task'));
    }
    this.bus.emit(`approval:${a.id}`);
    return this.approvalView(this.approval(a.id)!);
  }

  publishReport(ctx: HubCtx, args: { jobId?: string; taskId?: string; kind?: string; title?: string; body?: string }) {
    requireTaskWriter(ctx);
    const job = this.jobFor(ctx, String(args.jobId));
    const kind = args.kind === 'final' ? 'final' : args.kind === 'interim' || args.kind === undefined ? 'interim' : null;
    if (!kind) throw new ToolError('invalid_spec', 'kind must be interim or final');
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const body = typeof args.body === 'string' ? args.body : '';
    if (!title || title.length > 200) throw new ToolError('invalid_spec', 'title must be 1–200 characters');
    if (!body || body.length > 64_000) throw new ToolError('invalid_spec', 'body must be 1–64000 characters');
    let taskId: string | null = null;
    if (args.taskId) {
      const t = this.taskFor(ctx, String(args.taskId));
      if (t.job_id !== job.id) throw new ToolError('not_found', 'task not found');
      taskId = t.id;
    }
    if (this.store.get<{ c: number }>('SELECT COUNT(*) AS c FROM reports WHERE job_id = ?', job.id)!.c >= 200) throw new ToolError('limit_exceeded', 'at most 200 reports per job');
    const id = randomUUID();
    this.store.run('INSERT INTO reports (id, tenant_id, job_id, task_id, kind, title, body, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
      id, ctx.tenantId, job.id, taskId, kind, title, body, actorOf(ctx), Date.now());
    this.audit(ctx.tenantId, actorOf(ctx), 'report.publish', id, { jobId: job.id, kind, length: body.length });
    return { id, jobId: job.id, kind, title };
  }

  listReports(ctx: HubCtx, args: { jobId?: string; limit?: number }) {
    const job = args.jobId ? this.jobFor(ctx, String(args.jobId)) : null;
    if (ctx.job && !job) throw new ToolError('invalid_spec', 'jobId required');
    const limit = Math.min(Math.max(Number(args.limit ?? 50) || 50, 1), 200);
    const rows = job
      ? this.store.all<any>('SELECT * FROM reports WHERE tenant_id = ? AND job_id = ? ORDER BY created_at DESC LIMIT ?', ctx.tenantId, job.id, limit)
      : this.store.all<any>('SELECT * FROM reports WHERE tenant_id = ? ORDER BY created_at DESC LIMIT ?', ctx.tenantId, limit);
    return rows.map((r) => ({ id: r.id, jobId: r.job_id, taskId: r.task_id, kind: r.kind, title: r.title, body: r.body, createdBy: r.created_by, createdAt: r.created_at }));
  }

  private approval(id: string): ApprovalRow | undefined {
    return this.store.get<ApprovalRow>('SELECT * FROM approvals WHERE id = ?', id);
  }

  private approvalFor(ctx: HubCtx, id: string): ApprovalRow {
    const a = this.store.get<ApprovalRow>('SELECT * FROM approvals WHERE id = ? AND tenant_id = ?', id, ctx.tenantId);
    if (!a || (ctx.job && a.job_id !== ctx.job.id)) throw new ToolError('not_found', 'approval not found');
    return a;
  }

  private approvalView(a: ApprovalRow) {
    return {
      id: a.id, jobId: a.job_id, taskId: a.task_id, requestedBy: a.requested_by, question: a.question, options: JSON.parse(a.options),
      // O8f-2: a review carries the task's Git view (verified SHAs, PR, CI and SHA-bound links).
      ...(a.requested_by === REVIEW_ACTOR && a.task_id ? { git: this.gitView(a.task_id) } : {}),
      multiSelect: a.multi === 1, allowText: a.allow_text === 1, status: a.status, answer: a.answer ? JSON.parse(a.answer) : null,
      answeredAt: a.answered_at, createdAt: a.created_at, expiresAt: a.expires_at,
    };
  }

  /** Pending approvals of a finished job, or past their expiry, are closed (and waiters woken). */
  private closeApprovals(jobId: string | null, status: 'cancelled' | 'expired'): void {
    const rows = jobId
      ? this.store.all<{ id: string }>(`SELECT id FROM approvals WHERE job_id = ? AND status = 'pending'`, jobId)
      : this.store.all<{ id: string }>(`SELECT id FROM approvals WHERE status = 'pending' AND expires_at < ?`, Date.now());
    for (const r of rows) {
      this.store.run(`UPDATE approvals SET status = ? WHERE id = ? AND status = 'pending'`, status, r.id);
      queueMicrotask(() => this.bus.emit(`approval:${r.id}`));
    }
  }

  // ───────────────────────────── helpers ─────────────────────────────

  private account(id: string): AccountRow {
    const a = this.store.get<AccountRow>('SELECT * FROM accounts WHERE id = ?', id);
    if (!a) throw new ToolError('not_found', 'account not found');
    return a;
  }

  private accountFor(ctx: HubCtx, id: string): AccountRow {
    const a = this.store.get<AccountRow>('SELECT * FROM accounts WHERE id = ? AND tenant_id = ?', id, ctx.tenantId);
    if (!a) throw new ToolError('not_found', 'account not found');
    return a;
  }

  private session(id: string): SessionRow {
    return this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ?', id)!;
  }

  private sessionFor(ctx: HubCtx, id: string): SessionRow {
    const s = this.store.get<SessionRow>('SELECT * FROM sessions WHERE id = ? AND tenant_id = ?', id, ctx.tenantId);
    if (!s) throw new ToolError('not_found', 'session not found');
    return s;
  }

  private updateSession(id: string, fields: Record<string, string | number | null>): void {
    const keys = Object.keys(fields);
    const sets = keys.map((k) => `${k} = ?`).join(', ');
    this.store.run(`UPDATE sessions SET ${sets}, updated_at = ? WHERE id = ?`, ...keys.map((k) => fields[k]!), Date.now(), id);
    this.bus.emit(`session:${id}`);
    // I1: a task always follows its current attempt, in the same transaction.
    if ('state' in fields) {
      const t = this.store.get<{ task_id: string | null }>('SELECT task_id FROM sessions WHERE id = ?', id);
      if (t?.task_id) this.syncTask(t.task_id);
      // O4: an orchestrator's job token lives only while its CLI runs (a new turn gets a new one).
      // While merely disconnected the same turn may continue; once lost, the token is revoked —
      // that fences a stale orchestrator on a partitioned node out of the fleet (O6).
      if (!['assigned', 'running', 'resuming', 'disconnected'].includes(String(fields.state))) this.revokeSessionJobTokens(id);
    }
  }

  private markTerminal(s: SessionRow, state: 'lost' | 'failed' | 'cancelled', error: string): void {
    this.permits.revokeSession(s.id);
    this.updateSession(s.id, { state, error, desired: state === 'cancelled' ? 'cancelled' : s.desired });
    this.revokeGatewayTokens(s.id);
    this.hubEvent(s, state, { reason: error });
  }

  private hubEvent(s: SessionRow, type: string, data: Record<string, unknown>): void {
    this.store.run('INSERT INTO events (tenant_id, session_id, seq, source, type, data, ts) VALUES (?,?,NULL,?,?,?,?)',
      s.tenant_id, s.id, 'hub', type, JSON.stringify(data), Date.now());
    this.bus.emit(`session:${s.id}`);
  }

  private audit(tenantId: string | null, actor: string, action: string, target: string | null, data: Record<string, unknown>): void {
    this.store.run('INSERT INTO audit (tenant_id, actor, action, target, data, ts) VALUES (?,?,?,?,?,?)',
      tenantId, actor, action, target, JSON.stringify(data), Date.now());
  }

  private accountView(a: AccountRow) {
    const now = Date.now();
    const q = quotaOf(a);
    const active = this.store.get<{ c: number }>(`SELECT COUNT(*) AS c FROM sessions WHERE account_id = ? AND state IN ${ACTIVE}`, a.id)!.c;
    // Deliberately no secret, not even masked: the credential is write-only.
    return {
      id: a.id, provider: a.provider, mode: a.mode, scope: a.scope, ownerUserId: a.owner_user_id, label: a.label,
      policy: JSON.parse(a.policy) as QuotaPolicy,
      quota: {
        status: q.status, available: isAvailable(q, now), resetAt: q.resetAt, source: q.source,
        windows: liveWindows(a, now), windowsReportedAt: a.quota_windows_at, blockedForNewWork: this.accountBlocked(a, now),
      },
      spentUsd: a.spent_usd, activeSessions: active,
      // Per-node CLI login state for this account (mode A): metadata only, never a credential.
      logins: a.mode !== 'node_subscription' ? [] : this.store.all<{ node_id: string; local_ref: string }>('SELECT node_id, local_ref FROM account_bindings WHERE account_id = ?', a.id).map((b) => {
        const n = this.store.get<NodeRow>('SELECT * FROM nodes WHERE id = ?', b.node_id);
        const l = n ? parseCaps(n.capabilities).localAccounts.find((x) => x.localRef === b.local_ref) : undefined;
        return { nodeId: b.node_id, nodeName: n?.name ?? null, localRef: b.local_ref, online: n?.online === 1, reported: !!l, login: l?.login ?? null };
      }),
    };
  }

  private sessionView(s: SessionRow) {
    const latest = this.store.get<{ data: string }>(`SELECT data FROM events WHERE session_id = ? AND type = 'progress' ORDER BY id DESC LIMIT 1`, s.id);
    return {
      id: s.id, accountId: s.account_id, mode: s.mode, nodeId: s.node_id, state: s.state, desired: s.desired,
      phase: phaseOf(s.state), pauseReason: s.pause_reason, spec: JSON.parse(s.spec) as SessionSpec,
      latestProgress: latest ? JSON.parse(latest.data) : null, summary: s.summary, error: s.error,
      createdBy: s.created_by, createdAt: s.created_at, updatedAt: s.updated_at, pinnedNodeId: s.pin_node_id,
      instructions: this.store.all<InstructionRow>('SELECT * FROM instructions WHERE session_id = ? ORDER BY created_at', s.id).map((i) => this.instructionView(i)),
      artifactCount: this.store.get<{ c: number }>('SELECT COUNT(*) AS c FROM artifacts WHERE session_id = ?', s.id)!.c,
      task: this.sessionTaskView(s),
    };
  }

  /** What this attempt is for: its task and job (the session prompt alone can be a long brief). */
  private sessionTaskView(s: SessionRow) {
    if (!s.task_id) return null;
    const t = this.task(s.task_id);
    if (!t) return null;
    const j = this.job(t.job_id);
    const attempt = this.store.get<{ c: number }>('SELECT COUNT(*) AS c FROM sessions WHERE task_id = ? AND created_at <= ?', t.id, s.created_at)!.c;
    return {
      id: t.id, key: t.key, title: t.title, kind: t.kind, status: t.status, attempt,
      role: (JSON.parse(s.spec) as SessionSpec).role ?? null,
      job: { id: j.id, title: j.title, goal: j.goal },
    };
  }
}

// ───────────────────────────── pure helpers ─────────────────────────────

function requireOwner(ctx: HubCtx): void {
  if (ctx.job || ctx.role !== 'owner') throw new ToolError('forbidden', 'owner role required');
}

/** Task writes: the owner, or a job token (already confined to its own job by jobFor/taskFor). */
function requireTaskWriter(ctx: HubCtx): void {
  if (!ctx.job) requireOwner(ctx);
}

function actorOf(ctx: HubCtx): string {
  return ctx.job ? `job:${ctx.job.id}` : `user:${ctx.userId}`;
}

function quotaOf(a: AccountRow): QuotaState {
  return { status: a.quota_status, resetAt: a.quota_reset_at, source: a.quota_source };
}

function phaseOf(state: SessionState): string {
  switch (state) {
    case 'queued': return 'QUEUED';
    case 'assigned': case 'running': case 'resuming': return 'IN_PROGRESS';
    case 'paused': return 'PAUSED';
    case 'disconnected': return 'DEGRADED';
    case 'awaiting_input': return 'WAITING';
    default: return state.toUpperCase();
  }
}

function parseCaps(raw: string): NodeCapabilities {
  try {
    return { ...EMPTY_CAPS, ...JSON.parse(raw) };
  } catch {
    return EMPTY_CAPS;
  }
}

/** Only the non-secret login fields survive (no email, org or credential can be stored). */
function sanitizeLogin(l: any): LoginInfo {
  const str = (v: unknown) => (typeof v === 'string' && v.length <= 32 && /^[\w.-]+$/.test(v) ? v : null);
  return {
    loggedIn: l.loggedIn === true, authMethod: str(l.authMethod), plan: str(l.plan), eligible: l.eligible === true,
    checkedAt: Number.isFinite(Number(l.checkedAt)) ? Number(l.checkedAt) : 0,
    ...(typeof l.error === 'string' ? { error: l.error.slice(0, 120) } : {}),
  };
}

function sanitizeCapabilities(c: Partial<NodeCapabilities> | undefined, served: readonly ExecutionMode[]): NodeCapabilities {
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 50) : []);
  return {
    agents: strs(c?.agents),
    modes: strs(c?.modes).filter((m): m is ExecutionMode => served.includes(m as ExecutionMode)),
    localAccounts: Array.isArray(c?.localAccounts)
      ? c!.localAccounts.filter((l) => typeof l?.localRef === 'string' && typeof l?.provider === 'string').slice(0, 50)
          .map((l) => ({ localRef: l.localRef, provider: l.provider, ...(l.login && typeof l.login === 'object' ? { login: sanitizeLogin(l.login) } : {}) }))
      : [],
    maxConcurrency: Math.min(Math.max(toInt(c?.maxConcurrency), 0), 64),
    ...sanitizeRegistry(c),
  };
}

const TOOL_NAME = /^[A-Za-z0-9._+-]{1,64}$/;
const LABEL_KEY = /^[a-z0-9_.-]{1,32}$/;
const LABEL_VALUE = /^[A-Za-z0-9_.:-]{1,32}$/;

/** O1 capability registry fields: bounded and typed; free text never passes (no paths, no emails). */
function sanitizeRegistry(c: Partial<NodeCapabilities> | undefined): Pick<NodeCapabilities, 'tools' | 'resources' | 'permissions' | 'git'> {
  const out: Pick<NodeCapabilities, 'tools' | 'resources' | 'permissions' | 'git'> = {};
  const g = c?.git;
  if (g && typeof g === 'object' && Array.isArray(g.repos)) {
    // O8a: only canonical repo ids and an access level — never a URL, path, key or token.
    const repos = new Map<string, 'read' | 'push-fleet'>();
    for (const r of g.repos.slice(0, 50)) {
      const repo = normalizeRepo(r?.repo);
      if (repo && (r.access === 'read' || r.access === 'push-fleet')) repos.set(repo, r.access);
    }
    out.git = { version: typeof g.version === 'string' && /^[0-9A-Za-z.+-]{1,64}$/.test(g.version) ? g.version : null, repos: [...repos].map(([repo, access]) => ({ repo, access })) };
  }
  if (Array.isArray(c?.tools)) {
    out.tools = c!.tools.filter((t) => typeof t?.name === 'string' && TOOL_NAME.test(t.name)).slice(0, 50).map((t) => ({
      name: t.name,
      version: typeof t.version === 'string' && /^[0-9A-Za-z.+-]{1,64}$/.test(t.version) ? t.version : null,
    }));
  }
  const r = c?.resources;
  if (r && typeof r === 'object') {
    const word = (v: unknown) => (typeof v === 'string' && /^[a-z0-9_]{1,24}$/.test(v) ? v : 'unknown');
    const labels: Record<string, string> = {};
    for (const [k, v] of Object.entries(r.labels && typeof r.labels === 'object' ? r.labels : {}).slice(0, 20)) {
      if (LABEL_KEY.test(k) && typeof v === 'string' && LABEL_VALUE.test(v)) labels[k] = v;
    }
    out.resources = { os: word(r.os), arch: word(r.arch), cpus: Math.min(Math.max(toInt(r.cpus), 0), 4096), memMb: Math.min(Math.max(toInt(r.memMb), 0), 64 * 1024 * 1024), labels };
  }
  const p = c?.permissions;
  if (p && typeof p === 'object') {
    out.permissions = {
      commands: (Array.isArray(p.commands) ? p.commands : []).filter((x): x is string => typeof x === 'string' && TOOL_NAME.test(x)).slice(0, 50),
      workspaceRoots: Math.min(Math.max(toInt(p.workspaceRoots), 0), 100),
      network: p.network === 'unrestricted' || p.network === 'none' ? p.network : 'unknown',
    };
  }
  return out;
}

const NODE_SIGNAL_SOURCES: QuotaSource[] = ['reset_header', 'retry_after', 'body_text', 'policy_fallback'];

/** Nodes may report exhaustion (never availability) with a bounded reset time. */
function sanitizeSignal(d: Record<string, unknown>): QuotaSignal {
  const now = Date.now();
  const maxAhead = 31 * 24 * 3_600_000;
  const source = NODE_SIGNAL_SOURCES.includes(d.source as QuotaSource) ? (d.source as QuotaSource) : 'policy_fallback';
  const sig: QuotaSignal = { kind: 'exhausted', source, raw: typeof d.raw === 'string' ? d.raw.slice(0, 300) : undefined };
  if (typeof d.resetAt === 'number' && d.resetAt > now - 60_000 && d.resetAt < now + maxAhead) sig.resetAt = d.resetAt;
  else if (typeof d.retryAfterMs === 'number' && d.retryAfterMs >= 0 && d.retryAfterMs < maxAhead) sig.retryAfterMs = d.retryAfterMs;
  if (sig.resetAt === undefined && sig.retryAfterMs === undefined) sig.source = 'policy_fallback';
  return sig;
}

/** Reported windows that have not reset yet (a window past its resetsAt is stale and ignored). */
function liveWindows(a: AccountRow, now: number): QuotaWindowStatus[] {
  if (!a.quota_windows) return [];
  try {
    return (JSON.parse(a.quota_windows) as QuotaWindowStatus[]).filter((w) => w.resetsAt === undefined || w.resetsAt > now);
  } catch {
    return [];
  }
}

/** Bounded, typed copy of CLI-reported windows (nodes are not trusted to send sane values). */
function sanitizeWindows(raw: unknown): QuotaWindowStatus[] {
  if (!Array.isArray(raw)) return [];
  const now = Date.now();
  return raw.slice(0, 8).flatMap((w: any) => {
    const name = String(w?.name ?? '');
    // Must be a real number: JSON turns NaN into null and Number(null) is 0, which would unblock.
    const utilization = w?.utilization;
    if (!/^[a-z0-9_]{1,32}$/i.test(name) || typeof utilization !== 'number' || !Number.isFinite(utilization)) return [];
    const resetsAt = Number(w?.resetsAt);
    return [{
      name,
      utilization: Math.min(Math.max(utilization, 0), 2),
      resetsAt: Number.isFinite(resetsAt) && resetsAt > now - 86_400_000 && resetsAt < now + 40 * 86_400_000 ? resetsAt : undefined,
      status: String(w?.status ?? 'unknown').slice(0, 24),
    }];
  });
}

function normalizePolicy(mode: ExecutionMode, p: Partial<QuotaPolicy> | undefined): QuotaPolicy {
  const windows = Array.isArray(p?.windows)
    ? p!.windows.filter((w) => typeof w?.name === 'string' && Number(w?.durationMs) > 0)
        .map((w) => ({ name: w.name, durationMs: Number(w.durationMs), ...(w.maxRequests ? { maxRequests: Number(w.maxRequests) } : {}) }))
    : [];
  const pause = p?.pauseAtUtilization === undefined ? 0.95 : Number(p.pauseAtUtilization);
  if (!Number.isFinite(pause) || pause < 0.5 || pause > 1) throw new ToolError('policy_violation', 'pauseAtUtilization must be between 0.5 and 1.');
  const policy: QuotaPolicy = {
    windows,
    pauseAtUtilization: pause,
    fallbackCooldownMs: Number(p?.fallbackCooldownMs) > 0 ? Number(p!.fallbackCooldownMs) : 15 * 60_000,
    maxConcurrentSessions: Number(p?.maxConcurrentSessions) > 0 ? Number(p!.maxConcurrentSessions) : mode === 'node_subscription' ? 2 : 8,
  };
  if (mode === 'node_subscription' && policy.maxConcurrentSessions > SUBSCRIPTION_MAX_CONCURRENCY) {
    throw new ToolError('policy_violation', `Subscription accounts are capped at ${SUBSCRIPTION_MAX_CONCURRENCY} concurrent sessions.`);
  }
  if (mode === 'hub_api') {
    if (p?.budgetUsd !== undefined) policy.budgetUsd = Number(p.budgetUsd);
    if (p?.priceUsdPerMTok) policy.priceUsdPerMTok = { input: Number(p.priceUsdPerMTok.input), output: Number(p.priceUsdPerMTok.output) };
  } else if (p?.budgetUsd !== undefined) {
    throw new ToolError('policy_violation', 'Budgets apply to hub_api accounts; subscriptions have provider-side limits.');
  }
  return policy;
}

function validateSpec(raw: Partial<SessionSpec> | undefined): SessionSpec {
  if (!raw || typeof raw !== 'object') throw new ToolError('invalid_spec');
  const { agent, workspace, prompt } = raw;
  if (typeof agent !== 'string' || !agent) throw new ToolError('invalid_spec', 'agent required');
  // Absolute path on the node, or a relative one (resolved by the node inside its workspace root).
  const relOk = typeof workspace === 'string' && /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(workspace) && !workspace.split('/').includes('..');
  if (typeof workspace !== 'string' || (!workspace.startsWith('/') && !relOk)) throw new ToolError('invalid_spec', 'workspace must be absolute or a safe relative path');
  if (typeof prompt !== 'string' || !prompt) throw new ToolError('invalid_spec', 'prompt required');
  const spec: SessionSpec = { agent, workspace, prompt };
  if (raw.model !== undefined) spec.model = String(raw.model);
  if (raw.steps !== undefined) {
    if (!Number.isInteger(raw.steps) || raw.steps < 1 || raw.steps > 10_000) throw new ToolError('invalid_spec', 'steps out of range');
    spec.steps = raw.steps;
  }
  if (raw.stepDelayMs !== undefined) spec.stepDelayMs = Math.min(Math.max(Number(raw.stepDelayMs) || 0, 0), 60_000);
  if (raw.interactive !== undefined) spec.interactive = raw.interactive === true;
  if (prompt.length > 64_000) throw new ToolError('invalid_spec', 'prompt too long');
  return spec;
}

/** Validate an artifact event; inline content must match the reported sha256 and size. */
function sanitizeArtifact(d: Record<string, unknown>): { path: string; size: number; sha256: string; content: string | null } | null {
  const p = typeof d.path === 'string' ? d.path : '';
  const sha = typeof d.sha256 === 'string' ? d.sha256 : '';
  const size = Number(d.size);
  if (!p || p.length > 512 || p.includes('\0') || p.startsWith('/') || p.split('/').includes('..')) return null;
  if (!/^[0-9a-f]{64}$/.test(sha) || !Number.isInteger(size) || size < 0) return null;
  let content: string | null = null;
  if (typeof d.content === 'string') {
    if (d.content.length > 360_000) return null; // > ~256 KB decoded
    const bytes = Buffer.from(d.content, 'base64');
    if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== sha) return null;
    content = d.content;
  }
  return { path: p, size, sha256: sha, content };
}

function toInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function quota429(res: http.ServerResponse, resetAt: number | null, reason: string): void {
  const headers: Record<string, string> = {};
  if (resetAt !== null) {
    headers['retry-after'] = String(Math.max(0, Math.ceil((resetAt - Date.now()) / 1000)));
    headers['x-fleet-quota-reset'] = new Date(resetAt).toISOString();
  }
  sendJson(res, 429, { type: 'error', error: { type: 'rate_limit_error', message: `fleet quota: ${reason}` } }, headers);
}

/** Usage from a Messages API response: JSON body or SSE stream (message_start / message_delta). */
export function extractUsage(contentType: string, body: string): { input: number; output: number } {
  if (contentType.includes('application/json')) {
    try {
      const j = JSON.parse(body);
      return { input: toInt(j?.usage?.input_tokens), output: toInt(j?.usage?.output_tokens) };
    } catch {
      return { input: 0, output: 0 };
    }
  }
  let input = 0;
  let output = 0;
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const ev = JSON.parse(line.slice(5).trim());
      if (ev.type === 'message_start') input = toInt(ev.message?.usage?.input_tokens);
      if (ev.type === 'message_delta' && ev.usage?.output_tokens !== undefined) output = toInt(ev.usage.output_tokens);
    } catch {
      /* ignore keep-alives / partial lines */
    }
  }
  return { input, output };
}

/** O2b: shape of task inputs; each must reference a task listed in dependsOn. */
function validateInputs(raw: unknown, deps: { id: string }[], find: (ref: string) => { id: string } | undefined): TaskInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > TASK_LIMITS.inputs) throw new ToolError('invalid_spec', `inputs must list at most ${TASK_LIMITS.inputs} entries`);
  return raw.map((x: any) => {
    const from = typeof x?.fromTask === 'string' ? find(x.fromTask) : undefined;
    if (!from || !deps.some((d) => d.id === from.id)) throw new ToolError('invalid_spec', 'inputs.fromTask must be a task listed in dependsOn');
    const out: TaskInput = { fromTask: from.id };
    if (x.paths !== undefined) {
      if (!Array.isArray(x.paths) || x.paths.length > 100) throw new ToolError('invalid_spec', 'inputs.paths must be a list');
      out.paths = x.paths.map((p: unknown) => {
        const bare = typeof p === 'string' && p.endsWith('/') ? p.slice(0, -1) : p;
        if (!safeRelPath(bare)) throw new ToolError('invalid_spec', `bad input path: ${String(p).slice(0, 80)}`);
        return p as string;
      });
    }
    if (x.as !== undefined) {
      if (!safeRelPath(x.as, 200)) throw new ToolError('invalid_spec', `bad input destination: ${String(x.as).slice(0, 80)}`);
      out.as = x.as;
    }
    return out;
  });
}

/** O5: up to 10 options, each { id, label, description? }. */
function validateOptions(raw: unknown): { id: string; label: string; description?: string }[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 10) throw new ToolError('invalid_spec', 'options must list at most 10 choices');
  const seen = new Set<string>();
  return raw.map((o: any) => {
    if (typeof o?.id !== 'string' || !/^[a-z0-9_-]{1,32}$/.test(o.id) || seen.has(o.id)) throw new ToolError('invalid_spec', 'each option needs a unique id ([a-z0-9_-]{1,32})');
    if (typeof o.label !== 'string' || !o.label.trim() || o.label.length > 200) throw new ToolError('invalid_spec', 'each option needs a label (≤200)');
    if (o.description !== undefined && (typeof o.description !== 'string' || o.description.length > 500)) throw new ToolError('invalid_spec', 'option description ≤500');
    seen.add(o.id);
    return { id: o.id, label: o.label.trim(), ...(o.description ? { description: o.description } : {}) };
  });
}

/** O8a: does a node's LOCAL allowlist cover the repo with enough access for the publish mode? */
function nodeAllowsRepo(caps: NodeCapabilities, repo: string, publish: 'none' | 'branch'): boolean {
  return (caps.git?.repos ?? []).some((r) => r.repo === repo && (publish === 'none' || r.access === 'push-fleet'));
}

/** O8a: a list of canonical repo ids (≤ 20), or undefined when absent. */
function validateRepoList(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw) || raw.length > 20) throw new ToolError('invalid_spec', 'allowedRepos must list at most 20 repos');
  return [...new Set(raw.map((r) => {
    const repo = normalizeRepo(r);
    if (!repo) throw new ToolError('invalid_spec', `bad repo: ${String(r).slice(0, 80)} (expected github.com/<owner>/<name>)`);
    return repo;
  }))];
}

/** O8a: the task's Git request. The branch is not accepted from the caller (the Hub builds it). */
function validateGitSpec(raw: unknown): TaskGitSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ToolError('invalid_spec', 'git must be an object');
  const g = raw as Record<string, unknown>;
  const unknown = Object.keys(g).filter((k) => !['repo', 'baseRef', 'publish'].includes(k));
  if (unknown.length) throw new ToolError('invalid_spec', `git.${unknown[0]!.slice(0, 40)} is not accepted (the Hub builds the branch)`);
  const repo = normalizeRepo(g.repo);
  if (!repo) throw new ToolError('invalid_spec', 'git.repo must be github.com/<owner>/<name>');
  if (!isValidBaseRef(g.baseRef)) throw new ToolError('invalid_spec', 'git.baseRef must be a branch name or a full commit SHA');
  const publish = g.publish === undefined ? 'none' : g.publish;
  if (publish !== 'none' && publish !== 'branch') throw new ToolError('invalid_spec', 'git.publish must be none or branch');
  return { repo, baseRef: g.baseRef as string, publish };
}
