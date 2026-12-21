import { state, node, account } from '../store.js';
import { esc, icon, rel, dur, pct, meter, sparkline, modeBadge, isLive, isOpen, codeBlock } from '../ui.js';
import { sessionRow } from './dashboard.js';
import { agentsOnNode, agentRow, liveAgentCount } from '../work.js';

const KIND_ICON = { laptop: 'monitor', desktop: 'monitor', vm: 'nodes' };

function statusPill(n) {
  if (n.revoked) return '<span class="pill crit">revoked</span>';
  if (!n.online) return `<span class="pill neutral">${icon('wifiOff')}offline</span>`;
  if (n.draining) return '<span class="pill warn">draining</span>';
  return '<span class="pill good"><span class="dot pulse" style="width:6px;height:6px"></span>online</span>';
}

function nodeCard(n) {
  const sessions = state.sessions.filter((s) => s.nodeId === n.id && isOpen(s));
  const running = sessions.filter(isLive).length;
  return `<a class="card link" href="#/nodes/${n.id}" style="display:block">
    <div class="card-head" style="align-items:flex-start"><div class="grow"><div class="row"><h2>${esc(n.name)}</h2>${n.hostsHub ? '<span class="pill accent">hub</span>' : ''}</div>
      <div class="sub">${esc(n.os)} · ${sessions.length} session${sessions.length === 1 ? '' : 's'}${n.online ? ` · ${liveAgentCount(n.id)} agent${liveAgentCount(n.id) === 1 ? '' : 's'} running` : ''}</div></div>${statusPill(n)}</div>
    <div class="card-body">
      ${n.online ? meter('CPU', n.cpu) + meter('Memory', n.mem) + meter('Disk', n.disk) : `<p class="muted small">Last seen ${rel(n.lastSeen)}. ${sessions.filter((s) => s.state === 'disconnected').length} session(s) disconnected; they continue locally (mode A) and replay events on reconnect.</p>${meter('Disk', n.disk, { suffix: ' <span class="faint">(last known)</span>' })}`}
      <div class="row wrap mt" style="gap:6px">${n.agents.map((a) => `<span class="pill outline">${icon('terminal')}${esc(a.id)}</span>`).join('')}${n.policy.allowedModes.map((m) => modeBadge(m)).join('')}</div>
    </div></a>`;
}

export const nodesList = {
  title: () => [{ label: 'Nodes' }],
  render: () => `
    <div class="page-head"><div class="grow"><h1>Nodes</h1><p>Machines running the headless Native Agent. Policies are enforced on each machine and can only be changed there.</p></div>
      <button class="btn primary" data-action="node.add">${icon('plus', 'sm')}Add node</button></div>
    <div class="grid cols-2" data-region="cards"></div>
    <p class="small faint mt" data-region="foot"></p>`,
  regions: {
    cards: () => state.nodes.map(nodeCard).join(''),
    foot: () => `Hub ${state.hub.version} · build ${state.hub.build} · up ${dur(Date.now() - state.hub.startedAt)} · nodes connect out over Tailscale; no inbound ports`,
  },
};

