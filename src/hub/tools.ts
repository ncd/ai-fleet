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
    // ── O2: jobs and tasks (logical work; each attempt runs as a session on a node) ──
    {
      name: 'orchestrate',
      description: 'Owner only. Start an orchestrated job: an existing AI CLI (Claude Code) runs as the job\u2019s orchestrator on an AI-capable node and plans and dispatches the work through the Fleet MCP with a job-scoped token. maxTasks / allowedNodeIds / allowedAccountIds bound what it may do.',
      inputSchema: obj({
        goal: { type: 'string' }, title: { type: 'string' }, agent: { type: 'string' }, model: { type: 'string' }, accountId: id, nodeId: id,
        maxTasks: { type: 'integer' }, allowedNodeIds: { type: 'array', items: id }, allowedAccountIds: { type: 'array', items: id },
        maxHandovers: { type: 'integer' }, allowedRepos: { type: 'array', items: { type: 'string' } },
      }, ['goal']),
      handler: (a, ctx) => hub.orchestrate(ctx, a),
    },
    {
      name: 'job_create',
      description: 'Owner only. Create a job: the container and authorization scope for the tasks of one orchestration. allowedRepos (github.com/<owner>/<name>) is the owner grant for Git tasks; without it the job has no Git.',
      inputSchema: obj({ title: { type: 'string' }, allowedRepos: { type: 'array', items: { type: 'string' } } }, ['title']),
      handler: (a, ctx) => hub.createJob(ctx, a),
    },
    {
      name: 'job_get',
      description: 'A job with its task counts by status.',
      inputSchema: obj({ jobId: id }, ['jobId']),
      handler: (a, ctx) => hub.getJob(ctx, a),
    },
    {
      name: 'job_list',
      description: 'Jobs in your tenant, optionally filtered by status (open | closed | cancelled).',
      inputSchema: obj({ status: { type: 'string' } }),
      handler: (a, ctx) => hub.listJobs(ctx, a),
    },
    {
      name: 'job_cancel',
      description: 'Owner only. Cancel every unfinished task of a job and close it.',
      inputSchema: obj({ jobId: id }, ['jobId']),
      handler: (a, ctx) => hub.cancelJob(ctx, a),
    },
    {
      name: 'job_close',
      description: 'Owner only. Close a job: no new tasks (running ones finish); revokes its orchestrator tokens.',
      inputSchema: obj({ jobId: id }, ['jobId']),
      handler: (a, ctx) => hub.closeJob(ctx, a),
    },
    {
      name: 'task_create',
      description: 'Owner only. Create a task in a job. kind=execution runs real processes with no AI (script-runner) on the built-in local account; kind=reasoning needs an AI driver and an available AI account and waits ("no AI-capable node") until one exists. requires matches the capability registry: tools ("python3>=3.10"), labels, os, arch. nodeId pins a node.',
      inputSchema: obj({
        jobId: id, key: { type: 'string' }, title: { type: 'string' }, kind: { type: 'string', enum: ['execution', 'reasoning'] },
        spec: { type: 'object' }, requires: { type: 'object' }, dependsOn: { type: 'array', items: { type: 'string' } },
        inputs: { type: 'array', items: { type: 'object' } }, nodeId: id, accountId: id, maxAttempts: { type: 'integer' },
        git: obj({ repo: { type: 'string' }, baseRef: { type: 'string' }, publish: { type: 'string', enum: ['none', 'branch'] } }, ['repo', 'baseRef']),
      }, ['jobId', 'title', 'kind', 'spec']),
      handler: (a, ctx) => hub.createTask(ctx, a),
    },
    {
      name: 'task_get',
      description: 'A task with its status, wait reason and current attempt (session).',
      inputSchema: obj({ taskId: id }, ['taskId']),
      handler: (a, ctx) => hub.getTask(ctx, a),
    },
    {
      name: 'task_list',
      description: 'Tasks of a job, optionally filtered by status (blocked | queued | running | completed | failed | cancelled).',
      inputSchema: obj({ jobId: id, status: { type: 'string' } }, ['jobId']),
      handler: (a, ctx) => hub.listTasks(ctx, a),
    },
    {
      name: 'task_wait',
      description: 'Long-poll until any or all of the given tasks finish (timeoutMs ≤ 30000). Returns finished tasks and the pending ones with their wait reasons.',
      inputSchema: obj({ taskIds: { type: 'array', items: { type: 'string' } }, mode: { type: 'string', enum: ['any', 'all'] }, timeoutMs: { type: 'integer' } }, ['taskIds']),
      handler: (a, ctx) => hub.waitTasks(ctx, a),
    },
    {
      name: 'task_result',
      description: 'Result of a task: status, summary, error, attempts and its artifacts (metadata; fetch content with session_artifacts).',
      inputSchema: obj({ taskId: id }, ['taskId']),
      handler: (a, ctx) => hub.taskResult(ctx, a),
    },
    {
      name: 'task_artifact',
      description: 'Content (base64) of one artifact produced by a task.',
      inputSchema: obj({ taskId: id, artifactId: { type: 'integer' } }, ['taskId', 'artifactId']),
      handler: (a, ctx) => hub.taskArtifact(ctx, a),
    },
    {
      name: 'task_send',
      description: 'Send an instruction to the current attempt of an interactive task.',
      inputSchema: obj({ taskId: id, text: { type: 'string' } }, ['taskId', 'text']),
      handler: (a, ctx) => hub.sendTask(ctx, a),
    },
    {
      name: 'task_cancel',
      description: 'Owner only. Cancel a task (and its running attempt).',
      inputSchema: obj({ taskId: id }, ['taskId']),
      handler: (a, ctx) => hub.cancelTask(ctx, a),
    },
    {
      name: 'task_retry',
      description: 'Owner only. Start a new attempt of a failed task. Refused while a lost attempt may still run on its node, unless force is true (audited).',
      inputSchema: obj({ taskId: id, force: { type: 'boolean' } }, ['taskId']),
      handler: (a, ctx) => hub.retryTask(ctx, a),
    },
    {
      name: 'orchestrator_checkpoint',
      description: 'Save your plan state (what is done, what is next; ≤16000 chars). If your node fails, the next orchestrator starts from it.',
      inputSchema: obj({ jobId: id, state: { type: 'string' } }, ['jobId', 'state']),
      handler: (a, ctx) => hub.saveCheckpoint(ctx, a),
    },
    // ── O5: human decisions and reports ──
    {
      name: 'approval_request',
      description: 'Ask the owner a question (they answer in the PWA inbox). Offer up to 10 options ({id, label, description?}); multiSelect allows several; allowText (default true) allows a free-text reply. Then call approval_wait.',
      inputSchema: obj({
        jobId: id, taskId: id, question: { type: 'string' }, options: { type: 'array', items: { type: 'object' } },
        multiSelect: { type: 'boolean' }, allowText: { type: 'boolean' }, expiresInMs: { type: 'integer' },
      }, ['jobId', 'question']),
      handler: (a, ctx) => hub.requestApproval(ctx, a),
    },
    {
      name: 'approval_wait',
      description: 'Long-poll (timeoutMs ≤ 30000) until an approval is answered, cancelled or expired. Returns the answer: { choices: [ids], text }.',
      inputSchema: obj({ approvalId: id, timeoutMs: { type: 'integer' } }, ['approvalId']),
      handler: (a, ctx) => hub.waitApproval(ctx, a),
    },
    {
      name: 'approval_list',
      description: 'Approvals, optionally for one job and/or by status (pending | answered | cancelled | expired).',
      inputSchema: obj({ jobId: id, status: { type: 'string' } }),
      handler: (a, ctx) => hub.listApprovals(ctx, a),
    },
    {
      name: 'approval_answer',
      description: 'Owner only. Answer a pending approval with option ids (choices) and/or free text.',
      inputSchema: obj({ approvalId: id, choices: { type: 'array', items: { type: 'string' } }, text: { type: 'string' } }, ['approvalId']),
      handler: (a, ctx) => hub.answerApproval(ctx, a),
    },
    {
      name: 'task_git_details',
      description: 'Owner only. Diff statistics and CI check runs of a Git task\'s verified head, read from GitHub (O8g).',
      inputSchema: obj({ taskId: id }, ['taskId']),
      handler: (a, ctx) => hub.gitDetails(ctx, a),
    },
    {
      name: 'report_publish',
      description: 'Publish an interim or final report (markdown, ≤64 KB) for the owner.',
      inputSchema: obj({ jobId: id, taskId: id, kind: { type: 'string', enum: ['interim', 'final'] }, title: { type: 'string' }, body: { type: 'string' } }, ['jobId', 'title', 'body']),
      handler: (a, ctx) => hub.publishReport(ctx, a),
    },
    {
      name: 'report_list',
      description: 'Reports, newest first, for one job (or all jobs for the owner).',
      inputSchema: obj({ jobId: id, limit: { type: 'integer' } }),
      handler: (a, ctx) => hub.listReports(ctx, a),
    },
  ];
}
