// LIVE views. Only fields the Hub actually returns are shown — nothing is invented.
import { esc, icon, rel, statePill, modeBadge } from '../ui.js';
import { inboxView } from './inbox.js';
import { jobsView, jobView } from './jobs.js';

const isLive = (s) => ['running', 'assigned', 'resuming'].includes(s.state);
const nodeName = (state, id) => state.nodes.find((n) => n.id === id)?.name ?? (id ? id.slice(0, 8) : 'unassigned');

function nodeRow(n) {
  return `<a class="list-row" href="#/nodes/${esc(n.id)}">
    <span class="dot ${n.online ? 'pulse' : 'off'}"></span>
    <div class="grow"><div class="title-line">${esc(n.name)}</div>
      <div class="meta">${n.online ? 'online' : `offline · last seen ${n.lastSeenAt ? rel(n.lastSeenAt) : 'never'}`}<span class="chip-sep"></span>${n.activeSessions} active<span class="chip-sep"></span>drivers: ${esc(n.capabilities.agents.join(', ') || 'none')}</div></div>
    ${n.online ? '<span class="pill good">online</span>' : '<span class="pill neutral">offline</span>'}</a>`;
}

/** A human title: the task/job it belongs to — never the raw prompt of an orchestrator brief. */
export function sessionTitle(s) {
  if (s.task?.role === 'orchestrator') return `Orchestrator · ${s.task.job.title}`;
  if (s.task) return s.task.title;
  return s.spec.prompt.split('\n')[0].slice(0, 80) || 'Manual session';
}

function sessionRow(state, s) {
  const job = s.task ? `<span class="chip-sep"></span><span class="truncate">job ${esc(s.task.job.title.slice(0, 40))}</span>` : '<span class="chip-sep"></span><span>manual</span>';
  return `<a class="list-row" href="#/sessions/${esc(s.id)}">
    <div class="grow"><div class="title-line"><span class="truncate">${esc(sessionTitle(s))}</span>${s.task?.role === 'orchestrator' ? `<span class="pill accent">${icon('branch')}orchestrator</span>` : ''}${s.task && s.task.attempt > 1 ? `<span class="pill outline">attempt ${s.task.attempt}</span>` : ''}</div>
      <div class="meta"><span>${esc(nodeName(state, s.nodeId))}</span>${job}<span class="chip-sep"></span><span>${esc(s.spec.agent)}</span><span class="chip-sep"></span>${modeBadge(s.mode)}<span class="chip-sep"></span><span>${rel(s.createdAt)}</span></div></div>
    <div class="right">${statePill(s)}</div></a>`;
}

/** Login state reported by the node itself (metadata only — the Hub never sees the credential). */
/** O1 capability registry for one node: tools, labels, resources, permissions, AI availability. */
function capabilityCard(c) {
  if (!c) return '';
  const tools = c.tools.map((t) => `<span class="pill outline">${icon('terminal')}${esc(t.name)}${t.version ? ` ${esc(t.version)}` : ''}</span>`).join('') || '<span class="muted">none reported</span>';
  const labels = Object.entries(c.resources?.labels ?? {}).map(([k, v]) => `<span class="pill neutral">${esc(k)}=${esc(v)}</span>`).join('') || '<span class="muted">none</span>';
  const ai = c.ai.map((a) => `<div class="row wrap" style="gap:6px"><span class="pill ${a.available ? 'good' : 'warn'}">${icon(a.available ? 'check' : 'alert')}${esc(a.label)} · ${esc(a.drivers.join(', '))}</span>${a.available ? '' : `<span class="small muted">${esc(a.reason ?? '')}</span>`}</div>`).join('')
    || '<span class="muted">no AI account here — execution tasks only</span>';
  const r = c.resources;
  return `<section class="card mt"><div class="card-head"><h2>Capabilities</h2></div><div class="card-body small stack tight">
    <div><span class="muted">Drivers</span> ${c.drivers.map((d) => `<span class="pill outline">${esc(d.name)} · ${d.kind === 'ai' ? 'AI' : 'no AI'}</span>`).join('')}</div>
    <div><span class="muted">Tools</span> ${tools}</div>
    <div><span class="muted">Labels</span> ${labels}</div>
    ${r ? `<div class="muted">${esc(r.os)}/${esc(r.arch)} · ${r.cpus} CPUs · ${Math.round(r.memMb / 1024)} GB · network ${esc(c.permissions?.network ?? 'unknown')}</div>` : ''}
    <div><span class="muted">AI availability</span><div class="stack tight mt-s">${ai}</div></div>
  </div></section>`;
}