export const nodeDetail = {
  title: (id) => [{ label: 'Nodes', href: '#/nodes' }, { label: node(id)?.name ?? 'Not found' }],
  render: (id) => node(id) ? `
    <div data-region="head"></div>
    <div class="split mt">
      <div class="stack">
        <section class="card"><div class="card-head"><h2>Health</h2><span class="small muted">last 40 samples</span></div><div class="card-body" data-region="health"></div></section>
        <section class="card"><div class="card-head"><div class="grow"><h2>Agents on this node</h2><div class="sub">Sessions, their subagents and background commands running here at the same time</div></div></div><div class="card-body" style="padding-top:6px" data-region="agents"></div></section>
        <section class="card"><div class="card-head"><h2>Sessions on this node</h2></div><div class="card-list" data-region="sessions"></div></section>
      </div>
      <div class="stack">
        <section class="card"><div class="card-head"><h2>Local policy</h2><span class="pill outline">${icon('lock')}read-only</span></div><div class="card-body" data-region="policy"></div></section>
        <section class="card"><div class="card-head"><h2>Local logins</h2></div><div class="card-body" data-region="logins"></div></section>
        <section class="card"><div class="card-head"><h2>Agent</h2></div><div class="card-body" data-region="agent"></div></section>
      </div>
    </div>` : '<div class="empty">Node not found.</div>',
  regions: {
    head: (id) => {
      const n = node(id);
      return `<div class="page-head" style="margin-bottom:0"><div class="grow"><div class="row wrap" style="gap:10px"><h1>${esc(n.name)}</h1>${statusPill(n)}${n.hostsHub ? '<span class="pill accent">hosts the hub</span>' : ''}</div>
        <p>${esc(n.os)} · ${esc(n.arch)} · ${esc(n.kind)} · Tailscale ${esc(n.ip)} · ${n.online ? `up ${dur(n.uptime)}` : `last seen ${rel(n.lastSeen)}`}</p></div>
        <div class="row wrap">${n.revoked ? '' : `<button class="btn" data-action="node.drain" data-id="${n.id}">${icon(n.draining ? 'play' : 'pause', 'sm')}${n.draining ? 'Resume scheduling' : 'Drain'}</button><button class="btn danger" data-action="node.revoke" data-id="${n.id}">${icon('x', 'sm')}Revoke</button>`}</div></div>`;
    },
    health: (id) => {
      const n = node(id);
      if (!n.online) return `<p class="muted">No live metrics while offline.</p>${meter('Disk', n.disk)}`;
      return `<div class="grid cols-2">
        <div>${meter('CPU', n.cpu)}<div class="mt-s">${sparkline(n.cpuHist, { label: 'CPU' })}</div></div>
        <div>${meter('Memory', n.mem)}<div class="mt-s">${sparkline(n.memHist, { label: 'Memory', color: n.mem >= 0.9 ? '--critical' : '--running' })}</div></div></div>
        <div class="mt">${meter('Disk', n.disk)}</div>
        ${n.disk >= 0.85 ? `<div class="notice warn mt-s">${icon('alert', 'sm')}<span>Disk is ${pct(n.disk)} full. <a href="#/sessions/s-disk"><u>See the storage report</u></a>.</span></div>` : ''}`;
    },
    agents: (id) => {
      const rows = agentsOnNode(id);
      const max = node(id).policy.maxConcurrency;
      const sessionsLive = state.sessions.filter((s) => s.nodeId === id && isLive(s)).length;
      return rows.length ? `<p class="small muted" style="margin:0 0 6px">${sessionsLive}/${max} session slots used (local policy) · subagents run inside their session's slot</p>${rows.map((r) => agentRow(r)).join('')}` : '<p class="muted small">Nothing running here right now.</p>';
    },
    sessions: (id) => {
      const list = state.sessions.filter((s) => s.nodeId === id);
      return list.length ? list.map((s) => sessionRow(s, { showNode: false })).join('') : '<div class="empty">No sessions yet.</div>';
    },
    policy: (id) => {
      const p = node(id).policy;
      return `<table class="table" style="font-size:12.5px">
        <tr><td class="muted" style="padding:6px 0;width:120px">Modes</td><td style="padding:6px 0">${p.allowedModes.map((m) => modeBadge(m, true)).join(' ')}</td></tr>
        <tr><td class="muted" style="padding:6px 0">Agents</td><td style="padding:6px 0">${p.agents.map((a) => `<code>${esc(a)}</code>`).join(', ')}</td></tr>
        <tr><td class="muted" style="padding:6px 0">Workspaces</td><td style="padding:6px 0">${p.workspaceRoots.map((r) => `<code>${esc(r)}</code>`).join('<br>')}</td></tr>
        <tr><td class="muted" style="padding:6px 0">Max sessions</td><td style="padding:6px 0">${p.maxConcurrency}</td></tr>
        <tr><td class="muted" style="padding:6px 0">Local pause</td><td style="padding:6px 0">${p.paused ? 'paused on the machine' : 'off'}</td></tr></table>
        <p class="small muted mt-s">The Hub can't change this. Edit it on the machine:</p>${codeBlock('fleet-agent policy edit')}`;
    },
    logins: (id) => {
      const n = node(id);
      if (!n.logins.length) return `<p class="small muted">No subscription logins. ${n.policy.allowedModes.includes('hub_api') ? 'Runs hub_api sessions with gateway tokens only.' : ''}</p>`;
      return `<div class="stack tight">${n.logins.map((l) => { const a = account(l.accountId); return `<a class="row between" href="#/accounts/${a.id}"><span><b>${esc(a.label)}</b> <span class="muted small">profile <code>${esc(l.localRef)}</code></span></span>${modeBadge(a.mode)}</a>`; }).join('')}</div>
        <div class="notice neutral mt-s">${icon('lock', 'sm')}<span>Credentials stay in each CLI's own store on this machine. The Hub only knows the profile name.</span></div>`;
    },
    agent: (id) => {
      const n = node(id);
      return `<div class="small stack tight"><div class="row between"><span class="muted">fleet-agent</span><span>v${esc(n.agentVersion)}${n.agentVersion !== state.hub.version ? ' <span class="pill warn">update available</span>' : ''}</span></div>
        ${n.agents.map((a) => `<div class="row between"><span class="muted">${esc(a.id)}</span><span>${esc(a.version)}</span></div>`).join('')}</div>
        <div class="mt-s">${codeBlock(`fleet-agent status\nfleet-agent logs --follow`)}</div>`;
    },
  },
};
