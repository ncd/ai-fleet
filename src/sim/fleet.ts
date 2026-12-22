import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Hub, type HubOptions } from '../hub/hub.ts';
import { NodeAgent, type AgentOptions, type LocalAccount } from '../agent/agent.ts';
import { ScriptedDriver } from '../agent/drivers/scripted.ts';
import { ScriptRunnerDriver } from '../agent/drivers/script-runner.ts';
import { ClaudeCodeDriver } from '../agent/drivers/claude-code.ts';
import type { LocalPolicy } from '../agent/policy.ts';
import { McpClient } from '../shared/mcp.ts';
import { sleep } from '../shared/http.ts';
import type { ExecutionMode, QuotaPolicy, SessionSpec } from '../shared/types.ts';
import { FakeProvider, type ResetSignal } from './fake-provider.ts';

export const TEST_TIMINGS = {
  hub: { tickMs: 20, nodeTimeoutMs: 400, lostAfterMs: 1500, maxPollWaitMs: 150 },
  agent: { pollWaitMs: 100, retryMs: 50, flushMs: 20, publishRetry: { initialMs: 50, maxMs: 400 } },
  driverRetryMs: 50,
};

export interface NodeSetup {
  name: string;
  policy?: Partial<LocalPolicy>;
  /** mode A: whether this node has its own login for the main account (default true). */
  loggedIn?: boolean;
  /** mode A: additional personal logins on this node (localRef → provider-side account key). */
  extraLogins?: Record<string, string>;
  /** V3: give the agent a durable state directory (survives restartAgent). */
  durable?: boolean;
  /** O1: labels advertised for capability-based placement. */
  labels?: Record<string, string>;
  /** O4: also run the real ClaudeCodeDriver with this fake CLI (`node <binArgs…>`); never the real CLI. */
  claudeCode?: string[];
}

export interface FleetOptions {
  mode: ExecutionMode;
  nodes?: NodeSetup[];
  quota?: Partial<QuotaPolicy>;
  provider?: { windowMs?: number; maxRequests?: number; resetSignal?: ResetSignal };
  /** Enroll these nodes but don't start their agent (e.g. to run it in a child process). */
  deferStart?: string[];
  /** Override Hub timings for one test (defaults: TEST_TIMINGS.hub). */
  hub?: Partial<typeof TEST_TIMINGS.hub>;
}

export class Fleet {
  mode: ExecutionMode;
  provider = new FakeProvider();
  hub!: Hub;
  hubUrl = '';
  owner!: McpClient;
  ownerToken = '';
  tenantId = '';
  userId = '';
  accountId = '';
  /** Provider-side account key; quota at the provider is tracked per this key. */
  providerAccount = 'acct-main';
  apiKey = '';
  agents = new Map<string, NodeAgent>();
  /** Constructor options per node, so a node can be restarted (or run in another process). */
  agentOptions = new Map<string, AgentOptions>();
  nodeIds = new Map<string, string>();
  /** Human steps needed to get this fleet working (for the A/B setup-complexity comparison). */
  setupSteps: string[] = [];
  readonly dir: string;
  readonly workspaceRoot: string;
  private hubPort = 0;
  private hubOpts!: HubOptions;

  constructor(mode: ExecutionMode) {
    this.mode = mode;
    this.dir = mkdtempSync(path.join(tmpdir(), 'ai-fleet-'));
    this.workspaceRoot = path.join(this.dir, 'ws');
  }

  get dbPath(): string {
    return path.join(this.dir, 'hub.db');
  }

  spec(overrides: Partial<SessionSpec> = {}): SessionSpec {
    return { agent: 'scripted', workspace: path.join(this.workspaceRoot, 'repo'), prompt: 'do the thing', steps: 3, ...overrides };
  }

  async startHub(): Promise<void> {
    this.hub = new Hub({ ...this.hubOpts, port: this.hubPort });
    // Sim only: the D23 live check behind publish permits (O8C-4) is open unless a test sets its own
    // (tests of D23 and GitHub wire a real RulesetMonitor or a closed stub). A real Hub has no default.
    this.hub.setGitPublishVerifier(async () => null);
    this.hubUrl = await this.hub.start();
    this.hubPort = Number(new URL(this.hubUrl).port);
  }

  async stopHub(): Promise<void> {
    await this.hub.stop();
  }

  /** Stop the Hub process, keep its database, start a new process on the same port. */
  async restartHub(downMs = 0): Promise<void> {
    await this.stopHub();
    if (downMs) await sleep(downMs);
    await this.startHub();
  }