function loginLine(l) {
  const lg = l.login;
  const pill = !lg ? '<span class="pill outline">not checked</span>'
    : lg.eligible ? `<span class="pill good">${icon('check')}${lg.authMethod === 'none' ? 'no login needed' : `subscription${lg.plan ? ` · ${esc(lg.plan)}` : ''}`}</span>`
    : `<span class="pill crit">${icon('alert')}${lg.loggedIn ? `not a subscription login (${esc(lg.authMethod ?? '?')})` : 'not logged in'}</span>`;
  return `<div class="row small"><code>${esc(l.localRef)}</code><span class="muted">${esc(l.provider)}</span>${pill}${lg?.checkedAt ? `<span class="faint tiny">checked ${rel(lg.checkedAt)}</span>` : ''}</div>`;
}

/** The instruction composer: only an interactive session takes follow-up instructions. */
export function composerHtml(s) {
  if (!s) return '';
  if (!s.spec.interactive) return '<p class="small muted">This session runs one turn on its own. To give more work, start a new Orchestrate job.</p>';
  return `<form id="instr-form" class="stack tight mt-s">
    <textarea class="input mono" name="text" rows="5" aria-label="Instruction" placeholder="A task script for the next turn…"></textarea>
    <div class="row wrap"><button type="button" class="btn sm" data-live="tpl-follow">Use follow-up template</button><span class="grow"></span><button class="btn primary" type="submit">${icon('send', 'sm')}Send instruction</button></div>
    <div class="notice crit" id="instr-error" hidden></div>
  </form>`;
}

const empty = (text) => `<div class="empty">${icon('sessions')}<div>${esc(text)}</div></div>`;

export const views = [
  {
    route: /^$/,
    title: () => [{ label: 'Dashboard' }],
    render: () => `
      <div class="page-head"><div class="grow"><h1>Fleet overview</h1><p>Live data from this Hub. Updates every ~1.5 s.</p></div></div>
      <div class="grid cols-4 keep-2" data-region="stats"></div>
      <div class="split mt">
        <section class="card"><div class="card-head"><h2>Recent tasks</h2><a class="btn sm ghost" href="#/tasks">All ${icon('chevronR', 'sm')}</a></div><div class="card-list" data-region="recent"></div></section>
        <section class="card"><div class="card-head"><h2>Nodes</h2><a class="btn sm ghost" href="#/nodes">${icon('chevronR', 'sm')}</a></div><div class="card-list" data-region="nodes"></div></section>
      </div>`,
    regions: {
      stats: ({ state }) => {
        const online = state.nodes.filter((n) => n.online).length;
        const running = state.sessions.filter(isLive).length;
        const waiting = state.sessions.filter((s) => s.state === 'awaiting_input' || s.state === 'paused').length;
        return `<div class="card stat"><div class="label">${icon('nodes', 'sm')}Nodes online</div><div class="value num">${online}<span class="muted" style="font-size:18px">/${state.nodes.length}</span></div><div class="foot">real heartbeats</div></div>
          <div class="card stat"><div class="label">${icon('activity', 'sm')}Running</div><div class="value num">${running}</div><div class="foot">${state.sessions.length} sessions total</div></div>
          <div class="card stat"><div class="label">${icon('message', 'sm')}Waiting / paused</div><div class="value num">${waiting}</div><div class="foot">need input or resume</div></div>
          <div class="card stat"><div class="label">${icon('accounts', 'sm')}Accounts</div><div class="value num">${state.accounts.length}</div><div class="foot">${esc(state.accounts.map((a) => a.label).join(', ') || 'none registered')}</div></div>`;
      },
      recent: ({ state }) => state.sessions.slice(-8).reverse().map((s) => sessionRow(state, s)).join('') || empty('No tasks yet.'),
      nodes: ({ state }) => state.nodes.map(nodeRow).join('') || empty('No nodes enrolled yet.'),
    },
  },
  {
    route: /^tasks$/,
    title: () => [{ label: 'Sessions' }],
    render: () => `<div class="page-head"><div class="grow"><h1>Sessions</h1><p>Every execution attempt on this Hub, newest first. Orchestrated work is grouped under Jobs.</p></div>
      <button class="btn" data-live="advanced-run" title="Advanced: run one session on a node you pick">${icon('sliders', 'sm')}Advanced: run manually</button></div>
      <section class="card"><div class="card-list" data-region="list"></div></section>`,
    regions: { list: ({ state }) => [...state.sessions].reverse().map((s) => sessionRow(state, s)).join('') || empty('No tasks yet.') },
  },
  {
    route: /^nodes$/,
    title: () => [{ label: 'Nodes' }],
    render: () => `<div class="page-head"><div class="grow"><h1>Nodes</h1><p>Real Native Agents connected to this Hub (headless; operated via CLI/Docker).</p></div></div>
      <div class="grid cols-2" data-region="cards"></div>`,
    regions: {
      cards: ({ state }) => state.nodes.map((n) => `<a class="card link" href="#/nodes/${esc(n.id)}" style="display:block">
        <div class="card-head" style="align-items:flex-start"><div class="grow"><h2>${esc(n.name)}</h2><div class="sub">${n.online ? 'online' : `offline · last seen ${n.lastSeenAt ? rel(n.lastSeenAt) : 'never'}`}</div></div>
          ${n.online ? '<span class="pill good"><span class="dot pulse" style="width:6px;height:6px"></span>online</span>' : '<span class="pill neutral">offline</span>'}</div>
        <div class="card-body small">
          <div class="row wrap" style="gap:6px">${n.capabilities.agents.map((a) => `<span class="pill outline">${icon('terminal')}${esc(a)}</span>`).join('')}${n.capabilities.modes.map((m) => modeBadge(m)).join('')}</div>
          <div class="muted mt-s">${n.activeSessions}/${n.capabilities.maxConcurrency} session slots in use</div>
          <div class="stack tight mt-s">${n.capabilities.localAccounts.map(loginLine).join('') || '<span class="muted">no local logins</span>'}</div>
        </div></a>`).join('') || `<section class="card">${empty('No nodes enrolled yet.')}</section>`,
    },
  },
  {
    route: /^nodes\/([\w-]+)$/,
    title: ({ state, params }) => [{ label: 'Nodes', href: '#/nodes' }, { label: nodeName(state, params[0]) }],
    render: () => `<div data-region="head"></div>
      <section class="card mt"><div class="card-head"><h2>Sessions on this node</h2></div><div class="card-list" data-region="sessions"></div></section>`,
    regions: {
      head: ({ state, params }) => {
        const n = state.nodes.find((x) => x.id === params[0]);
        if (!n) return empty('Node not found.');
        return `<div class="page-head" style="margin-bottom:0"><div class="grow"><div class="row wrap" style="gap:10px"><h1>${esc(n.name)}</h1>${n.online ? '<span class="pill good">online</span>' : '<span class="pill neutral">offline</span>'}</div>
          <p>id <code>${esc(n.id)}</code> · ${n.online ? 'heartbeat' : 'last seen'} ${n.lastSeenAt ? rel(n.lastSeenAt) : 'never'} · drivers ${esc(n.capabilities.agents.join(', '))} · ${n.capabilities.maxConcurrency} slots</p></div></div>
          ${capabilityCard((state.caps ?? []).find((c) => c.nodeId === n.id))}`;
      },
      sessions: ({ state, params }) => state.sessions.filter((s) => s.nodeId === params[0]).reverse().map((s) => sessionRow(state, s)).join('') || empty('No sessions on this node yet.'),
    },
  },
];

