import { state, subscribe, emit, pendingApprovals, session, node, account, project, accountAvailable, setTheme,
  pauseSession, resumeSession, cancelSession, closeSession, sendInstruction, decideApproval, createSession,
  setDraining, revokeNode, setNodeOnline, saveAccountPolicy, registerAccount, toast } from './store.js';
import { startSim, exhaust, resetAccount, requestApproval } from './sim.js';
import { esc, icon, modeBadge, pct, dur, codeBlock } from './ui.js';
import dashboard from './views/dashboard.js';
import { sessionsList, sessionDetail } from './views/sessions.js';
import approvals from './views/approvals.js';
import { nodesList, nodeDetail } from './views/nodes.js';
import { projectsList, projectDetail, reportView } from './views/projects.js';
import { accountsList, accountDetail } from './views/accounts.js';
import cli from './views/cli.js';

// ───────── routing ─────────
const routes = [
  [/^$/, dashboard], [/^sessions$/, sessionsList], [/^sessions\/([\w-]+)$/, sessionDetail],
  [/^approvals$/, approvals], [/^nodes$/, nodesList], [/^nodes\/([\w-]+)$/, nodeDetail],
  [/^projects$/, projectsList], [/^projects\/([\w-]+)$/, projectDetail], [/^reports\/([\w-]+)\/(\d+)$/, reportView],
  [/^accounts$/, accountsList], [/^accounts\/([\w-]+)$/, accountDetail], [/^cli$/, cli],
];

let current = { view: dashboard, params: [], cleanup: null };
const lastHtml = new Map();

