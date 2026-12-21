import { state, node, account, children, pendingApprovals, accountAvailable } from '../store.js';
import { esc, icon, rel, dur, pct, statePill, modeBadge, meter, progressBar, isLive, level, tok, usd } from '../ui.js';
import { agentsOf } from '../work.js';

export function sessionRow(s, { showNode = true } = {}) {
  const n = node(s.nodeId);
  const acc = account(s.accountId);
  const kids = children(s.id);
  const prog = isLive(s) || s.state === 'paused' || s.state === 'disconnected';
  return `<a class="list-row" href="#/sessions/${s.id}">
    <div class="grow">
      <div class="title-line"><span class="truncate">${esc(s.title)}</span>${s.role === 'orchestrator' && !s.parentId ? (() => { const rows = agentsOf(s); const nodes = new Set(rows.map((r) => r.nodeId).filter(Boolean)).size; return `<span class="pill outline" title="Orchestrated task: nodes and agents taking part">${icon('branch')}${nodes} node${nodes === 1 ? '' : 's'} · ${rows.length} agents</span>`; })() : (s.subagents?.some((x) => x.state === 'running') ? `<span class="pill outline" title="Subagents / background commands running in this session">+${s.subagents.filter((x) => x.state === 'running').length} agents</span>` : '')}</div>
      <div class="meta">${showNode ? `<span>${esc(n?.name ?? 'unassigned')}</span><span class="chip-sep"></span>` : ''}<span>${esc(acc.label)}</span><span class="chip-sep"></span>${modeBadge(s.mode)}<span class="chip-sep"></span><span>${esc(s.model)}</span><span class="chip-sep"></span><span>${rel(s.startedAt)}</span></div>
    </div>
    <div class="right">${prog ? `<div class="progress-mini">${progressBar(s.progress, s.state === 'paused' ? 'warn' : '')}<div class="tiny muted num" style="margin-top:3px">step ${s.step}/${s.total}</div></div>` : ''}${statePill(s)}</div>
  </a>`;
}

function attention() {
  const items = [];
  for (const a of pendingApprovals()) {
    const q = a.type === 'question';
    items.push({ ic: q ? 'message' : 'approvals', cls: q ? 'accent' : a.risk === 'high' ? 'crit' : 'warn', title: q ? `Question: ${a.title}` : a.title,
      sub: `${a.requestedBy} · ${rel(a.requestedAt)} · ${q ? `${a.questions.length} question${a.questions.length > 1 ? 's' : ''} with choices` : `${a.risk} risk`}`, href: q ? `#/sessions/${a.sessionId}` : '#/approvals' });
  }
  for (const s of state.sessions.filter((x) => x.state === 'awaiting_input')) {
    items.push({ ic: 'message', cls: 'accent', title: `“${s.title}” is waiting for your reply`, sub: `${node(s.nodeId)?.name} · report ready`, href: `#/sessions/${s.id}` });
  }
  for (const a of state.accounts.filter((x) => !accountAvailable(x))) {
    const w = a.windows.find((x) => x.status === 'rejected');
    const affected = state.sessions.filter((s) => s.accountId === a.id && (s.state === 'queued' || (s.state === 'paused' && s.pauseReason === 'quota'))).length;
    items.push({ ic: 'gauge', cls: 'warn', title: `${a.label} quota exhausted`, sub: `${w.label} window resets in ${dur(w.resetsAt - Date.now())} · ${affected} session(s) waiting`, href: `#/accounts/${a.id}` });
  }
  for (const n of state.nodes.filter((x) => !x.online && !x.revoked)) {
    const affected = state.sessions.filter((s) => s.nodeId === n.id && s.state === 'disconnected').length;
    items.push({ ic: 'wifiOff', cls: 'crit', title: `${n.name} is offline`, sub: `last seen ${rel(n.lastSeen)} · ${affected} session(s) disconnected`, href: `#/nodes/${n.id}` });
  }
  if (!items.length) return `<div class="empty">${icon('check')}<div>Nothing needs you right now.</div></div>`;
  return items.map((i) => `<a class="attn list-row" href="${i.href}"><span class="ic ${i.cls}">${icon(i.ic)}</span><div class="grow"><div class="truncate" style="font-weight:600">${esc(i.title)}</div><div class="small muted truncate">${esc(i.sub)}</div></div>${icon('chevronR', 'sm')}</a>`).join('');
}

function stats() {
  const live = state.sessions.filter((s) => ['running', 'resuming', 'assigned', 'awaiting_approval', 'pausing'].includes(s.state));
  const open = state.sessions.filter((s) => !['completed', 'failed', 'cancelled', 'lost'].includes(s.state));
  const online = state.nodes.filter((n) => n.online);
  const pending = pendingApprovals();
  const personal = account('acc-claude-personal');
  const w5 = personal.windows[0];
  const api = account('acc-api');
  const tokensToday = state.sessions.reduce((a, s) => a + s.tokens.input + s.tokens.output + s.tokens.cacheRead, 0);
  return `
    <a class="card stat link" href="#/sessions"><div class="label">${icon('activity', 'sm')}Sessions working</div><div class="value num">${live.length}</div><div class="foot"><b>${open.length}</b> open · <b>${state.sessions.filter((s) => s.state === 'queued').length}</b> queued</div></a>
    <a class="card stat link" href="#/nodes"><div class="label">${icon('nodes', 'sm')}Nodes online</div><div class="value num">${online.length}<span class="muted" style="font-size:18px">/${state.nodes.length}</span></div><div class="foot">${state.nodes.filter((n) => !n.online).map((n) => `<b>${esc(n.name)}</b> offline`).join(', ') || 'all healthy'}</div></a>
    <a class="card stat link" href="#/approvals"><div class="label">${icon('approvals', 'sm')}Waiting for you</div><div class="value num">${pending.length}</div><div class="foot">${pending.filter((a) => a.type === 'question').length} question(s) · ${pending.filter((a) => a.risk === 'high' && a.type !== 'question').length} high-risk approval(s)</div></a>
    <a class="card stat link" href="#/accounts"><div class="label">${icon('gauge', 'sm')}Claude Max · 5h window</div><div class="value num">${pct(w5.util)}</div><div class="foot">resets in <b>${dur(w5.resetsAt - Date.now())}</b> · API ${usd(api.spentUsd)} of ${usd(api.budgetUsd)} · ${tok(tokensToday)} tokens</div></a>`;
}