// ───────── R3: task dispatch, session detail, node history ─────────
export const TEMPLATES = {
  hello: { label: 'Hello World (Python)', workspace: 'hello-world', script: 'write hello.py\n<<<\nprint("Hello, World!")\n>>>\nrun python3 hello.py\n' },
  followUp: { label: 'Follow-up: greet + write output.txt', script: 'write greet.py\n<<<\nimport sys\nopen("output.txt", "w").write("Hello, " + sys.argv[1] + "\\n")\nprint("wrote output.txt")\n>>>\nrun python3 greet.py "AI Fleet"\n' },
};

const DONE = ['completed', 'failed', 'cancelled', 'lost'];
const clockOf = (ts) => new Date(ts).toLocaleTimeString([], { hour12: false });

/** Human-readable activity line for an event (null = not shown in Activity). */
function activityLine(e) {
  const d = e.data ?? {};
  if (e.source === 'hub') {
    const map = { created: 'Task created', assigned: 'Placed on a node', instruction_queued: 'Instruction queued', instruction_sent: 'Instruction sent to the node',
      resume_requested: 'Resume requested', reconnected: `Node reconnected (${d.state}${d.pauseReason ? ` · ${d.pauseReason}` : ''})`, disconnected: 'Node disconnected',
      closed: 'Closed by you', lost: 'Lost (node gone too long)', rejected_by_node: `Rejected by node policy: ${d.reason}`, waiting: `Waiting: ${d.reason}` };
    return map[e.type] ? ['hub', map[e.type]] : null;
  }
  switch (e.type) {
    case 'state': return ['state', `${d.state}${d.reason ? ` · ${d.reason}` : ''}${d.error ? ` · ${d.error}` : ''}`];
    case 'progress':
      if (d.action === 'auth') return ['auth', `turn ${d.resumed ? 'resumed (--resume, same conversation)' : 'started'} · ${d.apiKeySource === 'none' ? 'subscription login (apiKeySource=none)' : `apiKeySource=${d.apiKeySource}`}${d.model ? ` · ${d.model}` : ''}`];
      return d.action === 'output' ? ['output', d.text] : ['step', d.text];
    case 'artifact': return ['file', `${d.path} · ${d.size} B · sha256 ${String(d.sha256).slice(0, 12)}…`];
    case 'instruction': return ['instruction', `instruction ${d.state}${d.reason ? ` · ${d.reason}` : ''}`];
    case 'result': return null;
    default: return null;
  }
}