function resolve() {
  const path = location.hash.replace(/^#\/?/, '').replace(/\/$/, '');
  for (const [re, view] of routes) {
    const m = path.match(re);
    if (m) return { view, params: m.slice(1) };
  }
  return { view: dashboard, params: [] };
}

function navigate() {
  current.cleanup?.();
  const { view, params } = resolve();
  current = { view, params, cleanup: null };
  lastHtml.clear();
  const content = document.getElementById('content');
  content.innerHTML = view.render(...params);
  window.scrollTo(0, 0);
  refresh();
  current.cleanup = view.mount?.(content, ...params) ?? null;
}

// Regions: [data-region] blocks re-render only when their HTML changes.
function refresh() {
  renderChrome();
  const regions = current.view.regions ?? {};
  for (const el of document.querySelectorAll('#content [data-region]')) {
    const fn = regions[el.dataset.region];
    if (!fn) continue;
    const html = fn(...current.params);
    if (lastHtml.get(el.dataset.region) !== html) {
      lastHtml.set(el.dataset.region, html);
      el.innerHTML = html;
    }
  }
  renderToasts();
  renderDemo();
}

// ───────── chrome ─────────
const NAV = [
  ['', 'home', 'Dashboard'], ['sessions', 'sessions', 'Sessions'], ['approvals', 'approvals', 'Approvals'],
  ['nodes', 'nodes', 'Nodes'], ['projects', 'projects', 'Projects & Reports'], ['accounts', 'accounts', 'Accounts & Quota'],
];
const TABS = [['', 'home', 'Home'], ['sessions', 'sessions', 'Sessions'], ['approvals', 'approvals', 'Approvals'], ['nodes', 'nodes', 'Nodes'], ['more', 'more', 'More']];

function section() {
  return location.hash.replace(/^#\/?/, '').split('/')[0];
}

function renderChrome() {
  const sec = section();
  const pending = pendingApprovals().length;
  const live = state.sessions.filter((s) => ['running', 'resuming', 'assigned'].includes(s.state)).length;
  const online = state.nodes.filter((n) => n.online).length;
  const nav = NAV.map(([href, ic, label]) => {
    const badge = href === 'approvals' && pending ? `<span class="badge">${pending}</span><span class="dot-badge on"></span>` : '';
    return `<a class="nav-item ${sec === href ? 'active' : ''}" href="#/${href}" title="${label}">${icon(ic)}<span class="nav-label">${label}</span>${badge}</a>`;
  }).join('');
  setHtml('nav', nav + `<div class="nav-sep"></div><a class="nav-item ${sec === 'cli' ? 'active' : ''}" href="#/cli" title="CLI">${icon('terminal')}<span class="nav-label">CLI & agent</span></a>`);
  setHtml('sidebar-foot', `<div class="row"><span class="dot pulse"></span><b class="small">Hub ${state.hub.version}</b></div>
    <div class="tiny muted mt-s">on ${esc(state.hub.host)} · up ${dur(Date.now() - state.hub.startedAt)}</div>
    <div class="tiny muted">${online}/${state.nodes.length} nodes · ${live} running</div>`);
  const crumbs = current.view.title?.(...current.params) ?? [];
  setHtml('crumbs', crumbs.map((c, i) => (c.href && i < crumbs.length - 1 ? `<a href="${c.href}">${esc(c.label)}</a><span class="sep">/</span>` : `<span class="title truncate">${esc(c.label)}</span>`)).join(''));
  const themeIcon = state.ui.theme === 'dark' ? 'moon' : state.ui.theme === 'light' ? 'sun' : 'monitor';
  setHtml('theme-btn', icon(themeIcon));
  setHtml('tabbar', TABS.map(([href, ic, label]) => {
    const active = href === 'more' ? ['projects', 'accounts', 'cli'].includes(sec) : sec === href;
    const badge = href === 'approvals' && pending ? `<span class="badge">${pending}</span>` : '';
    return href === 'more'
      ? `<button class="tab ${active ? 'active' : ''}" data-action="more" style="background:none;border:0">${icon(ic)}${label}</button>`
      : `<a class="tab ${active ? 'active' : ''}" href="#/${href}">${icon(ic)}${label}${badge}</a>`;
  }).join(''));
  document.title = pending ? `(${pending}) AI Fleet` : 'AI Fleet';
}

function setHtml(id, html) {
  const el = document.getElementById(id);
  if (el && lastHtml.get(`#${id}`) !== html) {
    lastHtml.set(`#${id}`, html);
    el.innerHTML = html;
  }
}

function renderToasts() {
  setHtml('toasts', state.toasts.map((t) => `<div class="toast">${icon(t.icon)}<span>${esc(t.text)}</span></div>`).join(''));
}

function renderDemo() {
  const u = state.ui;
  if (!u.demoOpen) {
    setHtml('demo', `<button class="btn sm" data-action="demo.toggle">${icon('bolt', 'sm')}Demo</button>`);
    document.getElementById('demo').className = 'demo min';
    return;
  }
  document.getElementById('demo').className = 'demo';
  setHtml('demo', `<div class="row between"><b>${icon('bolt', 'sm')} Demo controls</b><button class="btn ghost sm icon-only" data-action="demo.toggle" aria-label="Minimize">${icon('x', 'sm')}</button></div>
    <div class="row between"><span class="muted">Simulation</span><span class="row"><button class="btn sm" data-action="demo.run">${u.simRunning ? icon('pause', 'sm') + 'Pause' : icon('play', 'sm') + 'Run'}</button>
      <div class="seg">${[1, 3].map((s) => `<button class="${u.speed === s ? 'on' : ''}" data-action="demo.speed" data-v="${s}">${s}×</button>`).join('')}</div></span></div>
    <div class="row wrap">
      <button class="btn sm" data-action="demo.exhaust">Exhaust Claude Max</button>
      <button class="btn sm" data-action="demo.reset">Fast-forward resets</button>
      <button class="btn sm" data-action="demo.approval">New approval</button>
      <button class="btn sm" data-action="demo.macbook">${node('n-macbook').online ? 'Disconnect macbook' : 'Reconnect macbook'}</button>
      <button class="btn sm" data-action="demo.studio">${node('n-studio').online ? 'Disconnect studio' : 'Reconnect studio'}</button>
    </div>`);
}

// ───────── modals ─────────
const overlay = () => document.getElementById('overlay');
export function openModal(html, onOpen) {
  const o = overlay();
  o.innerHTML = `<div class="overlay" data-action="modal.backdrop">${html}</div>`;
  onOpen?.(o);
  o.querySelector('[autofocus]')?.focus();
}
export function closeModal() {
  overlay().innerHTML = '';
}

function confirmModal({ title, body, confirm, danger = false, onConfirm }) {
  openModal(`<div class="modal" role="dialog" aria-modal="true"><div class="modal-head"><h2>${esc(title)}</h2></div>
    <div class="modal-body"><p class="muted">${body}</p></div>
    <div class="modal-foot"><button class="btn" data-action="modal.close">Keep</button><button class="btn ${danger ? 'danger solid' : 'primary'}" id="confirm-ok" autofocus>${esc(confirm)}</button></div></div>`,
  (o) => o.querySelector('#confirm-ok').addEventListener('click', () => { closeModal(); onConfirm(); }));
}

function newSessionModal(preset = {}) {
  const accs = state.accounts;
  const render = (f) => {
    const acc = account(f.accountId);
    const avail = accountAvailable(acc);
    const eligible = state.nodes.filter((n) => n.online && !n.draining && n.policy.allowedModes.includes(acc.mode)
      && (acc.mode === 'hub_api' || n.logins.some((l) => l.accountId === acc.id)));
    if (!eligible.some((n) => n.id === f.nodeId)) f.nodeId = eligible[0]?.id ?? '';
    const agents = acc.provider === 'openai' ? [['codex', 'GPT-5.5 Codex']] : [['claude-code', 'Opus 5.5'], ['claude-code', 'Sonnet 5.5'], ['claude-code', 'Haiku 5.5']];
    const reset = acc.windows.find((w) => w.status === 'rejected');
    return `<div class="modal wide" role="dialog" aria-modal="true" aria-labelledby="ns-title">
      <div class="modal-head"><h2 id="ns-title">New session</h2><button class="btn ghost icon-only" data-action="modal.close" aria-label="Close">${icon('x')}</button></div>
      <form data-form="new-session" class="modal-body">
        <div class="field"><label for="ns-prompt">What should the agent do?</label>
          <textarea id="ns-prompt" class="input" name="prompt" required autofocus placeholder="e.g. Upgrade the test runner and fix any failures">${esc(f.prompt ?? '')}</textarea></div>
        <div class="grid cols-2">
          <div class="field"><label>Project</label><select class="input" name="projectId">${state.projects.map((p) => `<option value="${p.id}" ${p.id === f.projectId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></div>
          <div class="field"><label>Account</label><select class="input" name="accountId" data-change="ns-rerender">${accs.map((a) => `<option value="${a.id}" ${a.id === f.accountId ? 'selected' : ''}>${esc(a.label)} — ${a.mode === 'hub_api' ? 'B · API' : 'A · subscription'}${accountAvailable(a) ? '' : ' (exhausted)'}</option>`).join('')}</select></div>
          <div class="field"><label>Node</label><select class="input" name="nodeId" ${eligible.length ? '' : 'disabled'}>${eligible.map((n) => `<option value="${n.id}" ${n.id === f.nodeId ? 'selected' : ''}>${esc(n.name)} · ${esc(n.os)}</option>`).join('') || '<option>No eligible node online</option>'}</select>
            <span class="hint">${acc.mode === 'hub_api' ? 'Any online node whose local policy allows hub_api.' : `Only nodes where ${esc(acc.label)} is logged in.`}</span></div>
          <div class="field"><label>Agent · model</label><select class="input" name="agentModel">${agents.map(([a, m]) => `<option value="${a}|${m}">${a} · ${m}</option>`).join('')}</select></div>
        </div>
        <label class="row" style="gap:10px"><button type="button" class="switch ${f.interactive ? 'on' : ''}" data-action="ns-interactive" role="switch" aria-checked="${!!f.interactive}"></button>
          <span><b>Interactive</b> <span class="muted small">— after each turn it waits for your instruction instead of finishing</span></span></label>
        ${avail ? `<div class="notice neutral">${icon('shield', 'sm')}<span>${acc.mode === 'hub_api' ? 'Runs with a session-scoped gateway token; the API key never reaches the node.' : 'Runs with the login on that node. AI Fleet never sees or moves the credential.'}</span></div>`
          : `<div class="notice warn">${icon('gauge', 'sm')}<span><b>${esc(acc.label)} is exhausted</b> (${esc(reset?.label)} window, resets in ${dur(reset.resetsAt - Date.now())}). The session will be <b>queued</b> and start at reset. AI Fleet does not switch to another personal account automatically.</span></div>`}
      </form>
      <div class="modal-foot"><button class="btn" data-action="modal.close">Cancel</button><button class="btn primary" data-action="ns-submit" ${eligible.length || !avail ? '' : 'disabled'}>${icon('send', 'sm')}${avail ? 'Dispatch' : 'Queue for reset'}</button></div></div>`;
  };
  const f = { projectId: preset.projectId ?? 'p-fleet', accountId: preset.accountId ?? 'acc-claude-personal', interactive: true, prompt: '' };
  const paint = () => {
    const o = overlay();
    const prompt = o.querySelector('[name=prompt]')?.value;
    if (prompt !== undefined) f.prompt = prompt;
    openModal(render(f));
  };
  newSessionModal.state = f;
  newSessionModal.paint = paint;
  openModal(render(f));
}

function addNodeModal() {
  const code = Math.random().toString(36).slice(2, 6).toUpperCase() + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
  openModal(`<div class="modal wide" role="dialog" aria-modal="true"><div class="modal-head"><h2>Add a node</h2><button class="btn ghost icon-only" data-action="modal.close" aria-label="Close">${icon('x')}</button></div>
    <div class="modal-body">
      <p class="muted">The Native Agent is headless. Install it on the machine and enroll it with this one-time code (valid 15 minutes).</p>
      <div class="field"><label>1 · Install</label>${codeBlock('curl -fsSL https://fleet.example/install.sh | sh   # macOS / Linux\niwr https://fleet.example/install.ps1 | iex           # Windows')}</div>
      <div class="field"><label>2 · Enroll</label>${codeBlock(`fleet-agent enroll --hub http://100.88.12.4:7700 --code ${code} --name my-machine`)}</div>
      <div class="field"><label>3 · Set the local policy (only editable on the machine)</label>${codeBlock('fleet-agent policy edit        # workspace roots, modes, max concurrency\nfleet-agent login claude --profile claude-personal   # optional: link a subscription login')}</div>
      <div class="notice info">${icon('clock', 'sm')}<span>Waiting for the node to connect… it appears in the list automatically.</span></div>
    </div><div class="modal-foot"><button class="btn primary" data-action="modal.close">Done</button></div></div>`);
}

function registerAccountModal() {
  const render = (mode) => `<div class="modal" role="dialog" aria-modal="true"><div class="modal-head"><h2>Register provider account</h2><button class="btn ghost icon-only" data-action="modal.close" aria-label="Close">${icon('x')}</button></div>
    <form data-form="register-account" class="modal-body">
      <div class="seg" style="align-self:flex-start">
        <button type="button" class="${mode === 'node_subscription' ? 'on' : ''}" data-action="ra-mode" data-v="node_subscription">A · Node subscription</button>
        <button type="button" class="${mode === 'hub_api' ? 'on' : ''}" data-action="ra-mode" data-v="hub_api">B · Hub API key</button></div>
      <input type="hidden" name="mode" value="${mode}">
      <div class="grid cols-2"><div class="field"><label>Provider</label><select class="input" name="provider"><option value="anthropic">Anthropic</option><option value="openai">OpenAI</option></select></div>
        <div class="field"><label>Label</label><input class="input" name="label" required placeholder="${mode === 'hub_api' ? 'Team API key' : 'Claude Max (personal)'}"></div></div>
      ${mode === 'hub_api'
        ? `<div class="field"><label>API key</label><input class="input" name="secret" type="password" required autocomplete="off" placeholder="sk-ant-…"><span class="hint">Write-only. Stored encrypted in the Hub; nodes only receive short-lived session tokens.</span></div>
           <div class="field"><label>Monthly budget (USD)</label><input class="input" name="budget" type="number" min="1" value="25"></div>
           <div class="notice neutral">${icon('accounts', 'sm')}<span>Shared with your tenant. Use for automation and team work.</span></div>`
        : `<div class="notice good">${icon('lock', 'sm')}<span><b>No secret here.</b> The login stays on each node. After registering, run <code>fleet-agent login claude --profile &lt;name&gt;</code> on every machine that should use it.</span></div>
           <div class="notice neutral">${icon('user', 'sm')}<span>Personal: only your sessions can use it. Never shared, never auto-switched.</span></div>`}
    </form><div class="modal-foot"><button class="btn" data-action="modal.close">Cancel</button><button class="btn primary" data-action="ra-submit">Register</button></div></div>`;
  registerAccountModal.render = render;
  openModal(render('node_subscription'));
}

function moreSheet() {
  openModal(`<div class="modal" role="dialog" aria-modal="true"><div class="modal-head"><h2>More</h2><button class="btn ghost icon-only" data-action="modal.close" aria-label="Close">${icon('x')}</button></div>
    <div class="modal-body" style="gap:4px">${[['projects', 'projects', 'Projects & Reports'], ['accounts', 'accounts', 'Accounts & Quota'], ['cli', 'terminal', 'CLI & agent']]
      .map(([h, ic, l]) => `<a class="nav-item" href="#/${h}" data-action="modal.close-nav">${icon(ic)}${l}</a>`).join('')}
      <div class="nav-sep"></div>
      <div class="row between"><span class="muted">Theme</span><div class="seg">${['system', 'light', 'dark'].map((t) => `<button class="${state.ui.theme === t ? 'on' : ''}" data-action="theme-set" data-v="${t}">${t}</button>`).join('')}</div></div>
    </div></div>`);
}

// ───────── command palette ─────────
function palette() {
  const items = [
    ...['Dashboard|#/', 'Sessions|#/sessions', 'Approvals|#/approvals', 'Nodes|#/nodes', 'Projects & Reports|#/projects', 'Accounts & Quota|#/accounts', 'CLI & agent|#/cli']
      .map((x) => { const [l, h] = x.split('|'); return { label: l, hint: 'Go to', href: h, ic: 'chevronR' }; }),
    { label: 'New session…', hint: 'Action', action: 'new', ic: 'plus' },
    { label: 'Add node…', hint: 'Action', action: 'node', ic: 'nodes' },
    ...state.sessions.map((s) => ({ label: s.title, hint: `Session · ${node(s.nodeId)?.name ?? 'queued'}`, href: `#/sessions/${s.id}`, ic: 'sessions' })),
    ...state.nodes.map((n) => ({ label: n.name, hint: `Node · ${n.os}`, href: `#/nodes/${n.id}`, ic: 'nodes' })),
    ...state.accounts.map((a) => ({ label: a.label, hint: 'Account', href: `#/accounts/${a.id}`, ic: 'accounts' })),
  ];
  let sel = 0;
  // Rank: label starts with query > label contains query > only the hint matches.
  const score = (i, q) => { const l = i.label.toLowerCase(); return l.startsWith(q) ? 0 : l.includes(q) ? 1 : i.hint.toLowerCase().includes(q) ? 2 : -1; };
  const list = (raw) => {
    const q = raw.trim().toLowerCase();
    if (!q) return items.slice(0, 12);
    return items.map((i, k) => ({ i, k, s: score(i, q) })).filter((x) => x.s >= 0).sort((a, b) => a.s - b.s || a.k - b.k).slice(0, 12).map((x) => x.i);
  };
  const paint = (q) => {
    const l = list(q);
    sel = Math.min(sel, Math.max(0, l.length - 1));
    overlay().querySelector('.pal-list').innerHTML = l.map((i, k) => `<div class="pal-item ${k === sel ? 'sel' : ''}" data-k="${k}">${icon(i.ic, 'sm')}<span class="truncate">${esc(i.label)}</span><span class="k">${esc(i.hint)}</span></div>`).join('') || '<div class="empty">No matches</div>';
    return l;
  };
  openModal(`<div class="modal palette" role="dialog" aria-modal="true"><input class="input" id="pal-q" placeholder="Search sessions, nodes, accounts, actions…" autofocus autocomplete="off"><div class="pal-list"></div></div>`, (o) => {
    const q = o.querySelector('#pal-q');
    let cur = paint('');
    const go = (i) => { closeModal(); if (i.href) location.hash = i.href; if (i.action === 'new') newSessionModal(); if (i.action === 'node') addNodeModal(); };
    q.addEventListener('input', () => { sel = 0; cur = paint(q.value); });
    q.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { sel = Math.min(sel + 1, cur.length - 1); cur = paint(q.value); e.preventDefault(); }
      if (e.key === 'ArrowUp') { sel = Math.max(sel - 1, 0); cur = paint(q.value); e.preventDefault(); }
      if (e.key === 'Enter' && cur[sel]) go(cur[sel]);
    });
    o.querySelector('.pal-list').addEventListener('click', (e) => { const k = e.target.closest('[data-k]')?.dataset.k; if (k !== undefined) go(cur[+k]); });
  });
}

// ───────── event delegation ─────────
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  const a = el.dataset.action;
  const id = el.dataset.id;
  switch (a) {
    case 'modal.backdrop': if (e.target === el) closeModal(); return;
    case 'modal.close': closeModal(); return;
    case 'modal.close-nav': closeModal(); return;
    case 'new-session': newSessionModal({ projectId: el.dataset.project, accountId: el.dataset.account }); return;
    case 'ns-interactive': newSessionModal.state.interactive = !newSessionModal.state.interactive; newSessionModal.paint(); return;
    case 'ns-submit': {
      const form = overlay().querySelector('[data-form=new-session]');
      if (!form.reportValidity()) return;
      const fd = Object.fromEntries(new FormData(form));
      const [agent, model] = fd.agentModel.split('|');
      const sid = createSession({ ...fd, agent, model, interactive: newSessionModal.state.interactive });
      closeModal();
      location.hash = `#/sessions/${sid}`;
      return;
    }
    case 'session.pause': pauseSession(id); return;
    case 'session.resume': resumeSession(id); return;
    case 'session.close': closeSession(id); toast('Session closed'); return;
    case 'session.cancel': {
      const s = session(id);
      confirmModal({ title: 'Cancel this session?', body: `“${esc(s.title)}” will be interrupted on ${esc(node(s.nodeId)?.name ?? 'the queue')}. Work done so far stays in the workspace.`, confirm: 'Cancel session', danger: true, onConfirm: () => cancelSession(id) });
      return;
    }
    case 'approval.approve': case 'approval.deny': {
      const comment = document.querySelector(`[data-comment-for="${id}"]`)?.value ?? '';
      const ap = state.approvals.find((x) => x.id === id);
      if (a === 'approval.approve' && ap?.risk === 'high') {
        confirmModal({ title: 'Approve a high-risk action?', body: `${esc(ap.title)}<br><br>This cannot be undone. (Production: confirmed with your passkey.)`, confirm: 'Approve', onConfirm: () => decideApproval(id, 'approved', comment) });
      } else decideApproval(id, a === 'approval.approve' ? 'approved' : 'denied', comment);
      return;
    }
    case 'node.add': addNodeModal(); return;
    case 'node.drain': setDraining(id, !node(id).draining); return;
    case 'node.revoke': confirmModal({ title: `Revoke ${node(id).name}?`, body: 'Its token is invalidated immediately and running sessions are lost. The machine must re-enroll.', confirm: 'Revoke node', danger: true, onConfirm: () => revokeNode(id) }); return;
    case 'account.register': registerAccountModal(); return;
    case 'ra-mode': openModal(registerAccountModal.render(el.dataset.v)); return;
    case 'ra-submit': {
      const form = overlay().querySelector('[data-form=register-account]');
      if (!form.reportValidity()) return;
      const fd = Object.fromEntries(new FormData(form));
      const aid = registerAccount(fd);
      closeModal();
      location.hash = `#/accounts/${aid}`;
      return;
    }
    case 'account.save': {
      const form = document.querySelector('[data-form=account-policy]');
      const fd = Object.fromEntries(new FormData(form));
      saveAccountPolicy(id, { pauseAtUtilization: Number(fd.pauseAt) / 100, maxConcurrentSessions: Number(fd.maxConc), fallbackCooldownMin: Number(fd.cooldown), ...(fd.budget ? { budgetUsd: Number(fd.budget) } : {}) });
      return;
    }
    case 'copy': navigator.clipboard?.writeText(el.dataset.text).catch(() => {}); toast('Copied to clipboard', 'copy'); return;
    case 'theme': { const order = ['system', 'light', 'dark']; setTheme(order[(order.indexOf(state.ui.theme) + 1) % 3]); toast(`Theme: ${state.ui.theme}`, 'sun'); return; }
    case 'theme-set': setTheme(el.dataset.v); moreSheet(); return;
    case 'palette': palette(); return;
    case 'more': moreSheet(); return;
    case 'filter': state.ui[el.dataset.key] = el.dataset.v; emit(); return;
    case 'demo.toggle': state.ui.demoOpen = !state.ui.demoOpen; emit(); return;
    case 'demo.run': state.ui.simRunning = !state.ui.simRunning; emit(); return;
    case 'demo.speed': state.ui.speed = Number(el.dataset.v); emit(); return;
    case 'demo.exhaust': { const acc = account('acc-claude-personal'); const w = acc.windows[0]; w.util = 1; w.status = 'rejected'; w.resetsAt = Date.now() + 45_000; exhaust(acc, w); emit(); return; }
    case 'demo.reset': for (const acc of state.accounts) for (const w of acc.windows) if (w.status === 'rejected') w.resetsAt = Date.now() + 2000; toast('Resets in 2 seconds', 'refresh'); emit(); return;
    case 'demo.approval': { const s = state.sessions.find((x) => x.role === 'orchestrator' && x.state === 'running') ?? state.sessions[0]; requestApproval(s); emit(); return; }
    case 'demo.macbook': setNodeOnline('n-macbook', !node('n-macbook').online); return;
    case 'demo.studio': setNodeOnline('n-studio', !node('n-studio').online); return;
    default: current.view.onAction?.(a, el, e);
  }
});