  stateDir(name: string): string {
    return path.join(this.dir, `state-${name}`);
  }

  /** Restart a node's agent with the same token and state directory (crash = like kill -9). */
  async restartAgent(name: string, { crash = false, downMs = 0 } = {}): Promise<NodeAgent> {
    const old = this.agents.get(name)!;
    if (crash) await old.crash();
    else await old.stop();
    if (downMs) await sleep(downMs);
    const agent = new NodeAgent(this.agentOptions.get(name)!);
    await agent.start();
    this.agents.set(name, agent);
    return agent;
  }

  /** Start a new agent process for a node whose previous agent is already stopped. */
  async startAgent(name: string): Promise<NodeAgent> {
    const agent = new NodeAgent(this.agentOptions.get(name)!);
    await agent.start();
    this.agents.set(name, agent);
    return agent;
  }

  async addNode(n: NodeSetup, { start = true } = {}): Promise<NodeAgent | null> {
    const { code } = await this.owner.call<{ code: string }>('fleet_enrollment_code_create');
    const { nodeId, token } = await NodeAgent.enroll(this.hubUrl, code, n.name);
    this.setupSteps.push(`${n.name}: install + enroll agent`);
    // Every node can run non-AI scripts: a credential-free "local-runner" login reference.
    const localAccounts: Record<string, LocalAccount> = { 'local-runner': { provider: 'local' } };
    if (this.mode === 'node_subscription' && n.loggedIn !== false) {
      // The owner logs in on this machine; the resulting credential exists only on this node.
      const credential = `sub-${n.name}-${randomBytes(8).toString('hex')}`;
      this.provider.addCredential(credential, this.providerAccount);
      localAccounts['claude-main'] = { provider: 'anthropic', baseUrl: this.provider.url, token: credential };
      this.setupSteps.push(`${n.name}: interactive provider login by the account owner`);
    }
    for (const [localRef, providerAccount] of Object.entries(n.extraLogins ?? {})) {
      const credential = `sub-${n.name}-${localRef}-${randomBytes(8).toString('hex')}`;
      this.provider.addCredential(credential, providerAccount);
      localAccounts[localRef] = { provider: 'anthropic', baseUrl: this.provider.url, token: credential };
    }
    const opts: AgentOptions = {
      hubUrl: this.hubUrl,
      token,
      name: n.name,
      drivers: {
        scripted: new ScriptedDriver({ retryMs: TEST_TIMINGS.driverRetryMs }),
        'script-runner': new ScriptRunnerDriver({ allowedCommands: ['python3'], runTimeoutMs: 10_000 }),
        ...(n.claudeCode ? { 'claude-code': new ClaudeCodeDriver({ bin: process.execPath, binArgs: n.claudeCode }) } : {}),
      },
      localAccounts,
      policy: {
        allowedModes: [this.mode],
        agents: ['scripted', 'script-runner', ...(n.claudeCode ? ['claude-code'] : [])],
        commands: ['python3'],
        workspaceRoots: [this.workspaceRoot],
        maxConcurrency: 2,
        ...n.policy,
      },
      ...(n.durable ? { stateDir: this.stateDir(n.name) } : {}),
      ...(n.labels ? { labels: n.labels } : {}),
      ...TEST_TIMINGS.agent,
    };
    // Simulated nodes never reach a real Git host: every repo needs a loopback remote override (A-2, A-3).
    for (const r of opts.policy.git?.repos ?? []) {
      let host = '';
      try {
        host = r.remote ? new URL(r.remote).hostname : '';
      } catch { /* scp-like or invalid: refused below */ }
      if (host !== '127.0.0.1' && host !== 'localhost') {
        throw new Error(`sim node ${n.name}: policy.git.repos entry ${r.repo} needs a loopback remote (tests must not reach a real Git host)`);
      }
    }
    this.agentOptions.set(n.name, opts);
    this.nodeIds.set(n.name, nodeId);
    let agent: NodeAgent | null = null;
    if (start) {
      agent = new NodeAgent(opts);
      await agent.start();
      this.agents.set(n.name, agent);
    }
    if (this.mode === 'node_subscription' && n.loggedIn !== false && this.accountId) {
      await this.owner.call('account_bind_node', { accountId: this.accountId, nodeId, localRef: 'claude-main' });
      this.setupSteps.push(`${n.name}: bind account to node`);
    }
    return agent;
  }

