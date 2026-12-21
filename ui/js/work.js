// Participants: every agent working on a task, grouped by node — orchestrator, child sessions,
// in-session subagents (Claude Code Task tool, seen via stream-json parent_tool_use_id) and
// background commands. Shows what each is doing and an ETA estimated from its progress rate.
import { state, node, children } from './store.js';
import { esc, icon, rel } from './ui.js';

const DONE = ['completed', 'failed', 'cancelled', 'lost'];

export function short(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** Root orchestrator of a session tree (the session itself if it is the root). */
export function rootOf(s) {
  let cur = s;
  while (cur.parentId) cur = state.sessions.find((x) => x.id === cur.parentId) ?? cur;
  return cur;
}

const lastActivity = (s) => [...s.logs].reverse().find((l) => ['assistant', 'tool', 'progress'].includes(l.kind))?.text ?? '';

/** Flatten a session tree into agent rows. */
export function agentsOf(root) {
  const rows = [];
  const walk = (s, depth) => {
    rows.push({
      key: s.id, title: s.title, kind: s.role === 'orchestrator' ? 'orchestrator' : 'session', session: s,
      nodeId: s.nodeId, model: s.model, state: s.state, pauseReason: s.pauseReason, startedAt: s.startedAt, endedAt: s.endedAt,
      progress: s.progress, activity: lastActivity(s), href: `#/sessions/${s.id}`,
    });
    for (const sub of s.subagents ?? []) {
      const parentRunning = s.state === 'running';
      const eff = DONE.includes(sub.state) ? sub.state : DONE.includes(s.state) ? 'cancelled' : parentRunning ? sub.state : 'paused';
      rows.push({
        key: sub.id, title: sub.title, kind: sub.kind, session: s, nodeId: s.nodeId, model: sub.model, state: eff,
        startedAt: sub.startedAt, endedAt: sub.endedAt, progress: sub.progress, activity: sub.activity, href: `#/sessions/${s.id}`,
      });
    }
    for (const c of children(s.id)) walk(c, depth + 1);
  };
  walk(root, 0);
  return rows;
}

export function eta(r, now = Date.now()) {
  if (DONE.includes(r.state)) return r.state === 'completed' ? `done ${rel(r.endedAt ?? now)}` : r.state;
  if (r.state === 'queued') return 'waiting for quota';
  if (r.state === 'paused') return r.pauseReason === 'quota' ? 'paused · quota' : 'paused';
  if (r.state === 'disconnected') return 'node offline';
  if (r.state === 'awaiting_answer' || r.state === 'awaiting_approval' || r.state === 'awaiting_input') return 'waiting for you';
  if (r.progress < 0.05) return 'estimating…';
  const elapsed = now - r.startedAt;
  return `~${short((elapsed * (1 - r.progress)) / r.progress)} left`;
}

function stateIcon(r) {
  if (['running', 'resuming', 'assigned', 'pausing', 'cancelling'].includes(r.state)) return '<span class="spin" aria-label="running"></span>';
  const map = {
    completed: ['good', 'check'], failed: ['crit', 'alert'], cancelled: ['neutral', 'x'], lost: ['crit', 'wifiOff'],
    paused: ['warn', 'pause'], queued: ['neutral', 'clock'], disconnected: ['serious', 'wifiOff'],
    awaiting_answer: ['accent', 'message'], awaiting_approval: ['warn', 'shield'], awaiting_input: ['accent', 'message'],
  };
  const [cls, ic] = map[r.state] ?? ['neutral', 'more'];
  return `<span class="st ${cls}">${icon(ic, 'sm')}</span>`;
}

const KIND_LABEL = { orchestrator: 'orchestrator', session: 'session', subagent: 'subagent', background: 'background' };

export function agentRow(r, now = Date.now()) {
  const elapsed = short((r.endedAt ?? now) - r.startedAt);
  return `<a class="agent-row kind-${r.kind}" href="${r.href}">
    ${stateIcon(r)}
    <div class="grow">
      <div class="ar-title"><span class="truncate">${esc(r.title)}</span><span class="kind">${KIND_LABEL[r.kind]}</span>${r.model ? `<span class="faint small">${esc(r.model)}</span>` : ''}</div>
      ${r.activity ? `<div class="ar-sub truncate">${r.kind === 'background' ? `<code>${esc(r.activity)}</code>` : esc(r.activity)}</div>` : ''}
    </div>
    <div class="ar-time"><span class="num">${elapsed}</span><span class="faint">${esc(eta(r, now))}</span></div>
  </a>`;
}

/** Participants panel for a session: its whole task tree, grouped by node, orchestrator node first. */
export function participantsPanel(s) {
  const root = rootOf(s);
  const rows = agentsOf(root);
  if (rows.length <= 1) return '';
  const now = Date.now();
  const groups = new Map();
  for (const r of rows) {
    const k = r.nodeId ?? 'unassigned';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const ordered = [...groups.entries()].sort(([a], [b]) => (b === root.nodeId) - (a === root.nodeId));
  const running = rows.filter((r) => ['running', 'resuming', 'assigned'].includes(r.state)).length;
  const done = rows.filter((r) => r.state === 'completed').length;
  const openRows = rows.filter((r) => !DONE.includes(r.state) && r.progress >= 0.05 && r.state === 'running');
  const remaining = openRows.length ? Math.max(...openRows.map((r) => ((now - r.startedAt) * (1 - r.progress)) / r.progress)) : 0;
  const body = ordered.map(([nid, list]) => {
    const n = node(nid);
    const isOrch = nid === root.nodeId;
    const live = list.filter((r) => ['running', 'resuming', 'assigned'].includes(r.state)).length;
    return `<div class="node-group ${isOrch ? 'orch' : ''}">
      <div class="ng-head"><span class="dot ${n ? (n.online ? '' : 'off') : 'off'}"></span><a href="${n ? `#/nodes/${n.id}` : '#/nodes'}"><b>${esc(n?.name ?? 'Not placed yet')}</b></a>
        ${isOrch ? `<span class="pill accent">${icon('branch')}orchestrator</span>` : ''}
        <span class="small muted">${n ? `${esc(n.os)} · ` : ''}${live} running · ${list.length} agent${list.length === 1 ? '' : 's'}</span></div>
      ${list.map((r) => agentRow(r, now)).join('')}
    </div>`;
  }).join('');
  return `<section class="card"><div class="card-head"><div class="grow"><h2>Participants</h2>
      <div class="sub">${groups.size} node${groups.size === 1 ? '' : 's'} · ${rows.length} agents · ${running} running · ${done} done${remaining ? ` · est. ~${short(remaining)} left` : ''}</div></div>
      ${s.id !== root.id ? `<a class="btn sm ghost" href="#/sessions/${root.id}">${icon('branch', 'sm')}Open task</a>` : ''}</div>
    <div class="card-body" style="padding-top:6px">${body}</div></section>`;
}

/** Agents (sessions + subagents + background commands) currently on a node. */
export function agentsOnNode(nodeId) {
  return state.sessions.filter((s) => s.nodeId === nodeId)
    .flatMap((s) => agentsOf(s).filter((r) => r.session === s))
    .filter((r) => !DONE.includes(r.state) || (r.endedAt && Date.now() - r.endedAt < 20 * 60_000));
}

export function liveAgentCount(nodeId) {
  return agentsOnNode(nodeId).filter((r) => ['running', 'resuming', 'assigned'].includes(r.state)).length;
}