/** Drivers an online node offers, with their kind (ai | execution) from the capability registry. */
function nodeDrivers(state, n) {
  const caps = (state.caps ?? []).find((c) => c.nodeId === n.id);
  return n.capabilities.agents.map((name) => ({ name, kind: caps?.drivers.find((d) => d.name === name)?.kind ?? (name === 'script-runner' ? 'execution' : 'ai') }));
}

/** Accounts usable for a driver on a node: the built-in local account for execution drivers; AI accounts bound to that node otherwise. */
function accountsFor(state, nodeId, kind) {
  if (kind === 'execution') return state.accounts.filter((a) => a.provider === 'local' && a.scope === 'tenant');
  return state.accounts.filter((a) => a.provider !== 'local' && (a.logins ?? []).some((l) => l.nodeId === nodeId));
}

/**
 * Sessions → Advanced: run ONE session by hand (debugging). Orchestrated work goes through
 * Orchestrate instead. Only nodes that offer the chosen driver are listed; the driver comes from
 * each node's capabilities, never a fixed value.
 */
function manualSessionModal(ctx) {
  const online = ctx.state.nodes.filter((n) => n.online && n.capabilities.agents.length);
  if (!online.length) return alertModal('No online node can run a session right now.');
  const drivers = [...new Set(online.flatMap((n) => n.capabilities.agents))].sort();
  const o = document.getElementById('overlay');
  o.innerHTML = `<div class="overlay" data-live="modal-backdrop"><div class="modal wide" role="dialog" aria-modal="true" aria-labelledby="nt-title">
    <div class="modal-head"><h2 id="nt-title">Run a session manually <span class="mode-badge live" style="margin-left:6px">LIVE</span></h2><button class="btn ghost icon-only" data-live="modal-close" aria-label="Close">${icon('x')}</button></div>
    <form id="nt-form" class="modal-body">
      <div class="notice neutral">${icon('sliders', 'sm')}<span><b>Advanced.</b> One session on a node you pick, outside any job. For real work use <b>Orchestrate</b>: the orchestrator decides nodes and drivers.</span></div>
      <div class="grid cols-2 mt-s">
        <div class="field"><label>Driver</label><select class="input" name="agent">${drivers.map((d) => `<option value="${esc(d)}" ${d === 'script-runner' ? 'selected' : ''}>${esc(d)}</option>`).join('')}</select><span class="hint" data-nt="kind"></span></div>
        <div class="field"><label>Node <span class="faint">— only nodes that offer this driver</span></label><select class="input" name="nodeId"></select></div>
        <div class="field"><label>Account</label><select class="input" name="accountId"></select><span class="hint" data-nt="account-hint"></span></div>
        <div class="field"><label>Workspace (relative to the node's root)</label><input class="input" name="workspace" pattern="[A-Za-z0-9._\\-]+(/[A-Za-z0-9._\\-]+)*" required></div>
      </div>
      <div class="field"><label data-nt="prompt-label">Task script</label><textarea class="input mono" name="prompt" rows="7" required></textarea></div>
      <label class="row" style="gap:8px"><input type="checkbox" name="interactive" checked> <span><b>Interactive</b> <span class="muted small">— wait for follow-up instructions after each turn</span></span></label>
      <div class="notice warn" data-nt="ai-note" hidden>${icon('alert', 'sm')}<span>An AI driver runs the real CLI on that node with its own login and <b>uses its subscription quota</b>.</span></div>
      <div class="notice crit" id="nt-error" hidden></div>
    </form>
    <div class="modal-foot"><button class="btn" data-live="modal-close">Cancel</button><button class="btn primary" data-live="nt-submit">${icon('send', 'sm')}Run session</button></div></div></div>`;
  const form = document.getElementById('nt-form');
  const refresh = (driverChanged) => {
    const agent = form.agent.value;
    const nodes = online.filter((n) => n.capabilities.agents.includes(agent));
    const keep = form.nodeId.value;
    const pick = nodes.find((n) => n.id === keep) ?? nodes.find((n) => n.name.startsWith('docker')) ?? nodes[0];
    form.nodeId.innerHTML = nodes.map((n) => `<option value="${esc(n.id)}" ${n === pick ? 'selected' : ''}>${esc(n.name)} · ${esc(n.capabilities.agents.join(', '))}</option>`).join('');
    const kind = nodeDrivers(ctx.state, pick).find((d) => d.name === agent)?.kind ?? 'ai';
    const accounts = accountsFor(ctx.state, pick.id, kind);
    form.accountId.innerHTML = accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.label)}${a.provider === 'local' ? ' · no AI' : ''}</option>`).join('');
    form.querySelector('[data-nt="kind"]').textContent = kind === 'execution' ? 'Runs real processes, no AI.' : 'AI driver: uses an AI account set up on that node.';
    form.querySelector('[data-nt="account-hint"]').textContent = accounts.length ? '' : (kind === 'execution' ? 'No local account.' : 'No AI account is set up on this node.');
    form.querySelector('[data-nt="ai-note"]').hidden = kind !== 'ai';
    form.querySelector('[data-nt="prompt-label"]').textContent = kind === 'execution' ? `Task script — template: ${TEMPLATES.hello.label}` : 'Prompt for the AI';
    if (driverChanged) {
      form.workspace.value = kind === 'execution' ? TEMPLATES.hello.workspace : `manual/${agent}`;
      form.prompt.value = kind === 'execution' ? TEMPLATES.hello.script : '';
    }
    document.querySelector('[data-live="nt-submit"]').disabled = !accounts.length;
  };
  form.agent.addEventListener('change', () => refresh(true));
  form.nodeId.addEventListener('change', () => refresh(false));
  refresh(true);
}

function alertModal(text) {
  document.getElementById('overlay').innerHTML = `<div class="overlay" data-live="modal-backdrop"><div class="modal"><div class="modal-body"><p>${esc(text)}</p></div><div class="modal-foot"><button class="btn" data-live="modal-close">OK</button></div></div></div>`;
}

async function submitManualSession(ctx) {
  const form = document.getElementById('nt-form');
  if (!form.reportValidity()) return;
  const fd = new FormData(form);
  try {
    const s = await ctx.call('session_create', {
      accountId: fd.get('accountId'), nodeId: fd.get('nodeId'),
      spec: { agent: fd.get('agent'), workspace: fd.get('workspace'), prompt: fd.get('prompt'), interactive: fd.get('interactive') === 'on' },
    });
    document.getElementById('overlay').innerHTML = '';
    location.hash = `#/sessions/${s.id}`;
  } catch (err) {
    const box = document.getElementById('nt-error');
    box.hidden = false;
    box.textContent = `Could not dispatch: ${err.message}`;
  }
}

