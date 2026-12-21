import { state, project, session, node, account } from '../store.js';
import { esc, icon, rel, dur, tok, usd, statePill, stackedBars, heatmap, shareBars, isOpen } from '../ui.js';
import { sessionRow } from './dashboard.js';

const SUBS = [
  { key: 'personal', label: 'Claude Max · personal', color: '--s1' },
  { key: 'work', label: 'Claude Team · work', color: '--s2' },
  { key: 'api', label: 'API · automation', color: '--s3' },
];
const RANGES = [['7', '7d'], ['30', '30d']];

function projectStats(pid) {
  const list = state.sessions.filter((s) => !pid || s.projectId === pid);
  const tokens = list.reduce((a, s) => a + s.tokens.input + s.tokens.output + s.tokens.cacheRead, 0);
  const cost = list.reduce((a, s) => a + (s.costUsd ?? 0), 0);
  const busy = list.reduce((a, s) => a + ((s.endedAt ?? Date.now()) - s.startedAt), 0);
  return { list, tokens, cost, busy, open: list.filter(isOpen).length, reports: list.reduce((a, s) => a + s.reports.length, 0) };
}

function renderMd(text) {
  // Minimal, escape-first markdown: **bold**, `code`, blank-line paragraphs.
  return esc(text).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>')
    .split(/\n{2,}/).map((p) => `<p style="margin:0 0 10px">${p.replace(/\n/g, '<br>')}</p>`).join('');
}

function statsSection(pid) {
  const range = Number(state.ui.statsRange ?? 30);
  const days = state.stats.days.slice(-range);
  const busy = days.reduce((a, d) => a + d.values.personal + d.values.work + d.values.api, 0);
  const st = projectStats(pid);
  const peak = Math.max(...days.map((d) => d.values.personal + d.values.work + d.values.api));
  const e = state.stats.efficiency;
  return `
    <div class="row wrap between" style="margin:24px 0 12px"><h2>Usage & efficiency</h2>
      <div class="seg accent">${RANGES.map(([v, l]) => `<button class="${String(range) === v ? 'on' : ''}" data-action="filter" data-key="statsRange" data-v="${v}">${l}</button>`).join('')}</div></div>
    <div class="grid cols-4 keep-2">
      <div class="card stat"><div class="label">Busy time</div><div class="value num">${Math.round(busy)}h</div><div class="foot">peak day <b>${peak.toFixed(0)}h</b> across sessions</div></div>
      <div class="card stat"><div class="label">Sessions</div><div class="value num">${st.list.length}</div><div class="foot"><b>${st.open}</b> open now</div></div>
      <div class="card stat"><div class="label">Tokens</div><div class="value num">${tok(st.tokens)}</div><div class="foot">incl. cache reads</div></div>
      <div class="card stat"><div class="label">API spend</div><div class="value num">${usd(st.cost)}</div><div class="foot">subscriptions not priced</div></div>
    </div>
    <div class="split-wide mt">
      <section class="card"><div class="card-head"><div class="grow"><h2>Busy time per day</h2><div class="sub">Hours agents were working, by account</div></div></div><div class="card-body">${stackedBars(days, SUBS)}</div></section>
      <section class="card"><div class="card-head"><div class="grow"><h2>Models</h2><div class="sub">Share of tokens by model</div></div></div><div class="card-body">${shareBars(state.stats.models)}
        <p class="tiny faint mt">Subagents count under the model they ran on.</p></div></section>
    </div>
    <div class="split-wide mt">
      <section class="card"><div class="card-head"><div class="grow"><h2>When agents are busy</h2><div class="sub">Busy minutes by weekday and hour</div></div></div><div class="card-body">${heatmap(state.stats.heat)}</div></section>
      <section class="card"><div class="card-head"><div class="grow"><h2>Efficiency</h2><div class="sub">Code written and how often you corrected it</div></div></div>
        <div class="card-body grid cols-2 keep-2" style="gap:10px">
          <div class="card stat" style="box-shadow:none"><div class="label">Lines</div><div class="value num" style="font-size:20px"><span style="color:var(--good-ink)">+${tok(e.added)}</span> <span style="color:var(--critical-ink)">−${tok(e.removed)}</span></div><div class="foot">${e.commits} commits · ${e.files} files</div></div>
          <div class="card stat" style="box-shadow:none"><div class="label">Rework</div><div class="value num" style="font-size:20px">${Math.round(e.rework * 100)}%</div><div class="foot">lines rewritten later</div></div>
          <div class="card stat" style="box-shadow:none"><div class="label">Feedback rate</div><div class="value num" style="font-size:20px">${Math.round(e.feedback * 100)}%</div><div class="foot">messages needing correction</div></div>
          <div class="card stat" style="box-shadow:none"><div class="label">Work per message</div><div class="value num" style="font-size:20px">${e.linesPerMsg}</div><div class="foot">lines per message</div></div>
        </div></section>
    </div>`;
}