document.addEventListener('change', (e) => {
  const el = e.target.closest('[data-change]');
  if (!el) return;
  if (el.dataset.change === 'ns-rerender') {
    const f = newSessionModal.state;
    const form = overlay().querySelector('[data-form=new-session]');
    Object.assign(f, { accountId: el.value, projectId: form.projectId.value, prompt: form.prompt.value });
    newSessionModal.paint();
  } else current.view.onChange?.(el.dataset.change, el, e);
});

document.addEventListener('submit', (e) => {
  const form = e.target.closest('[data-form]');
  if (!form) return;
  e.preventDefault();
  if (form.dataset.form === 'instruction') {
    const ta = form.querySelector('textarea');
    sendInstruction(form.dataset.id, ta.value);
    ta.value = '';
  }
});

document.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); palette(); }
  if (e.key === 'Escape') closeModal();
  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && e.target.matches('[data-form=instruction] textarea')) {
    e.target.form.requestSubmit();
  }
});

// Tooltips for chart marks and anything with data-tip.
const tip = document.getElementById('tooltip');
document.addEventListener('pointerover', (e) => {
  const el = e.target.closest('[data-tip]');
  if (!el) { tip.classList.remove('show'); return; }
  tip.textContent = el.dataset.tip;
  tip.classList.add('show');
});
document.addEventListener('pointermove', (e) => {
  if (!tip.classList.contains('show')) return;
  const x = Math.min(e.clientX + 14, window.innerWidth - tip.offsetWidth - 8);
  const y = Math.max(8, e.clientY - tip.offsetHeight - 12);
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
});

// Visible error banner (prototype aid): never fail silently.
window.addEventListener('error', (e) => {
  const b = document.getElementById('errbar');
  b.hidden = false;
  b.textContent = `UI error: ${e.message}`;
});

// ───────── boot ─────────
const qs = new URLSearchParams(location.search);
if (qs.get('theme')) state.ui.theme = qs.get('theme'); // ?theme=dark|light for quick evaluation
if (state.ui.theme !== 'system') document.documentElement.setAttribute('data-theme', state.ui.theme);
if (qs.has('nodemo')) state.ui.demoOpen = false;
window.addEventListener('hashchange', navigate);
subscribe(refresh);
navigate();
startSim();
if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('./sw.js').catch(() => {});
// Exposed for quick inspection in DevTools.
window.fleet = { state, session, node, account, project, pct, modeBadge };
