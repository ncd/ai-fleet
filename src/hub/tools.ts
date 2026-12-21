import type { McpTool } from '../shared/mcp.ts';
import type { Hub, HubCtx } from './hub.ts';

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const id = { type: 'string' };

/**
 * Fleet-level MCP tools. The Hub provides infrastructure only; the orchestrating AI
 * (running on any eligible node) decides what to do with these.
 */
export function buildHubTools(hub: Hub): McpTool<HubCtx>[] {
  return [
    {
      name: 'fleet_nodes_list',
      description: 'List nodes in your tenant with online state, capabilities and current load.',
      inputSchema: obj({}),
      handler: (_a, ctx) => hub.listNodes(ctx),
    },
    {
      name: 'fleet_capabilities',
      description: 'Capability registry: per node its drivers (ai | execution), probed tools with versions, resources and labels, declared permissions, and which AI accounts are available there now. Use it to decide where work can run.',
      inputSchema: obj({ nodeId: id }),
      handler: (a: { nodeId?: string }, ctx) => hub.capabilities(ctx, a),
    },
    {
      name: 'fleet_enrollment_code_create',
      description: 'Owner only. Create a single-use, 15-minute code to enroll a new node.',
      inputSchema: obj({}),
      handler: (_a, ctx) => hub.createEnrollmentCode(ctx),
    },
    {
      name: 'accounts_list',
      description: 'List provider accounts with execution mode, quota state (per account, not per node) and spend.',
      inputSchema: obj({}),
      handler: (_a, ctx) => hub.listAccounts(ctx),
    },
    {
      name: 'account_register',
      description:
        'Owner only. Register a provider account. node_subscription: personal, credential stays on nodes (no secret). ' +
        'hub_api: tenant-shared API credential stored encrypted in the Hub (write-only).',
      inputSchema: obj(
        {
          provider: { type: 'string' },
          mode: { enum: ['node_subscription', 'hub_api'] },
          label: { type: 'string' },
          secret: { type: 'string', description: 'hub_api only. Never returned.' },
          policy: { type: 'object', description: 'QuotaPolicy: windows[], fallbackCooldownMs, maxConcurrentSessions, budgetUsd, priceUsdPerMTok' },
        },
        ['provider', 'mode', 'label'],
      ),
      handler: (a, ctx) => hub.registerAccount(ctx, a),
    },
    {
      name: 'account_bind_node',
      description: 'Owner only. Declare that a node_subscription account is logged in on a node under a local reference.',
      inputSchema: obj({ accountId: id, nodeId: id, localRef: { type: 'string' } }, ['accountId', 'nodeId', 'localRef']),
      handler: (a, ctx) => hub.bindAccount(ctx, a),
    },
    {
      name: 'account_quota_reset',
      description: 'Owner only. Manually mark an account available (e.g. after raising a budget).',
      inputSchema: obj({ accountId: id }, ['accountId']),
      handler: (a, ctx) => hub.resetQuota(ctx, a),
    },
    {
      name: 'session_create',
      description: 'Queue an AI session on an account. The Hub places it on an eligible node; it never switches accounts.',
      inputSchema: obj(
        {
          accountId: id,
          spec: obj(
            {
              agent: { type: 'string' },
              workspace: { type: 'string' },
              prompt: { type: 'string' },
              model: { type: 'string' },
              steps: { type: 'integer' },
              stepDelayMs: { type: 'integer' },
              interactive: { type: 'boolean', description: 'Wait for instructions after each turn (awaiting_input).' },
            },
            ['agent', 'workspace', 'prompt'],
          ),
          nodeId: { type: 'string', description: 'Optional: pin the session to this node.' },
        },
        ['accountId', 'spec'],
      ),
      handler: (a, ctx) => hub.createSession(ctx, a),
    },
    {
      name: 'session_get',
      description: 'Get a session with its state, phase (QUEUED/IN_PROGRESS/PAUSED/…) and latest progress.',
      inputSchema: obj({ sessionId: id }, ['sessionId']),
      handler: (a, ctx) => hub.getSession(ctx, a),
    },
    {
      name: 'session_list',
      description: 'List sessions in your tenant, optionally filtered by state.',
      inputSchema: obj({ state: { type: 'string' } }),
      handler: (a, ctx) => hub.listSessions(ctx, a),
    },
    {
      name: 'session_events',
      description: 'Read live session events after a cursor. Set waitMs (≤25000) to long-poll for interim progress.',
      inputSchema: obj({ sessionId: id, after: { type: 'integer' }, limit: { type: 'integer' }, waitMs: { type: 'integer' } }, ['sessionId']),
      handler: (a, ctx) => hub.sessionEvents(ctx, a),
    },
    {
      name: 'session_send',
      description: 'Send an instruction to an interactive session. Delivered when it waits for input (queued → sent → delivered → acknowledged).',
      inputSchema: obj({ sessionId: id, text: { type: 'string' } }, ['sessionId', 'text']),
      handler: (a, ctx) => hub.sendInstruction(ctx, a),
    },
    {
      name: 'session_close',
      description: 'Close an interactive session that is waiting for input (or paused).',
      inputSchema: obj({ sessionId: id }, ['sessionId']),
      handler: (a, ctx) => hub.closeSession(ctx, a),
    },
    {
      name: 'session_artifacts',
      description: 'List files produced by a session, or fetch one (base64 content) with artifactId.',
      inputSchema: obj({ sessionId: id, artifactId: { type: 'integer' } }, ['sessionId']),
      handler: (a, ctx) => hub.sessionArtifacts(ctx, a),
    },
    {
      name: 'node_history',
      description: 'Node lifecycle events: enrolled, online, offline (with reason), reconnected, restarted.',
      inputSchema: obj({ nodeId: id, limit: { type: 'integer' } }, ['nodeId']),
      handler: (a, ctx) => hub.nodeHistory(ctx, a),
    },
    {
      name: 'session_pause',
      description: 'Pause a session at its next safe boundary. User pauses are never auto-resumed.',
      inputSchema: obj({ sessionId: id }, ['sessionId']),
      handler: (a, ctx) => hub.pauseSession(ctx, a),
    },
    {
      name: 'session_resume',
      description: 'Resume a paused session (waits for quota/capacity if needed).',
      inputSchema: obj({ sessionId: id }, ['sessionId']),
      handler: (a, ctx) => hub.resumeSession(ctx, a),
    },
    {
      name: 'session_cancel',
      description: 'Cancel a session.',
      inputSchema: obj({ sessionId: id }, ['sessionId']),
      handler: (a, ctx) => hub.cancelSession(ctx, a),
    },
  ];
}