function liveSessions() {
  const order = { awaiting_approval: 0, awaiting_answer: 0, awaiting_input: 1, running: 2, resuming: 3, assigned: 3, pausing: 4, cancelling: 4, disconnected: 5, paused: 6, queued: 7 };
  const top = state.sessions.filter((s) => !s.parentId && order[s.state] !== undefined).sort((a, b) => order[a.state] - order[b.state]);
  return top.map((s) => {
    const kids = children(s.id);
    return sessionRow(s) + (kids.length ? `<div class="children" style="margin:0 18px 12px 30px">${kids.map((k) => `<a class="child" href="#/sessions/${k.id}">${statePill(k)}<span class="truncate">${esc(k.title)}</span><span class="faint small truncate">${esc(node(k.nodeId)?.name ?? '')}</span></a>`).join('')}</div>` : '');
  }).join('');
}

function nodesHealth() {
  return state.nodes.map((n) => {
    const running = state.sessions.filter((s) => s.nodeId === n.id && isLive(s)).length;
    const worst = Math.max(n.cpu, n.mem, n.disk);
    const l = level(worst);
    return `<a class="list-row" href="#/nodes/${n.id}">
      <span class="dot ${n.online ? (l.cls === 'crit' ? 'crit' : l.cls === 'warn' ? 'warn' : '') : 'off'}"></span>
      <div class="grow"><div class="title-line">${esc(n.name)}${n.draining ? '<span class="pill neutral">draining</span>' : ''}</div>
        <div class="meta">${n.online ? `${running} running<span class="chip-sep"></span>CPU ${pct(n.cpu)}<span class="chip-sep"></span>mem ${pct(n.mem)}<span class="chip-sep"></span>disk ${pct(n.disk)}` : `offline · last seen ${rel(n.lastSeen)}`}</div></div>
      ${n.online ? (l.label ? `<span class="pill ${l.cls === 'crit' ? 'crit' : 'warn'}">${icon('alert')}${l.label}</span>` : '<span class="pill good">online</span>') : '<span class="pill neutral">offline</span>'}
    </a>`;
  }).join('');
}

function quota() {
  return state.accounts.map((a) => `<a class="list-row" href="#/accounts/${a.id}" style="display:block">
      <div class="row between"><div class="row"><b>${esc(a.label)}</b>${modeBadge(a.mode)}</div>${accountAvailable(a) ? '' : '<span class="pill crit">' + icon('gauge') + 'exhausted</span>'}</div>
      <div class="mt-s">${a.windows.slice(0, 2).map((w) => meter(w.label, w.util, { status: w.status, markAt: a.policy.pauseAtUtilization })).join('')}</div>
    </a>`).join('');
}

function feed() {
  return state.activity.slice(0, 9).map((f) => `<a class="feed-item" href="${f.href}"><span class="t">${rel(f.ts).replace(' ago', '')}</span><span class="ic">${icon(f.icon, 'sm')}</span><span>${esc(f.text)}</span></a>`).join('');
}

export default {
  title: () => [{ label: 'Fleet dashboard' }],
  render: () => `
    <div class="page-head"><div class="grow"><h1>Fleet overview</h1><p>Your fleet at a glance. Everything below updates live.</p></div></div>
    <div class="grid cols-4 keep-2" data-region="stats"></div>
    <div class="split mt">
      <div class="stack">
        <section class="card"><div class="card-head"><h2>Needs your attention</h2></div><div class="card-body" style="padding:8px 0 4px"><div class="card-list" data-region="attention"></div></div></section>
        <section class="card"><div class="card-head"><h2>Active sessions</h2><a class="btn sm ghost" href="#/sessions">All sessions ${icon('chevronR', 'sm')}</a></div><div class="card-body" style="padding:8px 0 4px"><div class="card-list" data-region="live"></div></div></section>
      </div>
      <div class="stack">
        <section class="card"><div class="card-head"><h2>Nodes</h2><a class="btn sm ghost" href="#/nodes">${icon('chevronR', 'sm')}</a></div><div class="card-body" style="padding:6px 0 4px"><div class="card-list" data-region="nodes"></div></div></section>
        <section class="card"><div class="card-head"><h2>Quota headroom</h2><a class="btn sm ghost" href="#/accounts">${icon('chevronR', 'sm')}</a></div><div class="card-body" style="padding:6px 0 6px"><div class="card-list" data-region="quota"></div></div></section>
        <section class="card"><div class="card-head"><h2>Activity</h2></div><div class="card-body" style="padding:8px 0 10px"><div class="feed" data-region="feed"></div></div></section>
      </div>
    </div>`,
  regions: { stats, attention, live: liveSessions, nodes: nodesHealth, quota, feed },
};
