// In-memory store + actions. Actions follow the backend lifecycle (src/hub/hub.ts):
// user pause never auto-resumes, quota pause resumes at reset, sessions never switch accounts.
import { seed } from './mock.js';

const listeners = new Set();
let scheduled = false;

export const state = seed();

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function emit() {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    for (const fn of listeners) fn(state);
  });
}

// ───────── selectors ─────────
export const byId = (list, id) => list.find((x) => x.id === id);
export const node = (id) => byId(state.nodes, id);
export const account = (id) => byId(state.accounts, id);
export const project = (id) => byId(state.projects, id);
export const session = (id) => byId(state.sessions, id);
export const children = (id) => state.sessions.filter((s) => s.parentId === id);
export const pendingApprovals = () => state.approvals.filter((a) => a.status === 'pending');
export const accountAvailable = (a) => !a.windows.some((w) => w.status === 'rejected' || w.util >= 1);

export function log(s, kind, text) {
  s.logs.push({ ts: Date.now(), kind, text });
  s.events++;
}
export function activity(icon, text, href) {
  state.activity.unshift({ ts: Date.now(), icon, text, href });
  state.activity.length = Math.min(state.activity.length, 60);
}
export function toast(text, icon = 'check') {
  const id = Math.random().toString(36).slice(2);
  state.toasts.push({ id, text, icon });
  emit();
  setTimeout(() => {
    state.toasts = state.toasts.filter((t) => t.id !== id);
    emit();
  }, 3200);
}

// ───────── session actions ─────────
export function pauseSession(id) {
  const s = session(id);
  if (!s || !['running', 'assigned', 'resuming', 'awaiting_approval', 'awaiting_answer'].includes(s.state)) return;
  s.desired = 'paused';
  s.state = 'pausing';
  s.transitionAt = Date.now() + 900;
  s.transitionTo = { state: 'paused', pauseReason: 'user' };
  log(s, 'user', 'Pause requested — agent stops at the next safe boundary');
  emit();
}

export function resumeSession(id) {
  const s = session(id);
  if (!s || s.state !== 'paused') return;
  s.desired = 'running';
  const acc = account(s.accountId);
  if (!accountAvailable(acc)) {
    s.pauseReason = 'quota';
    log(s, 'system', `Resume queued: ${acc.label} quota exhausted. It resumes automatically at reset — no account switching.`);
    toast(`${acc.label} is exhausted — resumes at reset`, 'gauge');
  } else if (!node(s.nodeId)?.online) {
    log(s, 'system', 'Resume queued: node offline');
    toast('Node offline — resumes when it reconnects', 'wifiOff');
  } else {
    s.state = 'resuming';
    s.pauseReason = null;
    s.transitionAt = Date.now() + 1400;
    s.transitionTo = { state: 'running' };
    log(s, 'system', `Resuming with --resume ${s.id.slice(2, 10)}… (context kept)`);
  }
  emit();
}

export function cancelSession(id) {
  const s = session(id);
  if (!s) return;
  s.desired = 'cancelled';
  if (s.state === 'queued' || !s.nodeId) {
    s.state = 'cancelled';
    s.endedAt = Date.now();
  } else {
    s.state = 'cancelling';
    s.transitionAt = Date.now() + 800;
    s.transitionTo = { state: 'cancelled' };
  }
  log(s, 'user', 'Cancelled by you');
  activity('x', `Cancelled "${s.title}"`, `#/sessions/${s.id}`);
  emit();
}

export function closeSession(id) {
  const s = session(id);
  if (!s || s.state !== 'awaiting_input') return;
  s.state = 'completed';
  s.endedAt = Date.now();
  log(s, 'user', 'Session closed by you');
  emit();
}

/** Interactive sessions: instruction is applied at the next turn boundary (V4: --resume <id>). */
export function sendInstruction(id, text) {
  const s = session(id);
  if (!s || !text.trim()) return;
  const t = text.trim();
  if (s.state === 'awaiting_input') {
    log(s, 'user', t);
    log(s, 'system', `Delivered via --resume · new turn started`);
    s.state = 'resuming';
    s.progress = Math.min(s.progress, 0.85);
    s.transitionAt = Date.now() + 1500;
    s.transitionTo = { state: 'running' };
    s.followUp = t;
  } else {
    s.queuedInstructions.push({ ts: Date.now(), text: t });
    log(s, 'user', `${t}   ⟶ queued, delivered after the current turn`);
  }
  emit();
}

