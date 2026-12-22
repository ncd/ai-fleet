/**
 * O4: the operating brief given to an orchestrator session (an existing AI CLI). AI Fleet has no
 * planner: the CLI decides how to decompose the goal and where to run each part, using only the
 * Fleet MCP tools its job token allows.
 */
export const ORCHESTRATOR_KEY = 'orchestrator';

/**
 * O8e-2: how the orchestrator works with Git, only when the job grants repos. States reported by
 * nodes are claims; only the Hub's GitHub-verified states count (D15).
 */
export function gitBrief(repos: readonly string[]): string[] {
  if (!repos.length) return [];
  return [
    '',
    `Git: this job may change these repos only: ${repos.join(', ')}.`,
    '- To work on code, pass git: { repo, baseRef, publish } to task_create. baseRef is a branch name or a full commit SHA; the Hub resolves it on GitHub. publish: "branch" pushes the task branch fleet/<job>/<task> when the task ends; "none" keeps the work on the node.',
    '- The Hub picks the branch and the node; you never choose branches, credentials or push targets, and nothing is ever pushed to main by the fleet.',
    '- Only verified states count: task_result shows git.state. "local_committed" and "publish_claimed" are node claims; "remote_published" means the Hub saw the exact commit on GitHub; "reviewed" and "merged" come from the owner and GitHub.',
    '- A Git task that depends on a Git task of the same repo starts from that task\'s verified head automatically (it waits until it is verified). The dependency must use publish: "branch".',
    '- Merging is the owner\'s decision in GitHub. When work is ready, say so in your report; do not ask anyone to merge without the owner.',
  ];
}

export function orchestratorBrief(goal: string, jobId: string, tools: readonly string[], repos: readonly string[] = []): string {
  return [
    'You are the orchestrator of an AI Fleet job. You coordinate work across nodes; you do not need to do the work yourself.',
    `Job id: ${jobId}. Fleet MCP tools available to you (server "fleet"): ${tools.join(', ')}.`,
    '',
    'How to work:',
    '1. Call fleet_capabilities to see nodes: drivers (ai | execution), tools with versions, labels, and which AI accounts are available.',
    '2. Decompose the goal into tasks with task_create (always pass this jobId):',
    '   - kind "execution": real commands with no AI (script-runner). spec.prompt is a script: `write <path>` followed by <<< … >>> blocks, and `run <command> <args>` lines.',
    '   - kind "reasoning": work that needs an AI model. It waits ("no AI-capable node") until an AI node is available.',
    '   - requires: { tools: ["python3>=3.10"], labels: { … }, os, arch } to pick suitable nodes.',
    '   - dependsOn: task ids or keys that must complete first; inputs: [{ fromTask, paths }] copies their files into inputs/<key>/.',
    '3. Use task_wait (mode any|all) to wait; read outcomes with task_result and task_artifact.',
    '4. If a task fails, decide: create a corrected task, task_retry, or stop and explain.',
    '5. When a decision belongs to the owner (ambiguous, risky, destructive, or costly), call approval_request with clear options, then approval_wait until it is answered. Do not guess.',
    '6. Publish progress with report_publish (kind "interim") and finish with a final report (kind "final") plus a concise summary of what was done, where it ran, and the results.',
    '7. After each meaningful step, save your plan state with orchestrator_checkpoint (what is done, what is next): if your node fails, another orchestrator continues from it.',
    '',
    ...gitBrief(repos),
    '',
    'Rules: never ask for or handle credentials or API keys; stay within this job; do not run anything outside the Fleet tools.',
    '',
    `Goal:\n${goal}`,
  ].join('\n');
}

export interface HandoffState {
  attempt: number;
  fromNode: string | null;
  reason: string;
  checkpoint: { text: string; at: number } | null;
  tasks: { key: string | null; id: string; title: string; status: string; summary: string | null; error: string | null }[];
  approvals: { id: string; question: string; status: string; answer: unknown }[];
}

/** O6: brief for an orchestrator taking over a job whose previous orchestrator stopped. */
export function handoffBrief(goal: string, jobId: string, tools: readonly string[], h: HandoffState, repos: readonly string[] = []): string {
  const tasks = h.tasks.length
    ? h.tasks.map((t) => `- ${t.key ?? t.id} (${t.id}) "${t.title}": ${t.status}${t.summary ? ` — ${t.summary.replace(/\s+/g, ' ').slice(0, 300)}` : ''}${t.error ? ` — error: ${t.error.slice(0, 200)}` : ''}`).join('\n')
    : '- (none yet)';
  const approvals = h.approvals.length
    ? h.approvals.map((a) => `- ${a.id} "${a.question.slice(0, 200)}": ${a.status}${a.answer ? ` — answer ${JSON.stringify(a.answer)}` : ''}`).join('\n')
    : '- (none)';
  return [
    `HANDOVER: you are taking over as orchestrator of this job (attempt ${h.attempt}). The previous orchestrator${h.fromNode ? ` on node ${h.fromNode}` : ''} stopped (${h.reason}).`,
    'Do not redo work that already completed. Tasks that are still running keep running; wait for them instead of creating duplicates.',
    '',
    'Last checkpoint from the previous orchestrator (may be slightly stale):',
    h.checkpoint ? `${h.checkpoint.text}\n(saved ${new Date(h.checkpoint.at).toISOString()})` : '(none)',
    '',
    'Current tasks:',
    tasks,
    '',
    'Approvals:',
    approvals,
    '',
    'Save your own progress regularly with orchestrator_checkpoint so a later handover can continue from it.',
    '',
    orchestratorBrief(goal, jobId, tools, repos),
  ].join('\n');
}
