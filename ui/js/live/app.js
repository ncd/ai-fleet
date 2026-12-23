// LIVE mode app: real data from the Hub that served this page. No mock data, no simulator.
// Screens grow with the backend milestones (R2/R3); anything not backed by the Hub is not shown.
import { call, token, signIn, AuthError } from './client.js';
import { esc, icon, rel, statePill, modeBadge } from '../ui.js';
import { views, manualSessionModal, submitManualSession } from './views.js';
import { orchestrateModal, submitOrchestrate } from './jobs.js';
import { inboxCount } from './inbox.js';

const $ = (id) => document.getElementById(id);
const state = { nodes: [], sessions: [], accounts: [], caps: [], approvals: [], reports: [], jobs: [], lastOk: 0, error: null };
let current = null;
const lastHtml = new Map();

// ───────── chrome ─────────
function chrome() {
  const badge = $('mode-badge');
  badge.className = 'mode-badge live';
  badge.textContent = `LIVE · ${location.host}`;
  badge.title = 'Connected to a real Hub. Everything shown comes from real nodes and sessions.';
  document.querySelector('.search-btn')?.setAttribute('hidden', '');
  // LIVE top bar: Orchestrate (goal only). Manual sessions live under Sessions → Advanced.
  const nb = document.querySelector('.topbar [data-action="new-session"]');
  if (nb && !nb.dataset.live) {
    nb.dataset.live = 'orchestrate';
    nb.removeAttribute('data-action');
    nb.setAttribute('aria-label', 'Orchestrate');
    nb.title = 'Orchestrate: give a goal; the orchestrator plans and dispatches the work';
    nb.innerHTML = `${icon('branch', 'sm')}<span class="hide-m">Orchestrate</span>`;
  }
  $('demo').hidden = true;
  const sec = location.hash.replace(/^#\/?/, '').split('/')[0];
  const waiting = inboxCount(state);
  const nav = [['', 'home', 'Dashboard'], ['jobs', 'branch', 'Jobs'], ['tasks', 'sessions', 'Sessions'], ['inbox', 'approvals', waiting ? `Inbox (${waiting})` : 'Inbox'], ['nodes', 'nodes', 'Nodes']];
  set('nav', nav.map(([h, ic, l]) => `<a class="nav-item ${sec === h || (h === 'tasks' && sec === 'sessions') ? 'active' : ''}" href="#/${h}" title="${l}">${icon(ic)}<span class="nav-label">${l}</span></a>`).join(''));
  set('tabbar', nav.map(([h, ic, l]) => `<a class="tab ${sec === h ? 'active' : ''}" href="#/${h}">${icon(ic)}${l}</a>`).join('')
    + `<button class="tab" data-live="signout" style="background:none;border:0">${icon('x')}Sign out</button>`);
  const ok = Date.now() - state.lastOk < 6000;
  set('sidebar-foot', `<div class="row"><span class="dot ${ok ? 'pulse' : 'crit'}"></span><b class="small">${ok ? 'Hub connected' : 'Hub unreachable'}</b></div>
    <div class="tiny muted mt-s">${esc(location.host)} · ${state.nodes.filter((n) => n.online).length}/${state.nodes.length} nodes online</div>
    <button class="btn sm ghost mt-s" data-live="signout">Sign out</button>`);
  set('crumbs', (current?.title?.() ?? []).map((c, i, a) => (c.href && i < a.length - 1 ? `<a href="${c.href}">${esc(c.label)}</a><span class="sep">/</span>` : `<span class="title truncate">${esc(c.label)}</span>`)).join(''));
  const t = localStorage.getItem('fleet-theme') ?? 'system';
  set('theme-btn', icon(t === 'dark' ? 'moon' : t === 'light' ? 'sun' : 'monitor'));
}

function set(id, html) {
  const el = $(id);
  if (el && lastHtml.get(id) !== html) {
    lastHtml.set(id, html);
    el.innerHTML = html;
  }
}

// ───────── login ─────────
function loginScreen(error = '') {
  // Full-page sign-in: nothing of the app (navigation, data) is shown until the Hub accepts the token.
  document.body.classList.add('signed-out');
  const brand = document.querySelector('.sidebar .brand-mark')?.outerHTML ?? '';
  $('content').innerHTML = `<section class="card card-pad login">
    <div class="login-brand">${brand}<div>AI Fleet<small>personal AI infrastructure</small></div></div>
    <h1>Connect to this Hub</h1>
    <p class="muted mt-s">LIVE mode shows your real fleet. Paste the owner token from the Hub machine
    (<code>owner.token</code> in the Hub's data directory, e.g. <code>.fleet/owner.token</code>).
    It is kept only in this tab's session storage and sent only to this Hub.</p>
    <p class="small muted mt-s">${icon('lock', 'sm')} ${esc(location.host)}</p>
    <form id="login" class="stack mt">
      <input class="input" type="password" name="token" autocomplete="off" autofocus required placeholder="fus_…" aria-label="Owner token">
      ${error ? `<div class="notice crit">${icon('alert', 'sm')}<span>${esc(error)}</span></div>` : ''}
      <button class="btn primary" type="submit">Connect</button>
    </form></section>`;
  $('login').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = e.target.token;
    try {
      await signIn(input.value.trim());
      input.value = '';
      start();
    } catch (err) {
      loginScreen(err instanceof AuthError ? err.message : `Could not reach the Hub: ${err.message}`);
    }
  });
}