async function showArtifact(ctx, sessionId, artifactId) {
  const a = await ctx.call('session_artifacts', { sessionId, artifactId: Number(artifactId) });
  const bytes = a.contentBase64 ? Uint8Array.from(atob(a.contentBase64), (c) => c.charCodeAt(0)) : null;
  const text = bytes ? new TextDecoder('utf-8', { fatal: false }).decode(bytes) : null;
  const url = bytes ? URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' })) : null;
  document.getElementById('overlay').innerHTML = `<div class="overlay" data-live="modal-backdrop"><div class="modal wide" role="dialog" aria-modal="true">
    <div class="modal-head"><h2>${esc(a.path)}</h2><button class="btn ghost icon-only" data-live="modal-close" aria-label="Close">${icon('x')}</button></div>
    <div class="modal-body"><p class="small muted">${a.size} bytes · sha256 <code>${esc(a.sha256)}</code> · produced on the node, verified by the Hub</p>
      ${text !== null ? `<pre class="code-block" style="max-height:50vh;overflow:auto">${esc(text)}</pre>` : '<p class="muted">Too large to inline; metadata only.</p>'}</div>
    <div class="modal-foot">${url ? `<a class="btn" href="${url}" download="${esc(a.path.split('/').pop())}">${icon('copy', 'sm')}Download</a>` : ''}<button class="btn primary" data-live="modal-close">Close</button></div></div></div>`;
}