export function decideApproval(id, decision, comment = '') {
  const a = byId(state.approvals, id);
  if (!a || a.status !== 'pending') return;
  a.status = decision;
  a.decidedAt = Date.now();
  a.comment = comment;
  const s = session(a.sessionId);
  if (s) {
    log(s, 'approval', `${decision === 'approved' ? 'Approved' : 'Denied'} by you: ${a.title}${comment ? ` — "${comment}"` : ''}`);
    if (s.state === 'awaiting_approval' || s.state === 'awaiting_answer') {
      s.state = 'running';
      if (decision === 'approved' && a.kind === 'git_push') log(s, 'tool', 'Bash git push origin release/v0.3');
      if (decision === 'denied') log(s, 'assistant', 'Understood — continuing without that step and noting it in the report.');
    }
    if (a.kind === 'session_spawn' && a.pendingTask) {
      if (decision === 'approved') spawnChild(s, a.pendingTask);
      else log(s, 'assistant', `OK — running "${a.pendingTask.title}" on a subscription node later instead of the API key.`);
    } else if (decision === 'approved' && a.kind === 'session_spawn') spawnChildren(s);
  }
  activity(decision === 'approved' ? 'check' : 'x', `${decision === 'approved' ? 'Approved' : 'Denied'}: ${a.title}`, `#/sessions/${a.sessionId}`);
  toast(decision === 'approved' ? 'Approved — agent continues' : 'Denied — agent notified', decision === 'approved' ? 'check' : 'x');
  emit();
}

function spawnChildren(parent) {
  const now = Date.now();
  for (const [title, model] of [['Lint + format check', 'Sonnet 5.5'], ['Bundle size report', 'Haiku 5.5']]) {
    const id = `s-${Math.random().toString(36).slice(2, 8)}`;
    state.sessions.unshift({
      id, title, projectId: parent.projectId, nodeId: 'n-build', accountId: 'acc-api', mode: 'hub_api', agent: 'claude-code', model,
      state: 'assigned', role: 'worker', parentId: parent.id, interactive: false, pauseReason: null, desired: 'running',
      progress: 0, step: 0, total: 6, tokens: { input: 0, output: 0, cacheRead: 0 }, costUsd: 0, startedAt: now,
      logs: [{ ts: now, kind: 'system', text: 'assigned to build-vm · Anthropic API (B · hub gateway token)' }],
      reports: [], queuedInstructions: [], scriptKey: 'tests', scriptPos: 0, events: 1, subagents: [],
      transitionAt: now + 1600, transitionTo: { state: 'running' },
    });
    log(parent, 'tool', `mcp__fleet-hub__session_create "${title}" → build-vm`);
  }
}

export function createSession(form) {
  const now = Date.now();
  const acc = account(form.accountId);
  const id = `s-${Math.random().toString(36).slice(2, 8)}`;
  const available = accountAvailable(acc);
  const s = {
    id, title: form.title || form.prompt.slice(0, 60), projectId: form.projectId, nodeId: available ? form.nodeId : null,
    accountId: acc.id, mode: acc.mode, agent: form.agent, model: form.model, state: available ? 'assigned' : 'queued',
    role: 'standalone', parentId: null, interactive: form.interactive, pauseReason: null, desired: 'running',
    progress: 0, step: 0, total: 8 + Math.floor(Math.random() * 6), tokens: { input: 0, output: 0, cacheRead: 0 },
    costUsd: acc.mode === 'hub_api' ? 0 : null, startedAt: now, logs: [], reports: [], queuedInstructions: [],
    scriptKey: 'generic', scriptPos: 0, events: 0, prompt: form.prompt, subagents: [],
    transitionAt: available ? now + 1800 : null, transitionTo: available ? { state: 'running' } : null,
  };
  const n = node(form.nodeId);
  log(s, 'user', form.prompt);
  log(s, 'system', available
    ? `assigned to ${n.name} · ${acc.label} (${acc.mode === 'hub_api' ? 'B · hub gateway token' : 'A · local login'})`
    : `queued · ${acc.label} quota exhausted — waits for reset (no account switching)`);
  state.sessions.unshift(s);
  activity('plus', `Dispatched "${s.title}" ${available ? `to ${n.name}` : '(queued for quota)'}`, `#/sessions/${id}`);
  emit();
  return id;
}

