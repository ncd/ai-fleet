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
  if (!s || !['running', 'assigned', 'resuming', 'awaiting_approval'].includes(s.state)) return;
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
    if (s.state === 'awaiting_approval') {
      s.state = 'running';
      if (decision === 'approved' && a.kind === 'git_push') log(s, 'tool', 'Bash git push origin release/v0.3');
      if (decision === 'denied') log(s, 'assistant', 'Understood — continuing without that step and noting it in the report.');
    }
    if (decision === 'approved' && a.kind === 'session_spawn') spawnChildren(s);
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
      reports: [], queuedInstructions: [], scriptKey: 'tests', scriptPos: 0, events: 1,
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
    scriptKey: 'generic', scriptPos: 0, events: 0, prompt: form.prompt,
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