const sessionView = {
  route: /^sessions\/([\w-]+)$/,
  title: ({ state, params }) => {
    const s = state.sessions.find((x) => x.id === params[0]);
    if (s?.task) return [{ label: 'Jobs', href: '#/jobs' }, { label: s.task.job.title.slice(0, 40), href: `#/jobs/${s.task.job.id}` }, { label: sessionTitle(s).slice(0, 60) }];
    return [{ label: 'Sessions', href: '#/tasks' }, { label: s ? sessionTitle(s).slice(0, 60) : 'Session' }];
  },
  render: () => `
    <div data-region="head"></div>
    <div class="split mt">
      <div class="stack">
        <section class="card card-pad" data-region="request"></section>
        <section class="card card-pad" data-region="output"></section>
        <section class="card">
          <div class="card-head"><h2>Live events</h2><div class="seg" id="ev-tabs"><button class="on" data-live="tab" data-v="activity">Activity</button><button data-live="tab" data-v="log">Log</button></div></div>
          <div class="card-body"><div class="console" id="ev-console" role="log" aria-live="polite" aria-label="Session events"></div></div>
        </section>
        <section class="card" id="instr-card">
          <div class="card-head"><h2>Instructions</h2><span class="small muted" data-region="instr-hint"></span></div>
          <div class="card-body">
            <div data-region="instructions"></div>
            <div data-region="composer"></div>
          </div>
        </section>
      </div>
      <div class="stack">
        <section class="card"><div class="card-head"><h2>Files</h2></div><div class="card-list" data-region="files"></div></section>
        <section class="card"><div class="card-head"><h2>Details</h2></div><div class="card-body" data-region="details"></div></section>
      </div>
    </div>`,
  regions: {
    head: ({ state, params }) => {
      const s = state.sessions.find((x) => x.id === params[0]);
      if (!s) return '<div class="empty">Loading task…</div>';
      const n = state.nodes.find((x) => x.id === s.nodeId);
      const acts = [];
      if (['running', 'assigned', 'resuming'].includes(s.state)) acts.push(`<button class="btn" data-live="pause">${icon('pause', 'sm')}Pause</button>`);
      if (s.state === 'paused') acts.push(`<button class="btn primary" data-live="resume">${icon('play', 'sm')}Resume</button>`);
      if (s.state === 'awaiting_input') acts.push(`<button class="btn" data-live="close">${icon('check', 'sm')}Close session</button>`);
      if (!DONE.includes(s.state)) acts.push(`<button class="btn danger" data-live="cancel">${icon('stop', 'sm')}Cancel</button>`);
      return `<div class="page-head" style="margin-bottom:0"><div class="grow">
          <div class="row wrap" style="gap:10px"><h1 class="truncate">${esc(sessionTitle(s).slice(0, 90))}</h1>${statePill(s)}${s.task?.role === 'orchestrator' ? `<span class="pill accent">${icon('branch')}orchestrator</span>` : ''}${s.spec.interactive ? '<span class="pill outline">interactive</span>' : ''}</div>
          <p>${n ? `<a href="#/nodes/${esc(n.id)}"><u>${esc(n.name)}</u></a>` : 'not placed yet'}<span class="chip-sep"></span>${esc(s.spec.agent)}<span class="chip-sep"></span>workspace <code>${esc(s.spec.workspace)}</code><span class="chip-sep"></span>phase ${esc(s.phase)}<span class="chip-sep"></span>created ${rel(s.createdAt)}</p>
        </div><div class="row wrap">${acts.join('')}</div></div>`;
    },
    request: ({ state, params }) => {
      const s = state.sessions.find((x) => x.id === params[0]);
      if (!s) return '';
      const t = s.task;
      const full = (label) => `<details class="mt-s"><summary class="small muted">${label}</summary><pre class="code-block mt-s" style="white-space:pre-wrap;max-height:320px;overflow:auto">${esc(s.spec.prompt)}</pre></details>`;
      if (t?.role === 'orchestrator') {
        return `<div class="row between"><h2>Request</h2><a class="small" href="#/jobs/${esc(t.job.id)}">open job</a></div>
          <p class="small muted mt-s">Goal given to the orchestrator${t.attempt > 1 ? ` · attempt ${t.attempt} (handover)` : ''}</p>
          <p style="white-space:pre-wrap;margin:6px 0 0">${esc(t.job.goal ?? t.job.title)}</p>
          ${full('Full brief sent to the orchestrator (AI Fleet instructions + goal)')}`;
      }
      if (t) {
        return `<div class="row between"><h2>Request</h2><a class="small" href="#/jobs/${esc(t.job.id)}">job ${esc(t.job.title.slice(0, 40))}</a></div>
          <p style="margin:6px 0 0"><b>${esc(t.title)}</b>${t.key && t.key !== t.title ? ` <code class="small muted">${esc(t.key)}</code>` : ''}
            <span class="pill outline">${t.kind === 'reasoning' ? 'AI' : 'no AI'}</span>${t.attempt > 1 ? ` <span class="pill outline">attempt ${t.attempt}</span>` : ''}</p>
          <p class="small muted mt-s">Created by the job\u2019s orchestrator or the owner as part of <a href="#/jobs/${esc(t.job.id)}"><u>${esc(t.job.title.slice(0, 60))}</u></a>.</p>
          ${full(t.kind === 'execution' ? 'Script run on the node' : 'Prompt sent to the AI')}`;
      }
      return `<h2>Request</h2><p class="small muted mt-s">Manual session (not part of a job)</p>
        <pre class="code-block mt-s" style="white-space:pre-wrap;max-height:240px;overflow:auto">${esc(s.spec.prompt)}</pre>`;
    },
    output: ({ state, params }) => {
      const s = state.sessions.find((x) => x.id === params[0]);
      if (!s) return '';
      if (s.error) return `<h2>Output</h2><div class="notice crit mt-s">${icon('alert', 'sm')}<span>${esc(s.error)}</span></div>`;
      if (!s.summary) return `<h2>Output</h2><p class="muted small mt-s">${s.state === 'queued' ? 'Waiting for a node…' : 'Running — output appears here when the turn ends; live lines stream below.'}</p>`;
      return `<div class="row between"><h2>Output</h2><span class="small muted">${s.state === 'awaiting_input' ? 'turn finished · waiting for your instruction' : esc(s.state)}</span></div>
        <pre class="code-block mt-s" style="max-height:220px;overflow:auto">${esc(s.summary)}</pre>`;
    },
    'instr-hint': ({ state, params }) => {
      const s = state.sessions.find((x) => x.id === params[0]);
      if (!s?.spec.interactive) return '';
      if (DONE.includes(s.state)) return 'session ended';
      return s.state === 'awaiting_input' ? 'delivered immediately (new turn)' : 'queued until the current turn ends';
    },
    instructions: ({ state, params }) => {
      const s = state.sessions.find((x) => x.id === params[0]);
      if (s && !s.spec.interactive) return '';
      if (!s || !s.instructions?.length) return '<p class="small muted">No instructions yet.</p>';
      const cls = { queued: 'neutral', sent: 'run', delivered: 'run', acknowledged: 'good', rejected: 'crit', cancelled: 'outline' };
      return `<div class="stack tight">${s.instructions.map((i) => `<div class="row" style="align-items:flex-start"><span class="pill ${cls[i.state] ?? 'neutral'}">${esc(i.state)}</span>
        <code class="truncate grow" title="${esc(i.text)}">${esc(i.text.split('\n').find((l) => l.startsWith('run ')) ?? i.text.split('\n')[0])}</code><span class="tiny faint">${rel(i.createdAt)}</span></div>`).join('')}</div>`;
    },
    // Constant per session, so live updates keep the typed text.
    composer: ({ state, params }) => composerHtml(state.sessions.find((x) => x.id === params[0])),
    files: ({ params }) => sessionView._files.get(params[0]) ?? '<div class="empty small">No files yet.</div>',
    details: ({ state, params }) => {
      const s = state.sessions.find((x) => x.id === params[0]);
      if (!s) return '';
      const ev = sessionView._events.get(s.id) ?? [];
      const rows = [['Session', `<code>${esc(s.id)}</code>`], ['Account', esc(state.accounts.find((a) => a.id === s.accountId)?.label ?? s.accountId)], ['Mode', modeBadge(s.mode)],
        ['Pinned node', s.pinnedNodeId ? esc(state.nodes.find((n) => n.id === s.pinnedNodeId)?.name ?? s.pinnedNodeId) : '—'],
        ['Events', `${ev.length} (${ev.filter((e) => e.seq !== null).length} from the node, seq-ordered)`], ['Updated', rel(s.updatedAt)]];
      return `<table class="table" style="font-size:12.5px">${rows.map(([k, v]) => `<tr><td class="muted" style="padding:6px 0;width:110px">${k}</td><td style="padding:6px 0">${v}</td></tr>`).join('')}</table>`;
    },
  },
  _events: new Map(),
  _files: new Map(),
  mount(root, ctx) {
    const id = ctx.params[0];
    const con = root.querySelector('#ev-console');
    let tab = 'activity';
    let cursor = 0;
    let stopped = false;
    const events = [];
    sessionView._events.set(id, events);
    const line = (e) => {
      if (tab === 'log') return `<div class="log-line"><span class="ts">${esc(clockOf(e.ts))}</span><span class="k k-system">${e.seq ?? 'hub'}</span><span>${esc(`${e.type} ${JSON.stringify(e.data)}`)}</span></div>`;
      const a = activityLine(e);
      if (!a) return '';
      const k = { output: 'k-progress', state: 'k-assistant', file: 'k-tool', instruction: 'k-user', hub: 'k-system', step: 'k-tool', auth: 'k-approval' }[a[0]];
      return `<div class="log-line"><span class="ts">${esc(clockOf(e.ts))}</span><span class="k ${k}">${esc(a[0])}</span><span>${esc(a[1])}</span></div>`;
    };
    const repaint = () => { con.innerHTML = events.map(line).join(''); con.scrollTop = con.scrollHeight; };
    const refreshFiles = async () => {
      try {
        const list = await ctx.call('session_artifacts', { sessionId: id });
        sessionView._files.set(id, list.map((a) => `<button class="list-row clickable" style="width:100%;border:0;background:none;text-align:left" data-live="artifact" data-id="${a.id}">
          ${icon('report', 'sm')}<div class="grow"><div class="title-line"><span class="truncate">${esc(a.path)}</span></div><div class="meta">${a.size} B · ${esc(a.sha256.slice(0, 12))}…</div></div></button>`).join('') || '<div class="empty small">No files yet.</div>');
      } catch { /* shown on next poll */ }
    };
    (async () => {
      await refreshFiles();
      while (!stopped) {
        try {
          const r = await ctx.call('session_events', { sessionId: id, after: cursor, waitMs: 10_000, limit: 500 });
          if (stopped) break;
          if (r.events.length) {
            cursor = r.cursor;
            const atBottom = con.scrollHeight - con.scrollTop - con.clientHeight < 40;
            events.push(...r.events);
            con.insertAdjacentHTML('beforeend', r.events.map(line).join(''));
            if (atBottom) con.scrollTop = con.scrollHeight;
            if (r.events.some((e) => e.type === 'artifact')) await refreshFiles();
            await ctx.refresh();
          }
        } catch { await new Promise((res) => setTimeout(res, 1500)); }
      }
    })();
    root.querySelector('#ev-tabs').addEventListener('click', (e) => {
      const b = e.target.closest('[data-v]');
      if (!b) return;
      tab = b.dataset.v;
      for (const x of root.querySelectorAll('#ev-tabs button')) x.classList.toggle('on', x === b);
      repaint();
    });
    // The form is rendered after mount (once the session is known), so listen on its region.
    root.querySelector('[data-region="composer"]').addEventListener('submit', async (e) => {
      e.preventDefault();
      const ta = e.target.text;
      const box = root.querySelector('#instr-error');
      box.hidden = true;
      try {
        await ctx.call('session_send', { sessionId: id, text: ta.value });
        ta.value = '';
        await ctx.refresh();
      } catch (err) {
        box.hidden = false;
        box.textContent = `Not sent: ${err.message}`;
      }
    });
    sessionView.unmount = () => { stopped = true; };
  },
  async onClick(el, ctx) {
    const id = location.hash.split('/')[2];
    const act = el.dataset.live;
    const tools = { pause: 'session_pause', resume: 'session_resume', cancel: 'session_cancel', close: 'session_close' };
    if (tools[act]) {
      if (act === 'cancel' && !confirm('Cancel this task on the node?')) return;
      await ctx.call(tools[act], { sessionId: id }).catch((err) => alertModal(err.message));
      await ctx.refresh();
    }
    if (act === 'tpl-follow') document.querySelector('#instr-form textarea').value = TEMPLATES.followUp.script;
    if (act === 'artifact') await showArtifact(ctx, id, el.dataset.id).catch((err) => alertModal(err.message));
  },
};
views.push(sessionView);
views.push(inboxView, jobsView, jobView);