// ───────── nodes & accounts ─────────
export function setDraining(id, on) {
  const n = node(id);
  n.draining = on;
  activity('nodes', `${n.name} ${on ? 'draining — no new sessions' : 'accepting sessions again'}`, `#/nodes/${id}`);
  toast(on ? `${n.name} is draining` : `${n.name} is active`);
  emit();
}

export function revokeNode(id) {
  const n = node(id);
  n.online = false;
  n.revoked = true;
  for (const s of state.sessions.filter((x) => x.nodeId === id && !['completed', 'failed', 'cancelled', 'lost'].includes(x.state))) {
    s.state = 'lost';
    s.endedAt = Date.now();
    log(s, 'error', 'Node revoked — session lost');
  }
  activity('x', `${n.name} revoked — it must re-enroll`, `#/nodes/${id}`);
  toast(`${n.name} revoked`, 'x');
  emit();
}

export function setNodeOnline(id, online) {
  const n = node(id);
  n.online = online;
  n.lastSeen = Date.now();
  for (const s of state.sessions.filter((x) => x.nodeId === id)) {
    if (!online && ['running', 'assigned', 'resuming'].includes(s.state)) {
      s.state = 'disconnected';
      log(s, 'error', `node ${n.name} stopped responding · session disconnected (Mode A keeps working locally; events replay on reconnect)`);
    }
    if (online && s.state === 'lost' && s.handedOffTo) {
      log(s, 'system', `node ${n.name} reconnected · this orchestrator was already handed off → Hub sent cancel (no duplicate orchestration)`);
    }
    if (online && s.state === 'disconnected') {
      s.state = 'running';
      log(s, 'system', `node ${n.name} reconnected · events replayed (seq deduplicated) · session running`);
    }
  }
  if (online) { n.cpu = 0.3; n.mem = 0.5; n.agentVersion = '0.2.0'; }
  activity(online ? 'nodes' : 'wifiOff', `${n.name} ${online ? 'reconnected' : 'went offline'}`, `#/nodes/${id}`);
  emit();
}

export function saveAccountPolicy(id, policy) {
  const a = account(id);
  a.policy = { ...a.policy, ...policy };
  activity('sliders', `Updated quota policy for ${a.label}`, `#/accounts/${id}`);
  toast('Quota policy saved');
  emit();
}

export function registerAccount(form) {
  const id = `acc-${Math.random().toString(36).slice(2, 7)}`;
  const now = Date.now();
  const sub = form.mode === 'node_subscription';
  state.accounts.push({
    id, provider: form.provider, label: form.label, plan: sub ? 'Subscription · personal' : 'API key · shared', mode: form.mode,
    scope: sub ? 'personal' : 'tenant', owner: sub ? 'you' : 'tenant', signal: sub ? 'waiting for first CLI signal' : 'Gateway headers + hub windows',
    status: 'available', spentUsd: sub ? undefined : 0, budgetUsd: sub ? undefined : Number(form.budget) || 25,
    windows: sub
      ? [{ key: 'five_hour', label: '5-hour', util: 0, resetsAt: now + 5 * 3600_000, status: 'allowed' }]
      : [{ key: 'budget', label: 'Budget', util: 0, resetsAt: now + 30 * 86400_000, status: 'allowed', detail: `$0 / $${Number(form.budget) || 25}` }],
    policy: { pauseAtUtilization: 0.95, maxConcurrentSessions: sub ? 2 : 8, fallbackCooldownMin: 30, windows: [] },
    keyHint: sub ? undefined : 'sk-…' + Math.random().toString(16).slice(2, 6),
  });
  activity('accounts', `Registered ${form.label} (${sub ? 'A' : 'B'})`, `#/accounts/${id}`);
  toast(sub ? 'Account registered — now log in on each node with the CLI' : 'API key stored encrypted (write-only)');
  emit();
  return id;
}