function reportsList(pid) {
  const reps = state.sessions.filter((s) => !pid || s.projectId === pid)
    .flatMap((s) => s.reports.map((r, i) => ({ ...r, s, i })))
    .sort((a, b) => b.ts - a.ts).slice(0, pid ? 30 : 8);
  if (!reps.length) return '<div class="empty">No reports yet.</div>';
  return reps.map((r) => `<a class="list-row" href="#/reports/${r.s.id}/${r.i}">
    <span class="attn" style="padding:0"><span class="ic ${r.kind === 'final' ? 'accent' : 'run'}">${icon('report')}</span></span>
    <div class="grow"><div class="title-line"><span class="truncate">${esc(r.title)}</span><span class="pill ${r.kind === 'final' ? 'good' : 'outline'}">${r.kind}</span></div>
      <div class="meta"><span class="truncate">${esc(r.s.title)}</span><span class="chip-sep"></span><span>${esc(node(r.s.nodeId)?.name ?? '')}</span><span class="chip-sep"></span><span>${rel(r.ts)}</span></div></div>${icon('chevronR', 'sm')}</a>`).join('');
}

export const projectsList = {
  title: () => [{ label: 'Projects & reports' }],
  render: () => `
    <div class="page-head"><div class="grow"><h1>Projects & reports</h1><p>Work grouped by repository, with what the agents produced and what it cost.</p></div></div>
    <div class="grid cols-4 keep-2" data-region="cards"></div>
    <section class="card mt"><div class="card-head"><h2>Latest reports</h2></div><div class="card-list" data-region="reports"></div></section>
    <div data-region="stats"></div>`,
  regions: {
    cards: () => state.projects.map((p) => {
      const st = projectStats(p.id);
      return `<a class="card card-pad link" href="#/projects/${p.id}"><div class="row">${icon('folderGit')}<h2 class="truncate">${esc(p.name)}</h2></div>
        <p class="small muted mt-s truncate">${esc(p.repo)}</p>
        <div class="row wrap mt-s small" style="gap:0"><span><b>${st.open}</b> open</span><span class="chip-sep"></span><span>${st.list.length} sessions</span><span class="chip-sep"></span><span>${st.reports} reports</span></div>
        <div class="small muted mt-s">${dur(st.busy)} agent time · ${tok(st.tokens)} tokens${st.cost ? ` · ${usd(st.cost)}` : ''}</div></a>`;
    }).join(''),
    reports: () => reportsList(),
    stats: () => statsSection(),
  },
};

export const projectDetail = {
  title: (id) => [{ label: 'Projects', href: '#/projects' }, { label: project(id)?.name ?? 'Not found' }],
  render: (id) => {
    const p = project(id);
    if (!p) return '<div class="empty">Project not found.</div>';
    return `<div class="page-head"><div class="grow"><h1>${esc(p.name)}</h1><p>${esc(p.description)} · <code>${esc(p.repo)}</code></p></div>
        <button class="btn primary" data-action="new-session" data-project="${p.id}">${icon('plus', 'sm')}New session</button></div>
      <div class="split-wide">
        <section class="card"><div class="card-head"><h2>Sessions</h2></div><div class="card-list" data-region="sessions"></div></section>
        <section class="card"><div class="card-head"><h2>Reports</h2></div><div class="card-list" data-region="reports"></div></section>
      </div>
      <div data-region="stats"></div>`;
  },
  regions: {
    sessions: (id) => state.sessions.filter((s) => s.projectId === id).map((s) => sessionRow(s)).join('') || '<div class="empty">No sessions.</div>',
    reports: (id) => reportsList(id),
    stats: (id) => statsSection(id),
  },
};

export const reportView = {
  title: (sid, idx) => [{ label: 'Projects', href: '#/projects' }, { label: session(sid)?.reports[idx]?.title ?? 'Report' }],
  render: (sid, idx) => {
    const s = session(sid);
    const r = s?.reports[Number(idx)];
    if (!r) return '<div class="empty">Report not found.</div>';
    const n = node(s.nodeId);
    const acc = account(s.accountId);
    return `<div class="page-head"><div class="grow"><div class="row wrap" style="gap:10px"><h1>${esc(r.title)}</h1><span class="pill ${r.kind === 'final' ? 'good' : 'outline'}">${r.kind} report</span></div>
        <p>${esc(project(s.projectId)?.name)} · ${esc(n?.name ?? '')} · ${esc(acc.label)} · ${rel(r.ts)}</p></div>
        <a class="btn" href="#/sessions/${s.id}">${icon('sessions', 'sm')}Open session</a></div>
      <div class="split">
        <article class="card card-pad" style="font-size:14.5px;line-height:1.6">${renderMd(r.body)}</article>
        <div class="stack">
          <section class="card card-pad"><h3>Session</h3><div class="row mt-s">${statePill(s)}<span class="truncate">${esc(s.title)}</span></div>
            <p class="small muted mt-s">${esc(s.model)} · ${tok(s.tokens.input + s.tokens.output)} tokens${s.costUsd != null ? ` · ${usd(s.costUsd)}` : ''}</p></section>
          <section class="card card-pad"><h3>Other reports in this session</h3><div class="stack tight mt-s">${s.reports.map((x, i) => `<a class="row" href="#/reports/${s.id}/${i}" style="${i === Number(idx) ? 'font-weight:600' : ''}">${icon('report', 'sm')}<span class="truncate">${esc(x.title)}</span><span class="faint small" style="margin-left:auto">${rel(x.ts)}</span></a>`).join('')}</div></section>
        </div>
      </div>`;
  },
};
