// LIVE views. Only fields the Hub actually returns are shown — nothing is invented.
import { esc, icon, rel, statePill, modeBadge } from '../ui.js';

const isLive = (s) => ['running', 'assigned', 'resuming'].includes(s.state);
const nodeName = (state, id) => state.nodes.find((n) => n.id === id)?.name ?? (id ? id.slice(0, 8) : 'unassigned');

function nodeRow(n) {
  return `<a class="list-row" href="#/nodes/${esc(n.id)}">
    <span class="dot ${n.online ? 'pulse' : 'off'}"></span>
    <div class="grow"><div class="title-line">${esc(n.name)}</div>
      <div class="meta">${n.online ? 'online' : `offline · last seen ${n.lastSeenAt ? rel(n.lastSeenAt) : 'never'}`}<span class="chip-sep"></span>${n.activeSessions} active<span class="chip-sep"></span>drivers: ${esc(n.capabilities.agents.join(', ') || 'none')}</div></div>
    ${n.online ? '<span class="pill good">online</span>' : '<span class="pill neutral">offline</span>'}</a>`;
}

function sessionRow(state, s) {
  return `<a class="list-row" href="#/sessions/${esc(s.id)}">
    <div class="grow"><div class="title-line"><span class="truncate">${esc(s.spec.prompt.split('\n')[0].slice(0, 80))}</span></div>
      <div class="meta"><span>${esc(nodeName(state, s.nodeId))}</span><span class="chip-sep"></span><span>${esc(s.spec.agent)}</span><span class="chip-sep"></span>${modeBadge(s.mode)}<span class="chip-sep"></span><span>${rel(s.createdAt)}</span></div></div>
    <div class="right">${statePill(s)}</div></a>`;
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
    title: () => [{ label: 'Tasks' }],
    render: () => `<div class="page-head"><div class="grow"><h1>Tasks</h1><p>Every session on this Hub, newest first.</p></div></div>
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
          <div class="muted mt-s">${n.activeSessions}/${n.capabilities.maxConcurrency} session slots in use · logins: ${esc(n.capabilities.localAccounts.map((l) => `${l.localRef} (${l.provider})`).join(', ') || 'none')}</div>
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
          <p>id <code>${esc(n.id)}</code> · ${n.online ? 'heartbeat' : 'last seen'} ${n.lastSeenAt ? rel(n.lastSeenAt) : 'never'} · drivers ${esc(n.capabilities.agents.join(', '))} · ${n.capabilities.maxConcurrency} slots</p></div></div>`;
      },
      sessions: ({ state, params }) => state.sessions.filter((s) => s.nodeId === params[0]).reverse().map((s) => sessionRow(state, s)).join('') || empty('No sessions on this node yet.'),
    },
  },
];