// ───────── data + routing ─────────
async function poll() {
  try {
    const [nodes, sessions, accounts, caps, approvals, reports] = await Promise.all([call('fleet_nodes_list'), call('session_list'), call('accounts_list'),
      call('fleet_capabilities'), call('approval_list', {}), call('report_list', { limit: 20 })]);
    const jobs = await call('job_list', {});
    Object.assign(state, { nodes, sessions, accounts, caps, approvals, reports, jobs, lastOk: Date.now(), error: null });
  } catch (err) {
    if (err instanceof AuthError) return loginScreen('Your session ended. Connect again.');
    state.error = err.message;
  }
  render();
}

function resolve() {
  const path = location.hash.replace(/^#\/?/, '').replace(/\/$/, '');
  for (const v of views) {
    const m = path.match(v.route);
    if (m) return { view: v, params: m.slice(1) };
  }
  return { view: views[0], params: [] };
}

let routeKey = '';
function render() {
  if (!token.get()) return;
  const { view, params } = resolve();
  const key = `${view.route}|${params.join('/')}`;
  const ctx = { state, call, params, refresh: poll };
  if (key !== routeKey) {
    current?.unmount?.();
    routeKey = key;
    current = { ...view, title: () => view.title(ctx) };
    $('content').innerHTML = view.render(ctx);
    lastHtml.clear();
    view.mount?.($('content'), ctx);
    current.unmount = () => view.unmount?.();
  }
  for (const el of document.querySelectorAll('#content [data-region]')) {
    const fn = view.regions?.[el.dataset.region];
    if (!fn) continue;
    const html = fn(ctx);
    const k = `r:${el.dataset.region}`;
    if (lastHtml.get(k) !== html) {
      lastHtml.set(k, html);
      el.innerHTML = html;
    }
  }
  chrome();
}

function start() {
  document.body.classList.remove('signed-out');
  window.addEventListener('hashchange', () => { routeKey = ''; render(); });
  poll();
  setInterval(() => { if (!document.hidden) poll(); }, 1500);
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-live]');
  if (!el) return;
  if (el.dataset.live === 'orchestrate') return orchestrateModal(state.caps);
  if (el.dataset.live === 'orch-submit') return submitOrchestrate({ call, state, refresh: poll });
  if (el.dataset.live === 'advanced-run') return manualSessionModal({ state });
  if (el.dataset.live === 'nt-submit') return submitManualSession({ call, state });
  if (el.dataset.live === 'modal-close' || (el.dataset.live === 'modal-backdrop' && e.target === el)) { document.getElementById('overlay').innerHTML = ''; return; }
  if (el.dataset.live === 'signout') {
    token.clear();
    location.hash = '#/';
    location.reload();
  }
  current?.onClick?.(el, { state, call, refresh: poll });
});
document.getElementById('theme-btn').addEventListener('click', () => {
  const order = ['system', 'light', 'dark'];
  const next = order[(order.indexOf(localStorage.getItem('fleet-theme') ?? 'system') + 1) % 3];
  localStorage.setItem('fleet-theme', next);
  if (next === 'system') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', next);
  chrome();
});

const saved = localStorage.getItem('fleet-theme');
if (saved && saved !== 'system') document.documentElement.setAttribute('data-theme', saved);
chrome();
if (token.get()) start();
else loginScreen();