  /** The tenant's built-in "Local execution (no AI)" account (no credential, no binding needed). */
  async addLocalRunnerAccount(): Promise<string> {
    const acc = (await this.owner.call<any[]>('accounts_list')).find((a) => a.provider === 'local' && a.scope === 'tenant');
    if (!acc) throw new Error('built-in local account missing');
    return acc.id;
  }

  agent(name: string): NodeAgent {
    return this.agents.get(name)!;
  }

  async waitFor<T>(fn: () => T | Promise<T>, what: string, timeoutMs = 10_000): Promise<NonNullable<T>> {
    const start = Date.now();
    for (;;) {
      const v = await fn();
      if (v) return v as NonNullable<T>;
      if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for: ${what}`);
      await sleep(15);
    }
  }

  async session(id: string): Promise<any> {
    return this.owner.call('session_get', { sessionId: id });
  }

  async waitState(id: string, states: string | string[], timeoutMs = 10_000): Promise<any> {
    const want = Array.isArray(states) ? states : [states];
    return this.waitFor(async () => {
      const s = await this.session(id);
      return want.includes(s.state) ? s : null;
    }, `session ${id.slice(0, 8)} → ${want.join('|')}`, timeoutMs);
  }

  async events(id: string): Promise<any[]> {
    const r = await this.owner.call('session_events', { sessionId: id, limit: 1000 });
    return r.events;
  }

  hubDbContains(needle: string): boolean {
    const files = [this.dbPath, `${this.dbPath}-wal`].filter(existsSync);
    return files.some((f) => readFileSync(f).includes(Buffer.from(needle)));
  }

  async teardown(): Promise<void> {
    for (const a of this.agents.values()) await a.stop().catch(() => {});
    await this.hub.stop().catch(() => {});
    await this.provider.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }

  static async create(o: FleetOptions): Promise<Fleet> {
    // Mode B is a dormant extension: only the extension suite (npm run test:ext) may build one.
    if (o.mode === 'hub_api' && process.env.FLEET_EXT_HUB_API !== '1') {
      throw new Error('hub_api is a disabled extension: run mode B tests with `npm run test:ext` (FLEET_EXT_HUB_API=1)');
    }
    const f = new Fleet(o.mode);
    await f.provider.start();
    f.provider.addAccount(f.providerAccount, {
      windowMs: o.provider?.windowMs ?? 60_000,
      maxRequests: o.provider?.maxRequests ?? 10_000,
      resetSignal: o.provider?.resetSignal,
    });
    f.hubOpts = {
      dbPath: f.dbPath,
      masterKey: randomBytes(32),
      upstreams: { anthropic: f.provider.url },
      extHubApi: o.mode === 'hub_api',
      ...TEST_TIMINGS.hub,
      ...o.hub,
    };
    await f.startHub();
    const boot = f.hub.bootstrapTenant('home', 'owner@example.com');
    f.tenantId = boot.tenantId;
    f.userId = boot.userId;
    f.ownerToken = boot.token;
    f.owner = new McpClient(`${f.hubUrl}/mcp`, boot.token);
    f.setupSteps.push('hub: deploy + bootstrap owner');

    const policy = { fallbackCooldownMs: 300, maxConcurrentSessions: 2, ...o.quota };
    if (o.mode === 'node_subscription') {
      const acc = await f.owner.call('account_register', { provider: 'anthropic', mode: 'node_subscription', label: 'Claude Max (owner)', policy });
      f.accountId = acc.id;
      f.setupSteps.push('hub: register subscription account (metadata only)');
    } else {
      f.apiKey = `sk-ant-api-${randomBytes(16).toString('hex')}`;
      f.provider.addCredential(f.apiKey, f.providerAccount);
      const acc = await f.owner.call('account_register', {
        provider: 'anthropic', mode: 'hub_api', label: 'Team API key', secret: f.apiKey,
        policy: { priceUsdPerMTok: { input: 3, output: 15 }, ...policy },
      });
      f.accountId = acc.id;
      f.setupSteps.push('hub: store API key once (encrypted)');
    }
    for (const n of o.nodes ?? [{ name: 'node-1' }]) await f.addNode(n, { start: !o.deferStart?.includes(n.name) });
    await f.waitFor(async () => {
      const nodes = (await f.owner.call<any[]>('fleet_nodes_list')).filter((n) => [...f.agents.keys()].includes(n.name));
      return nodes.length === f.agents.size && nodes.every((n) => n.online && n.capabilities.modes.length > 0);
    }, 'all nodes online');
    return f;
  }
}