export function setTheme(theme) {
  state.ui.theme = theme;
  localStorage.setItem('fleet-theme', theme);
  if (theme === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', theme);
  emit();
}

// ───────── orchestrated tasks (default dispatch) ─────────
// Hub rule, no AI: where does the ORCHESTRATOR itself run? Everything else is the orchestrator's call.
const liveOn = (nodeId) => state.sessions.filter((s) => s.nodeId === nodeId && ['running', 'assigned', 'resuming', 'pausing', 'awaiting_approval'].includes(s.state)).length;
const headroom = (acc) => 1 - Math.max(...acc.windows.filter((w) => w.key !== 'rpm').map((w) => w.util));

export function placeSession(allowedAccountIds, opts = {}) {
  const best = placementOptions(allowedAccountIds, opts)[0];
  if (!best) return null;
  const why = `${best.account.mode === 'hub_api' ? 'only allowed account with headroom' : 'subscription first'} · ${best.account.label} ${Math.round(best.headroom * 100)}% headroom · ${best.node.name} ${best.free} free slot${best.free === 1 ? '' : 's'}`;
  return { ...best, why };
}

export function placementOptions(allowedAccountIds, { provider = 'anthropic', excludeNode } = {}) {
  const options = [];
  for (const n of state.nodes) {
    if (!n.online || n.draining || n.revoked || n.id === excludeNode) continue;
    const load = liveOn(n.id);
    if (load >= n.policy.maxConcurrency) continue;
    const accs = [
      ...n.logins.map((l) => account(l.accountId)),
      ...(n.policy.allowedModes.includes('hub_api') ? state.accounts.filter((a) => a.mode === 'hub_api') : []),
    ];
    for (const acc of accs) {
      if (!acc || acc.provider !== provider || !allowedAccountIds.includes(acc.id) || !accountAvailable(acc)) continue;
      options.push({ node: n, account: acc, load, free: n.policy.maxConcurrency - load, headroom: headroom(acc) });
    }
  }
  // Subscriptions before the paid API key, then most quota headroom, then least loaded node.
  options.sort((a, b) => (a.account.mode === 'hub_api') - (b.account.mode === 'hub_api') || b.headroom - a.headroom || a.load - b.load);
  return options;
}

export function createTask(form) {
  const now = Date.now();
  const id = `s-${Math.random().toString(36).slice(2, 8)}`;
  const place = placeSession(form.allowed);
  const s = {
    id, title: form.prompt.length > 64 ? `${form.prompt.slice(0, 61)}…` : form.prompt, projectId: form.projectId,
    nodeId: place?.node.id ?? null, accountId: place?.account.id ?? form.allowed[0], mode: place?.account.mode ?? 'node_subscription',
    agent: 'claude-code', model: 'Opus 5.5', state: place ? 'assigned' : 'queued', role: 'orchestrator', parentId: null,
    interactive: form.interactive, pauseReason: null, desired: 'running', progress: 0, step: 0, total: 12,
    tokens: { input: 0, output: 0, cacheRead: 0 }, costUsd: place?.account.mode === 'hub_api' ? 0 : null, startedAt: now,
    logs: [], reports: [], queuedInstructions: [], scriptKey: 'orchestrate', scriptPos: 0, events: 0, prompt: form.prompt,
    orch: { tick: 0, phase: 'planning', allowed: form.allowed, maxParallel: form.maxParallel, askBeforeApi: form.askBeforeApi },
    orchestration: { orphanPolicy: 'continue', autoHandoff: 'same-account', checkpointAt: now }, subagents: [],
    transitionAt: place ? now + 1500 : null, transitionTo: place ? { state: 'running' } : null,
  };
  log(s, 'user', form.prompt);
  log(s, 'system', place
    ? `Hub placed the orchestrator on ${place.node.name} (${place.why}). The orchestrator decides the plan, nodes and models.`
    : 'No allowed account has quota right now — orchestrator queued until one resets (no account switching).');
  log(s, 'system', `Constraints: accounts ${form.allowed.map((a) => account(a).label).join(', ')} · max ${form.maxParallel} in parallel · ${form.askBeforeApi ? 'ask before using the API key' : 'API allowed without asking'}`);
  state.sessions.unshift(s);
  activity('branch', `New task "${s.title}" — orchestrator ${place ? `on ${place.node.name}` : 'queued'}`, `#/sessions/${id}`);
  emit();
  return id;
}

/** Child session chosen by the orchestrator (simulated decision; the real one comes from the AI). */
export function spawnChild(parent, task) {
  const now = Date.now();
  const allowed = task.forceApi ? ['acc-api'] : parent.orch.allowed;
  const place = placeSession(allowed, { provider: 'anthropic' });
  const id = `s-${Math.random().toString(36).slice(2, 8)}`;
  const s = {
    id, title: task.title, projectId: parent.projectId, nodeId: place?.node.id ?? null, accountId: place?.account.id ?? allowed[0],
    mode: place?.account.mode ?? 'node_subscription', agent: 'claude-code', model: task.model, state: place ? 'assigned' : 'queued',
    role: 'worker', parentId: parent.id, interactive: false, pauseReason: null, desired: 'running', progress: 0, step: 0, total: task.steps,
    tokens: { input: 0, output: 0, cacheRead: 0 }, costUsd: place?.account.mode === 'hub_api' ? 0 : null, startedAt: now,
    logs: [], reports: [], queuedInstructions: [], scriptKey: task.script, scriptPos: 0, events: 0, subagents: [],
    transitionAt: place ? now + 1600 : null, transitionTo: place ? { state: 'running' } : null,
  };
  log(s, 'system', place ? `started by orchestrator on ${place.node.name} · ${place.account.label} (${place.account.mode === 'hub_api' ? 'B · gateway token' : 'A · local login'})` : 'queued: no allowed account/node free');
  state.sessions.unshift(s);
  log(parent, 'tool', `mcp__fleet-hub__session_create "${task.title}" model=${task.model}${place ? ` → ${place.node.name}` : ' → queued'}`);
  log(parent, 'assistant', `Chose ${task.model} for "${task.title}": ${task.why}${place ? `; ${place.node.name} because ${place.why}` : ''}.`);
  return s;
}


// ───────── human-in-the-loop requests (permission + AskUserQuestion) ─────────
// Mirrors Claude Code's deferred tool calls: the session stops at the tool call, and resumes with
// --resume once you answer (allow + updatedInput, or deny + message the model reads).
function resumeAfterRequest(s, kind, text) {
  log(s, 'user', text);
  log(s, 'system', `Resumed with --resume · deferred ${kind} resolved`);
  if (s.state === 'awaiting_approval' || s.state === 'awaiting_answer') {
    s.state = 'resuming';
    s.progress = Math.min(s.progress, 0.9);
    s.transitionAt = Date.now() + 1200;
    s.transitionTo = { state: 'running' };
  }
}

/** Send a reply instead of approving: the action does not run; the agent reads your message and adapts. */
export function replyToRequest(id, text) {
  const a = byId(state.approvals, id);
  const t = text.trim();
  if (!a || a.status !== 'pending' || !t) return;
  a.status = 'replied';
  a.decidedAt = Date.now();
  a.comment = t;
  const s = session(a.sessionId);
  if (s) {
    resumeAfterRequest(s, 'permission (deny + message)', `Reply instead of approval: "${t}"`);
    s.followUp = t;
    if (s.orch) s.orch.waitingApproval = false;
  }
  activity('message', `Replied to: ${a.title}`, `#/sessions/${a.sessionId}`);
  toast('Reply sent — the agent adapts instead of running it', 'message');
  emit();
}

/** Answer an AskUserQuestion request. answers: { [question]: string } (multi-select joined with ", "). */
export function answerQuestion(id, answers, response = '') {
  const a = byId(state.approvals, id);
  if (!a || a.status !== 'pending') return;
  a.status = 'answered';
  a.decidedAt = Date.now();
  a.answers = answers;
  a.comment = response;
  const s = session(a.sessionId);
  if (s) {
    const summary = Object.entries(answers).map(([q, v]) => `${a.questions.find((x) => x.question === q)?.header ?? q}: ${v}`).join(' · ');
    resumeAfterRequest(s, 'AskUserQuestion (allow + updatedInput.answers)', `Answered — ${summary}${response ? ` · note: "${response}"` : ''}`);
    s.afterAnswer = { requestId: id, answers };
  }
  activity('check', `Answered: ${a.title}`, `#/sessions/${a.sessionId}`);
  toast('Answers sent — session resumes', 'check');
  emit();
}


// ───────── orchestrator resilience ─────────
export const HANDOFF_GRACE_MS = 25_000; // demo value; production default e.g. 10 minutes

export function orchestratorHealth(root) {
  const n = node(root.nodeId);
  if (root.handedOffTo) return { status: 'handed_off', label: 'handed off', cls: 'neutral' };
  if (['completed', 'failed', 'cancelled', 'lost'].includes(root.state)) return { status: 'ended', label: root.state, cls: 'neutral' };
  if (!n?.online || root.state === 'disconnected') return { status: 'unreachable', label: 'unreachable', cls: 'crit', since: n?.lastSeen ?? Date.now() };
  if (root.state === 'paused') return { status: 'paused', label: root.pauseReason === 'quota' ? 'paused · quota' : 'paused', cls: 'warn' };
  if (['awaiting_answer', 'awaiting_approval', 'awaiting_input'].includes(root.state)) return { status: 'waiting', label: 'waiting for you', cls: 'accent' };
  return { status: 'healthy', label: 'healthy', cls: 'good' };
}

/** Where could the orchestrator continue? Same account on another node first (allowed automatically). */
export function handoffTargets(root) {
  const allowed = root.orch?.allowed ?? state.accounts.filter((a) => a.provider === 'anthropic' && a.mode === 'node_subscription').map((a) => a.id);
  return placementOptions([...new Set([...allowed, root.accountId])], { excludeNode: root.nodeId })
    .map((o) => ({ ...o, sameAccount: o.account.id === root.accountId }))
    .sort((a, b) => b.sameAccount - a.sameAccount);
}

export function handoffBrief(root) {
  const kids = children(root.id);
  const pendingReq = state.approvals.filter((a) => a.sessionId === root.id && a.status === 'pending');
  const plan = [...root.reports].reverse().find((r) => r.title === 'Plan');
  return [
    `Goal: ${root.prompt ?? root.title}`,
    root.orch ? `Constraints: ${root.orch.allowed.map((a) => account(a).label).join(', ')} · max ${root.orch.maxParallel} parallel` : 'Constraints: as originally set',
    plan ? `Plan: ${plan.body.split('\n')[0]}…` : 'Plan: from the latest checkpoint',
    `Children: ${kids.map((k) => `${k.title} (${k.state}, ${node(k.nodeId)?.name ?? 'queued'})`).join('; ') || 'none'}`,
    `Pending requests: ${pendingReq.map((a) => a.title).join('; ') || 'none'}`,
    `Last checkpoint: ${root.orchestration?.checkpointAt ? new Date(root.orchestration.checkpointAt).toLocaleTimeString() : 'n/a'}`,
  ].join('\n');
}

export function handoffOrchestrator(rootId, target, { auto = false } = {}) {
  const root = session(rootId);
  if (!root || root.handedOffTo) return null;
  const now = Date.now();
  const from = node(root.nodeId);
  const id = `s-${Math.random().toString(36).slice(2, 8)}`;
  const brief = handoffBrief(root);
  const next = {
    ...root, id, nodeId: target.node.id, accountId: target.account.id, mode: target.account.mode,
    state: 'assigned', desired: 'running', pauseReason: null, startedAt: now, endedAt: undefined,
    logs: [], reports: [{ ts: now, kind: 'interim', title: 'Handoff brief', body: brief }], queuedInstructions: [], subagents: [], events: 0, scriptPos: 0,
    orch: root.orch ? { ...root.orch, phase: root.orch.phase === 'planning' ? 'planning' : 'running', tick: 99 } : { tick: 99, phase: 'running', queue: [], allowed: [target.account.id], maxParallel: 3, askBeforeApi: true, adopted: true },
    orchestration: { ...(root.orchestration ?? {}), checkpointAt: now, handoffFrom: root.id },
    handedOffTo: undefined, handoffFrom: root.id,
    transitionAt: now + 1500, transitionTo: { state: 'running' },
  };
  log(next, 'system', `${auto ? 'Automatic' : 'Manual'} handoff from ${from?.name ?? '?'} → ${target.node.name} · ${target.account.label}${target.sameAccount ? ' (same account)' : ' (account chosen by you)'}`);
  log(next, 'tool', 'mcp__fleet-hub__orchestration_brief {} → goal, constraints, plan, children, pending requests');
  log(next, 'assistant', `Picked up the task from the Hub checkpoint: ${children(root.id).length} child session(s), continuing from there.`);
  for (const k of children(root.id)) {
    k.parentId = id;
    log(k, 'system', `orchestrator handed off: ${from?.name} → ${target.node.name}. This session kept running.`);
  }
  for (const a of state.approvals.filter((x) => x.sessionId === root.id && x.status === 'pending')) a.sessionId = id;
  root.handedOffTo = id;
  root.state = 'lost';
  root.endedAt = now;
  log(root, 'system', `Handed off to ${target.node.name} (${id}). If ${from?.name} comes back, the Hub stops this copy.`);
  state.sessions.unshift(next);
  activity('branch', `${auto ? 'Auto-handoff' : 'Handoff'}: "${root.title}" orchestrator ${from?.name} → ${target.node.name}`, `#/sessions/${id}`);
  toast(`Orchestrator ${auto ? 'automatically ' : ''}moved to ${target.node.name}`, 'branch');
  emit();
  return id;
}
