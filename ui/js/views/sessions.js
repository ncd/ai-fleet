import { state, session, node, account, project, children, subscribe, emit } from '../store.js';
import { esc, icon, rel, dur, clock, pct, tok, usd, statePill, modeBadge, progressBar, isOpen } from '../ui.js';
import { sessionRow } from './dashboard.js';
import { requestCard, reconcile } from '../requests.js';
import { participantsPanel, rootOf, short } from '../work.js';
import { orchestratorHealth, handoffTargets } from '../store.js';

// ───────── list ─────────
const FILTERS = [
  ['all', 'All'], ['live', 'Live'], ['attention', 'Needs you'], ['paused', 'Paused & queued'], ['done', 'Finished'],
];
const match = {
  all: () => true,
  live: (s) => ['running', 'resuming', 'assigned', 'pausing', 'cancelling'].includes(s.state),
  attention: (s) => ['awaiting_input', 'awaiting_approval', 'awaiting_answer', 'disconnected', 'failed'].includes(s.state),
  paused: (s) => ['paused', 'queued'].includes(s.state),
  done: (s) => ['completed', 'failed', 'cancelled', 'lost'].includes(s.state),
};

export const sessionsList = {
  title: () => [{ label: 'Sessions' }],
  render: () => `
    <div class="page-head"><div class="grow"><h1>Sessions</h1><p>AI sessions across all nodes. Orchestrators show their child sessions.</p></div></div>
    <div class="row wrap" style="margin-bottom:14px" data-region="filters"></div>
    <section class="card"><div class="card-list" data-region="list"></div></section>`,
  regions: {
    filters: () => {
      const f = state.ui.sessFilter ?? 'all';
      const p = state.ui.sessProject ?? '';
      return `<div class="seg">${FILTERS.map(([k, l]) => `<button class="${f === k ? 'on' : ''}" data-action="filter" data-key="sessFilter" data-v="${k}">${l} <span class="faint">${state.sessions.filter(match[k]).length}</span></button>`).join('')}</div>
        <select class="input" style="width:auto" data-change="sess-project" aria-label="Project"><option value="">All projects</option>${state.projects.map((x) => `<option value="${x.id}" ${p === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`;
    },
    list: () => {
      const f = state.ui.sessFilter ?? 'all';
      const p = state.ui.sessProject ?? '';
      const rows = state.sessions.filter((s) => match[f](s) && (!p || s.projectId === p));
      if (!rows.length) return `<div class="empty">${icon('sessions')}<div>No sessions match.</div></div>`;
      return rows.map((s) => sessionRow(s)).join('');
    },
  },
  onChange: (k, el) => {
    if (k === 'sess-project') { state.ui.sessProject = el.value; emit(); }
  },
};

// ───────── detail ─────────
function explain(s) {
  const acc = account(s.accountId);
  const n = node(s.nodeId);
  switch (s.state) {
    case 'paused':
      if (s.pauseReason === 'quota') {
        const w = acc.windows.find((x) => x.status === 'rejected');
        return `<div class="notice warn">${icon('gauge', 'sm')}<span><b>Paused because ${esc(acc.label)} is out of quota.</b> ${w ? `It resumes automatically when the ${esc(w.label)} window resets (in ${dur(w.resetsAt - Date.now())}).` : 'It resumes automatically.'} AI Fleet never moves it to another personal account.</span></div>`;
      }
      return `<div class="notice neutral">${icon('pause', 'sm')}<span><b>Paused by you.</b> Checkpoint saved; resume continues the same conversation (<code>--resume</code>). It will not resume on its own.</span></div>`;
    case 'queued': return `<div class="notice neutral">${icon('clock', 'sm')}<span><b>Queued.</b> Waiting for ${esc(acc.label)} quota (no automatic account switching).</span></div>`;
    case 'disconnected': return `<div class="notice crit">${icon('wifiOff', 'sm')}<span><b>${esc(n?.name)} is unreachable</b> since ${rel(n?.lastSeen ?? Date.now())}. In mode A the agent keeps working locally; events replay without duplicates when it reconnects.</span></div>`;
    case 'awaiting_input': return `<div class="notice info">${icon('message', 'sm')}<span><b>Turn complete — waiting for you.</b> Read the report, then send an instruction to continue, or close the session.</span></div>`;
    case 'awaiting_answer': return `<div class="notice info">${icon('message', 'sm')}<span><b>The agent asked you a question</b> and stopped until you answer (deferred tool call). Pick an option below — it resumes with <code>--resume</code>.</span></div>`;
    case 'awaiting_approval': return `<div class="notice warn">${icon('shield', 'sm')}<span><b>Waiting for your approval</b> before the next step. Decide below or in the <a href="#/approvals"><u>Approval inbox</u></a>.</span></div>`;
    case 'failed': return `<div class="notice crit">${icon('alert', 'sm')}<span><b>Failed.</b> ${esc(s.error ?? '')}</span></div>`;
    default: return '';
  }
}

function actions(s) {
  const b = [];
  if (['running', 'assigned', 'resuming', 'awaiting_approval', 'awaiting_answer'].includes(s.state)) b.push(`<button class="btn" data-action="session.pause" data-id="${s.id}">${icon('pause', 'sm')}Pause</button>`);
  if (s.state === 'paused') b.push(`<button class="btn primary" data-action="session.resume" data-id="${s.id}">${icon('play', 'sm')}Resume</button>`);
  if (s.state === 'awaiting_input') b.push(`<button class="btn" data-action="session.close" data-id="${s.id}">${icon('check', 'sm')}Close session</button>`);
  if (isOpen(s) && !['cancelling'].includes(s.state)) b.push(`<button class="btn danger" data-action="session.cancel" data-id="${s.id}">${icon('stop', 'sm')}Cancel</button>`);
  return b.join('');
}

// Every field is escaped: in production log text comes from agents (untrusted).
const logLine = (l) => `<div class="log-line"><span class="ts">${esc(clock(l.ts))}</span><span class="k k-${esc(l.kind)}">${esc(l.kind)}</span><span>${esc(l.text)}</span></div>`;

export const sessionDetail = {
  title: (id) => {
    const s = session(id);
    return [{ label: 'Sessions', href: '#/sessions' }, { label: s?.title ?? 'Not found' }];
  },
  render: (id) => {
    const s = session(id);
    if (!s) return `<div class="empty">Session not found. <a href="#/sessions"><u>Back to sessions</u></a></div>`;
    return `
      <div data-region="head"></div>
      <div id="sess-requests" class="stack mt"></div>
      <div class="split mt">
        <div class="stack">
          <section class="card card-pad" data-region="progress"></section>
          <div data-region="orch"></div>
          <div data-region="participants"></div>
          <section class="card">
            <div class="card-head"><h2>Live log</h2><span class="small muted" data-region="logmeta"></span></div>
            <div class="card-body">
              <div class="console" id="console" role="log" aria-live="polite" aria-label="Session log"></div>
              <div class="console-bar" data-region="queued"></div>
              <form class="composer mt-s" data-form="instruction" data-id="${s.id}">
                <textarea class="input" name="text" rows="1" placeholder="Send an instruction…" title="⌘/Ctrl + Enter to send" aria-label="Instruction" ${isOpen(s) ? '' : 'disabled'}></textarea>
                <button class="btn primary" type="submit" ${isOpen(s) ? '' : 'disabled'}>${icon('send', 'sm')}Send</button>
              </form>
              <div class="tiny faint mt-s" data-region="composerhint"></div>
            </div>
          </section>
        </div>
        <div class="stack">
          <section class="card"><div class="card-head"><h2>Reports</h2></div><div class="card-body" data-region="reports"></div></section>
          <div data-region="tree"></div>
          <section class="card"><div class="card-head"><h2>Details</h2></div><div class="card-body" data-region="details"></div></section>
        </div>
      </div>`;
  },
  regions: {
    head: (id) => {
      const s = session(id);
      const n = node(s.nodeId);
      const acc = account(s.accountId);
      return `<div class="page-head" style="margin-bottom:0"><div class="grow">
          <div class="row wrap" style="gap:10px"><h1 class="truncate">${esc(s.title)}</h1>${statePill(s)}${s.interactive ? '<span class="pill outline">interactive</span>' : ''}${s.role === 'orchestrator' ? `<span class="pill accent">${icon('branch')}orchestrator · ${esc(n?.name ?? 'unplaced')}</span>` : ''}</div>
          <p class="row wrap" style="gap:0"><a href="#/nodes/${n?.id ?? ''}"><u>${esc(n?.name ?? 'unassigned')}</u></a><span class="chip-sep"></span><a href="#/accounts/${acc.id}"><u>${esc(acc.label)}</u></a><span class="chip-sep"></span>${modeBadge(s.mode, true)}<span class="chip-sep"></span>${esc(s.agent)} · ${esc(s.model)}<span class="chip-sep"></span><a href="#/projects/${s.projectId}"><u>${esc(project(s.projectId)?.name)}</u></a><span class="chip-sep"></span>started ${rel(s.startedAt)}</p>
        </div><div class="row wrap">${actions(s)}</div></div>`;
    },
    progress: (id) => {
      const s = session(id);
      const elapsed = (s.endedAt ?? Date.now()) - s.startedAt;
      const latest = [...s.logs].reverse().find((l) => l.kind === 'progress' || l.kind === 'assistant');
      return `<div class="row between"><h2>Progress</h2><span class="num muted small">${pct(s.progress)} · step ${s.step}/${s.total} · ${dur(elapsed)}</span></div>
        <div class="mt-s">${progressBar(s.progress, s.state === 'paused' || s.state === 'queued' ? 'warn' : s.state === 'failed' ? 'crit' : s.state === 'completed' ? 'good' : '')}</div>
        ${latest ? `<p class="mt-s small"><span class="muted">Latest:</span> ${esc(latest.text)}</p>` : ''}
        ${explain(s) ? `<div class="mt-s">${explain(s)}</div>` : ''}`;
    },
    participants: (id) => participantsPanel(session(id)),
    orch: (id) => {
      const s = session(id);
      const root = rootOf(s);
      if (root.role !== 'orchestrator') return '';
      const h = orchestratorHealth(root);
      const n = node(root.nodeId);
      const acc = account(root.accountId);
      const o = root.orchestration ?? {};
      const isRoot = root.id === s.id;
      if (!isRoot) {
        return `<section class="card card-pad"><div class="row wrap"><span class="pill outline">${icon('branch')}part of a task</span><span class="grow">Orchestrated by <a href="#/sessions/${root.id}"><u>${esc(root.title)}</u></a> on <b>${esc(n?.name ?? '?')}</b></span><span class="pill ${h.cls}">${esc(h.label)}</span></div>
          ${h.status === 'unreachable' ? `<p class="small muted mt-s">The orchestrator is unreachable, but this session keeps running on its own node. Its results are stored in the Hub for whoever orchestrates next.</p>` : ''}</section>`;
      }
      const targets = h.status === 'unreachable' || h.status === 'healthy' || h.status === 'paused' ? handoffTargets(root) : [];
      const same = targets.find((t) => t.sameAccount);
      const banner = h.status === 'unreachable'
        ? `<div class="notice crit mt-s">${icon('wifiOff', 'sm')}<span><b>Orchestrator unreachable</b> since ${rel(h.since)}. Child sessions keep running (policy: continue). ${same ? `Automatic handoff to <b>${esc(same.node.name)}</b> (same account) after the grace period.` : 'No other node has the same account online — handing off to another account needs your decision.'}</span></div>`
        : h.status === 'handed_off' ? `<div class="notice neutral mt-s">${icon('branch', 'sm')}<span>This orchestrator was handed off. <a href="#/sessions/${root.handedOffTo}"><u>Open the new orchestrator</u></a>.</span></div>` : '';
      return `<section class="card"><div class="card-head"><div class="grow"><h2>Orchestrator</h2><div class="sub">Plans and coordinates; child sessions run independently on their nodes</div></div><span class="pill ${h.cls}">${esc(h.label)}</span></div>
        <div class="card-body">
          <div class="grid cols-3 keep-2 small" style="gap:10px">
            <div><div class="muted">Runs on</div><b><a href="#/nodes/${n?.id ?? ''}"><u>${esc(n?.name ?? '—')}</u></a></b> <span class="muted">${esc(root.model)}</span></div>
            <div><div class="muted">Account</div><b>${esc(acc.label)}</b> ${modeBadge(acc.mode)}</div>
            <div><div class="muted">Last checkpoint to Hub</div><b>${o.checkpointAt ? rel(o.checkpointAt) : '—'}</b> <span class="muted">plan + decisions</span></div>
          </div>
          <div class="small muted mt-s">If it fails: children <b>${o.orphanPolicy === 'pause' ? 'pause' : 'keep running'}</b> · automatic handoff only to <b>the same account on another node</b> · another account needs you${root.handoffFrom ? ` · <a href="#/sessions/${root.handoffFrom}"><u>handed off from previous orchestrator</u></a>` : ''}</div>
          ${banner}
          ${!root.handedOffTo && !['completed', 'failed', 'cancelled', 'lost'].includes(root.state) ? `<div class="row mt-s"><button class="btn sm ${h.status === 'unreachable' ? 'primary' : ''}" data-action="orch.handoff" data-id="${root.id}" ${targets.length ? '' : 'disabled title="No other eligible node online"'}>${icon('branch', 'sm')}Hand off…</button><span class="tiny faint">${targets.length} possible target${targets.length === 1 ? '' : 's'}</span></div>` : ''}
        </div></section>`;
    },
    logmeta: (id) => {
      const s = session(id);
      return `${s.logs.length} lines · ${s.events} events · seq deduplicated`;
    },
    queued: (id) => {
      const s = session(id);
      return s.queuedInstructions.map((q) => `<span class="pill accent" title="Delivered after the current turn">${icon('clock')}queued: ${esc(q.text.slice(0, 48))}</span>`).join('');
    },
    composerhint: (id) => {
      const s = session(id);
      if (!isOpen(s)) return 'This session has ended. Start a new session to continue the work.';
      if (s.state === 'awaiting_input') return 'Delivered immediately: starts a new turn with --resume (same conversation).';
      if (s.state === 'paused') return 'Delivered when the session resumes.';
      if (s.state === 'awaiting_answer' || s.state === 'awaiting_approval') return 'Answer the request above first; a message here is delivered after it resumes.';
      return 'Delivered after the current turn finishes (no mid-turn interruption). ⌘/Ctrl + Enter to send.';
    },
    reports: (id) => {
      const s = session(id);
      if (!s.reports.length) return '<p class="muted small">No reports yet. Interim reports appear here while the agent works.</p>';
      return `<div class="timeline">${[...s.reports].reverse().map((r) => {
        const idx = s.reports.indexOf(r);
        return `<div class="tl-item ${r.kind === 'final' ? 'final' : ''}"><div class="when">${r.kind === 'final' ? 'Final' : 'Interim'} · ${rel(r.ts)}</div>
          <div class="body"><a href="#/reports/${s.id}/${idx}"><b>${esc(r.title)}</b></a><div class="small muted" style="white-space:pre-line">${esc(r.body.replace(/\*\*/g, '').slice(0, 220))}${r.body.length > 220 ? '…' : ''}</div></div></div>`;
      }).join('')}</div>`;
    },
    tree: (id) => {
      const s = session(id);
      // Children are shown in Participants (grouped by node); here only the link up to the parent.
      const parent = s.parentId ? session(s.parentId) : null;
      if (!parent) return '';
      return `<section class="card"><div class="card-head"><h2>Parent session</h2></div><div class="card-body stack tight">
        <a class="child" href="#/sessions/${parent.id}">${statePill(parent)}<span class="truncate">${esc(parent.title)}</span></a></div></section>`;
    },
    details: (id) => {
      const s = session(id);
      const n = node(s.nodeId);
      const acc = account(s.accountId);
      const rows = [
        ['Node', n ? `${esc(n.name)} · ${esc(n.os)}` : '—'],
        ['Workspace', n ? `<code>${esc(n.policy.workspaceRoots[0])}/${esc(project(s.projectId)?.name)}</code>` : '—'],
        ['Credential', s.mode === 'hub_api' ? 'Session gateway token (revoked when paused/ended)' : `Local login <code>${esc(n?.logins.find((l) => l.accountId === acc.id)?.localRef ?? '—')}</code> · never leaves the node`],
        ['Native session', `<code>${esc(s.id.replace('s-', ''))}-4f1c…</code>`],
        ['Tokens', `${tok(s.tokens.input)} in · ${tok(s.tokens.output)} out · ${tok(s.tokens.cacheRead)} cache`],
        ['Cost', s.costUsd != null ? usd(s.costUsd) : 'included in subscription'],
        ['Events', `${s.events} (seq 1…${s.events}, exactly once)`],
      ];
      return `<table class="table" style="font-size:12.5px">${rows.map(([k, v]) => `<tr><td class="muted" style="padding:6px 0;width:110px">${k}</td><td style="padding:6px 0">${v}</td></tr>`).join('')}</table>`;
    },
  },
  mount: (root, id) => {
    const s = session(id);
    if (!s) return null;
    const con = root.querySelector('#console');
    let shown = 0;
    const paint = () => {
      const cur = session(id);
      if (!cur || cur.logs.length === shown) return;
      const atBottom = con.scrollHeight - con.scrollTop - con.clientHeight < 40;
      con.insertAdjacentHTML('beforeend', cur.logs.slice(shown).map(logLine).join(''));
      shown = cur.logs.length;
      if (atBottom) con.scrollTop = con.scrollHeight;
    };
    paint();
    con.scrollTop = con.scrollHeight;
    const reqs = root.querySelector('#sess-requests');
    const paintReqs = () => reconcile(reqs, state.approvals.filter((a) => a.sessionId === id && a.status === 'pending'), (a) => requestCard(a, { showSession: false }));
    paintReqs();
    const unsubReqs = subscribe(paintReqs);
    const ta = root.querySelector('[data-form=instruction] textarea');
    ta?.addEventListener('input', () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(160, ta.scrollHeight)}px`; });
    const unsub = subscribe(paint);
    return () => { unsub(); unsubReqs(); };
  },
};