// Node detail gets its lifecycle history.
const nodeDetail = views.find((v) => String(v.route) === String(/^nodes\/([\w-]+)$/));
nodeDetail.render = () => `<div data-region="head"></div>
  <div class="split mt">
    <section class="card"><div class="card-head"><h2>Sessions on this node</h2></div><div class="card-list" data-region="sessions"></div></section>
    <section class="card"><div class="card-head"><h2>Node history</h2></div><div class="card-body" data-region="history"></div></section>
  </div>`;
nodeDetail.regions.history = ({ params }) => nodeDetail._history.get(params[0]) ?? '<p class="muted small">Loading…</p>';
nodeDetail._history = new Map();
nodeDetail.mount = (root, ctx) => {
  const id = ctx.params[0];
  let stopped = false;
  const load = async () => {
    try {
      const h = await ctx.call('node_history', { nodeId: id, limit: 50 });
      const cls = { online: 'good', reconnected: 'good', offline: 'neutral', restarted: 'run', enrolled: 'accent' };
      nodeDetail._history.set(id, `<div class="timeline">${h.map((e) => `<div class="tl-item"><div class="when">${esc(clockOf(e.ts))} · ${rel(e.ts)}</div>
        <div class="body"><span class="pill ${cls[e.type] ?? 'neutral'}">${esc(e.type)}</span> <span class="small muted">${esc(e.data.reason ?? (e.data.offlineForMs ? `after ${Math.round(e.data.offlineForMs / 1000)} s offline` : e.data.first ? 'first connection' : e.data.name ?? ''))}</span></div></div>`).join('')}</div>`);
    } catch { /* retry next tick */ }
    if (!stopped) setTimeout(load, 2000);
  };
  load();
  nodeDetail.unmount = () => { stopped = true; };
};

export { manualSessionModal, submitManualSession };
