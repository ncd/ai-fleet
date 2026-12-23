// LIVE jobs (O7): orchestrated work as the Hub sees it — the orchestrator, its tasks grouped by
// node, dependencies, wait reasons, attempts, handovers and reports. Nothing here is invented.
import { esc, icon, rel } from '../ui.js';
import { gitLinksRow } from './inbox.js';

const PILL = { completed: 'good', running: 'run', queued: 'neutral', blocked: 'neutral', failed: 'crit', cancelled: 'neutral', open: 'run', closed: 'neutral' };
const pill = (st) => `<span class="pill ${PILL[st] ?? 'neutral'}">${esc(st)}</span>`;
const nodeOf = (state, id) => state.nodes.find((n) => n.id === id);
const detail = new Map(); // jobId → { tasks, reports }

/** Depth in the dependency graph (0 = no dependencies), for an indented plan. */
function depths(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map();
  const d = (t) => {
    if (memo.has(t.id)) return memo.get(t.id);
    memo.set(t.id, 0);
    const v = t.dependsOn.length ? 1 + Math.max(...t.dependsOn.map((id) => (byId.has(id) ? d(byId.get(id)) : 0))) : 0;
    memo.set(t.id, v);
    return v;
  };
  return new Map(tasks.map((t) => [t.id, d(t)]));
}

/**
 * O8g-1: a task's Git state. Node claims (local, claimed) are shown as unverified; only states the
 * Hub verified on GitHub (published, reviewed, merged) are shown as such, with time and SHA.
 */
const GIT_STATE = {
  pending: ['neutral', 'waiting for base'], workspace_ready: ['neutral', 'worktree ready (node claim)'],
  local_committed: ['warn', 'committed locally (unverified)'], publish_claimed: ['warn', 'pushed (node claim, verifying)'],
  publish_unverified: ['crit', 'not found on GitHub'], remote_published: ['good', 'verified on GitHub'],
  reviewed: ['good', 'reviewed'], merged: ['good', 'merged'], failed: ['crit', 'failed'], abandoned: ['neutral', 'abandoned'],
};
export function gitLine(g, taskId = null) {
  if (!g) return '';
  const [tone, label] = GIT_STATE[g.state] ?? ['neutral', g.state];
  const sha = g.state === 'merged' ? g.mergeSha : g.state === 'reviewed' ? g.reviewedSha : g.verified ? g.remoteHeadSha : null;
  const repo = String(g.repo).replace(/^github\.com\//, '');
  return `<div class="ar-sub" data-git="${esc(g.state)}">${icon('branch', 'sm')}<code class="small">${esc(repo)}</code> <code class="small muted" title="${esc(g.branch)}">${esc(String(g.branch).split('/').pop().slice(0, 8))}</code>
    <span class="pill ${tone}">${esc(label)}</span>${sha ? ` <code class="small">${esc(String(sha).slice(0, 7))}</code>` : ''}${g.verified && g.verifiedAt ? ` <span class="small muted">verified ${rel(g.verifiedAt)}</span>` : ''}</div>
    ${g.verified ? gitLinksRow(g) : ''}
    ${g.verified && taskId ? `<div class="row" style="gap:8px"><button class="btn sm" data-live="git-details" data-task="${esc(taskId)}">${icon('branch', 'sm')}Diff &amp; CI from GitHub</button></div><div data-git-details="${esc(taskId)}"></div>` : ''}`;
}

/** The limits of a job's grant, as far as they are set (direct jobs have none or only some). */
export function grantText(g) {
  if (!g) return '';
  const parts = [];
  if (Number.isInteger(g.maxTasks)) parts.push(`up to ${g.maxTasks} tasks`);
  if (Array.isArray(g.allowedNodeIds)) parts.push(`on ${g.allowedNodeIds.length} allowed node(s)`);
  return parts.length ? ` · ${parts.join(' ')}` : '';
}

/** Who is waiting on the owner for this job: the orchestrator's questions and the Hub's Git reviews. */
export function waitingNotice(approvals, jobId) {
  const mine = (approvals ?? []).filter((a) => a.jobId === jobId && a.status === 'pending');
  if (!mine.length) return '';
  const reviews = mine.filter((a) => a.requestedBy === 'hub:review').length;
  const questions = mine.length - reviews;
  const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
  const what = [questions ? n(questions, 'question', 'questions') : '', reviews ? n(reviews, 'review', 'reviews') : ''].filter(Boolean).join(' and ');
  const who = questions && reviews ? 'The orchestrator and a Git review are waiting for you' : reviews ? (reviews === 1 ? 'A Git review is waiting for you' : 'Git reviews are waiting for you') : 'The orchestrator is waiting for you';
  return `<div class="notice warn mt-s">${icon('message', 'sm')}<span>${who}: <a href="#/inbox"><u>${what} in your inbox</u></a>.</span></div>`;
}

/** O8g-2: diff statistics and check runs read by the Hub from GitHub (not reported by nodes). */
export function gitDetailsHtml(d) {
  const files = d.files.map((f) => `<div class="list-row"><code class="small truncate grow">${esc(f.filename)}</code><span class="small muted">${esc(f.status)}</span>
    <span class="small good-text">+${Number(f.additions) || 0}</span><span class="small crit-text">−${Number(f.deletions) || 0}</span></div>`).join('');
  const runs = d.checkRuns.map((c) => `<span class="pill ${c.conclusion === 'success' ? 'good' : c.conclusion && c.conclusion !== 'neutral' && c.conclusion !== 'skipped' ? 'crit' : 'neutral'}">${esc(c.name)}: ${esc(c.conclusion ?? c.status)}</span>`).join(' ');
  return `<div class="card card-pad stack tight mt-s"><div class="small muted">From GitHub · ${esc(String(d.base).slice(0, 7))}…${esc(String(d.head).slice(0, 7))} · ${d.files.length} file${d.files.length === 1 ? '' : 's'}${d.truncated ? ' (first 300)' : ''}</div>
    <div class="card-list">${files || '<div class="card-pad muted small">No file changes.</div>'}</div>
    <div class="row wrap" style="gap:6px">${runs || '<span class="small muted">No check runs.</span>'}</div></div>`;
}

function taskRow(state, t, byId, depth = 0) {
  const isOrch = t.key === 'orchestrator';
  const kind = isOrch ? 'orchestrator' : t.kind === 'reasoning' ? 'AI' : 'no AI';
  const st = t.status === 'running' ? '<span class="spin" aria-label="running"></span>'
    : `<span class="st ${PILL[t.status] === 'good' ? 'good' : PILL[t.status] === 'crit' ? 'crit' : 'neutral'}">${icon(t.status === 'completed' ? 'check' : t.status === 'failed' ? 'alert' : t.status === 'cancelled' ? 'x' : 'clock', 'sm')}</span>`;
  const deps = t.dependsOn.map((id) => byId.get(id)?.key ?? id.slice(0, 8));
  const sub = [
    t.waitReason ? `<span class="warn-text">${esc(t.waitReason)}</span>` : '',
    deps.length ? `after ${esc(deps.join(', '))}` : '',
    t.attempts > 1 ? `attempt ${t.attempts}` : '',
    t.session?.state && t.status === 'running' && t.session.state !== 'running' ? `session ${esc(t.session.state)}` : '',
    t.error && t.status !== 'completed' ? esc(t.error.slice(0, 160)) : '',
    t.status === 'completed' && t.summary ? esc(t.summary.replace(/^Output:\n/, '').split('\n')[0].slice(0, 140)) : '',
  ].filter(Boolean).join(' · ');
  return `<div class="agent-row kind-${isOrch ? 'orchestrator' : 'task'}" style="margin-left:${depth * 22}px">${st}
    <div class="grow" style="min-width:0"><div class="ar-title"><span class="kind">${esc(kind)}</span><span class="truncate">${esc(t.title)}</span>${t.key && !isOrch && t.key !== t.title ? `<code class="small muted">${esc(t.key)}</code>` : ''}</div>
      <div class="ar-sub">${sub || esc(t.status)}</div>${gitLine(t.git, t.id)}</div>
    <div class="ar-time">${pill(t.status)}${t.session ? `<a class="small" href="#/sessions/${esc(t.session.id)}">session</a>` : ''}${taskActions(state, t)}</div></div>`;
}

/** DF-1: the owner's per-task controls (open jobs only; the Hub re-checks everything). */
export function taskActions(state, t) {
  if ((state.jobs ?? []).find((j) => j.id === t.jobId)?.status !== 'open') return '';
  if (t.status === 'failed') return `<button class="btn sm" data-live="task-retry" data-id="${esc(t.id)}">${icon('refresh', 'sm')}Retry</button>`;
  if (t.status === 'running' || t.status === 'queued' || t.status === 'blocked') return `<button class="btn sm ghost" data-live="task-cancel" data-id="${esc(t.id)}">${icon('stop', 'sm')}Cancel</button>`;
  return '';
}

function participants(state, tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const orch = tasks.find((t) => t.key === 'orchestrator');
  const groups = new Map();
  for (const t of tasks) {
    const k = t.session?.nodeId ?? 'unplaced';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(t);
  }
  const orchNode = orch?.session?.nodeId;
  const ordered = [...groups.entries()].sort(([a], [b]) => (b === orchNode) - (a === orchNode) || (a === 'unplaced') - (b === 'unplaced'));
  return ordered.map(([nid, list]) => {
    const n = nodeOf(state, nid);
    const live = list.filter((t) => t.status === 'running').length;
    return `<div class="node-group ${nid === orchNode ? 'orch' : ''}">
      <div class="ng-head"><span class="dot ${n?.online ? '' : 'off'}"></span>${n ? `<a href="#/nodes/${esc(n.id)}"><b>${esc(n.name)}</b></a>` : '<b>Not placed yet</b>'}
        ${nid === orchNode ? `<span class="pill accent">${icon('branch')}orchestrator</span>` : ''}
        <span class="small muted">${live} running · ${list.length} task${list.length === 1 ? '' : 's'}</span></div>
      ${list.map((t) => taskRow(state, t, byId)).join('')}</div>`;
  }).join('') || '<p class="muted small">No tasks yet.</p>';
}

function plan(state, tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const dep = depths(tasks);
  return [...tasks].filter((t) => t.key !== 'orchestrator').sort((a, b) => dep.get(a.id) - dep.get(b.id) || a.createdAt - b.createdAt)
    .map((t) => taskRow(state, t, byId, dep.get(t.id))).join('') || '<p class="muted small">The orchestrator has not created any task yet.</p>';
}

export const jobsView = {
  route: /^jobs$/,
  title: () => [{ label: 'Jobs' }],
  render: () => `<div class="page-head"><div class="grow"><h1>Jobs</h1><p>Orchestrated work: an AI CLI plans and dispatches tasks across your nodes.</p></div>
      <button class="btn primary" data-live="orchestrate">${icon('branch', 'sm')}Orchestrate</button></div>
    <section class="card"><div class="card-list" data-region="list"></div></section>`,
  regions: {
    list: ({ state }) => [...(state.jobs ?? [])].reverse().map((j) => {
      const counts = Object.entries(j.tasks).map(([k, v]) => `${v} ${k}`).join(' · ') || 'no tasks';
      return `<a class="list-row" href="#/jobs/${esc(j.id)}"><div class="grow" style="min-width:0"><div class="title-line"><span class="truncate">${esc(j.title)}</span>${j.orchestratorTaskId ? `<span class="pill outline">${icon('branch')}orchestrated</span>` : ''}</div>
        <div class="meta">${esc(counts)} · ${rel(j.createdAt)}</div></div><div class="right">${pill(j.status)}</div></a>`;
    }).join('') || '<div class="card-pad muted">No jobs yet. Start one with Orchestrate.</div>',
  },
  // Orchestrate / orch-submit are handled app-wide (the top-bar button opens the same dialog).
};

export const jobView = {
  route: /^jobs\/([\w-]+)$/,
  title: ({ state, params }) => [{ label: 'Jobs', href: '#/jobs' }, { label: (state.jobs ?? []).find((j) => j.id === params[0])?.title ?? 'Job' }],
  render: () => `<div data-region="head"></div>
    <div class="split mt">
      <div class="stack">
        <section class="card"><div class="card-head"><div class="grow"><h2>Participants</h2><div class="sub">Grouped by node; the orchestrator\u2019s node first</div></div></div><div class="card-body" style="padding-top:6px" data-region="participants"></div></section>
        <section class="card"><div class="card-head"><div class="grow"><h2>Plan</h2><div class="sub">Tasks in dependency order</div></div></div><div class="card-body" style="padding-top:6px" data-region="plan"></div></section>
      </div>
      <div class="stack">
        <section class="card"><div class="card-head"><h2>Orchestrator</h2></div><div class="card-body small" data-region="orch"></div></section>
        <section class="card"><div class="card-head"><h2>Reports</h2></div><div class="card-list" data-region="reports"></div></section>
      </div>
    </div>`,
  regions: {
    head: ({ state, params }) => {
      const j = (state.jobs ?? []).find((x) => x.id === params[0]);
      if (!j) return '<p class="muted">Loading…</p>';
      return `<div class="page-head" style="margin-bottom:0"><div class="grow"><div class="row wrap" style="gap:10px"><h1>${esc(j.title)}</h1>${pill(j.status)}</div>
        ${j.goal && j.goal.trim() !== j.title ? `<p style="white-space:pre-wrap">${esc(j.goal)}</p>` : ''}
        <p class="small muted">id <code>${esc(j.id)}</code> · ${rel(j.createdAt)}${grantText(j.grant)}${j.checkpointAt ? ` · checkpoint ${rel(j.checkpointAt)}` : ''}</p></div>
        ${j.status === 'open' ? `<button class="btn" data-live="job-cancel" data-id="${esc(j.id)}">${icon('stop', 'sm')}Cancel job</button>` : ''}</div>
        ${waitingNotice(state.approvals, j.id)}`;
    },
    participants: ({ state, params }) => detail.has(params[0]) ? participants(state, detail.get(params[0]).tasks) : '<p class="muted small">Loading…</p>',
    plan: ({ state, params }) => detail.has(params[0]) ? plan(state, detail.get(params[0]).tasks) : '',
    orch: ({ state, params }) => {
      const tasks = detail.get(params[0])?.tasks ?? [];
      const o = tasks.find((t) => t.key === 'orchestrator');
      if (!o) return '<p class="muted">Not orchestrated (tasks were created directly).</p>';
      const n = nodeOf(state, o.session?.nodeId);
      const handovers = (detail.get(params[0])?.reports ?? []).filter((r) => r.title === 'Orchestrator handover').length;
      return `<div class="row wrap" style="gap:8px">${pill(o.status)}<span>${n ? `on <a href="#/nodes/${esc(n.id)}"><b>${esc(n.name)}</b></a>` : 'not placed'}</span>${o.attempts > 1 ? `<span class="pill accent">${icon('branch')}attempt ${o.attempts}</span>` : ''}</div>
        ${o.waitReason ? `<p class="mt-s warn-text">${esc(o.waitReason)} — execution tasks keep running meanwhile.</p>` : ''}
        ${handovers ? `<p class="mt-s muted">${handovers} handover${handovers === 1 ? '' : 's'}: a new orchestrator continued from the last checkpoint on another AI-capable node.</p>` : ''}
        ${o.status === 'completed' && o.summary ? `<pre class="code-block mt-s" style="white-space:pre-wrap">${esc(o.summary)}</pre>` : ''}
        ${o.status === 'failed' && o.error ? `<p class="mt-s crit-text">${esc(o.error)}</p>` : ''}`;
    },
    reports: ({ params }) => (detail.get(params[0])?.reports ?? []).map((r) => `<details class="list-row" style="display:block"><summary><b>${esc(r.title)}</b> <span class="pill ${r.kind === 'final' ? 'good' : 'neutral'}">${esc(r.kind)}</span> <span class="small muted">${rel(r.createdAt)}</span></summary>
      <pre class="code-block" style="white-space:pre-wrap;max-height:40vh;overflow:auto">${esc(r.body)}</pre></details>`).join('') || '<div class="card-pad muted small">No reports yet.</div>',
  },
  mount(root, ctx) {
    const id = ctx.params[0];
    let stopped = false;
    const load = async () => {
      try {
        const [tasks, reports] = await Promise.all([ctx.call('task_list', { jobId: id }), ctx.call('report_list', { jobId: id })]);
        detail.set(id, { tasks, reports });
        ctx.refresh();
      } catch { /* retry next tick */ }
      if (!stopped) setTimeout(load, 1500);
    };
    load();
    jobView.unmount = () => { stopped = true; };
  },
  async onClick(el, ctx) {
    if (el.dataset.live === 'git-details') {
      const box = document.querySelector(`[data-git-details="${CSS.escape(el.dataset.task)}"]`);
      try {
        el.disabled = true;
        box.innerHTML = gitDetailsHtml(await ctx.call('task_git_details', { taskId: el.dataset.task }));
      } catch (e) {
        box.innerHTML = `<p class="small crit-text">${esc(e.message)}</p>`;
      } finally {
        el.disabled = false;
      }
      return;
    }
    if (el.dataset.live === 'task-retry' || el.dataset.live === 'task-cancel') {
      const retry = el.dataset.live === 'task-retry';
      if (!retry && !confirm('Cancel this task and its running attempt?')) return;
      el.disabled = true;
      try {
        try {
          await ctx.call(retry ? 'task_retry' : 'task_cancel', { taskId: el.dataset.id });
        } catch (e) {
          // I2: a lost attempt may still run on its node; overriding that is the owner's explicit, audited choice.
          if (!(retry && e.code === 'previous_attempt_unconfirmed')) throw e;
          if (!confirm('The previous attempt was lost and may still be running on its node. Start a new attempt anyway?')) return;
          await ctx.call('task_retry', { taskId: el.dataset.id, force: true });
        }
      } catch (e) {
        alert(e.message);
      } finally {
        el.disabled = false;
        ctx.refresh();
      }
      return;
    }
    if (el.dataset.live === 'job-cancel' && confirm('Cancel this job and every unfinished task?')) {
      await ctx.call('job_cancel', { jobId: el.dataset.id });
      ctx.refresh();
    }
  },
};

/**
 * DF-9: the repos the fleet can work on (union of every node's `git.repos`; `push-fleet` wins over
 * `read`). Checking one is the owner's Git grant for the job. Nothing is rendered without repos.
 */
export function repoChoicesHtml(caps) {
  const access = new Map();
  for (const r of (caps ?? []).flatMap((n) => n.git?.repos ?? [])) if (access.get(r.repo) !== 'push-fleet') access.set(r.repo, r.access);
  if (!access.size) return '';
  const pushable = [...access].filter(([, a]) => a === 'push-fleet');
  const preset = pushable.length === 1 ? pushable[0][0] : null;
  const rows = [...access].sort(([a], [b]) => a.localeCompare(b)).map(([repo, a]) => `<label class="row" style="gap:8px"><input type="checkbox" name="repo" value="${esc(repo)}"${repo === preset ? ' checked' : ''}>
      <code class="small">${esc(String(repo).replace(/^github\.com\//, ''))}</code> <span class="pill ${a === 'push-fleet' ? 'accent' : 'neutral'}">${esc(a)}</span></label>`).join('');
  return `<div class="field"><label>Repositories (optional)</label>${rows}<span class="hint">Git tasks of this job may only use the checked repositories. None checked means no Git.</span></div>`;
}

/** The Hub's job title limit (createJob). */
const TITLE_MAX = 200;

/** `orchestrate` arguments: an empty name is omitted, so the Hub titles the job from the goal. */
export function orchestrateArgs({ goal, name, repos }) {
  const title = String(name ?? '').trim().slice(0, TITLE_MAX).trim();
  return { goal, ...(title ? { title } : {}), ...(repos.length ? { allowedRepos: repos } : {}) };
}

export function orchestrateModal(caps) {
  document.getElementById('overlay').innerHTML = `<div class="overlay" data-live="modal-backdrop"><div class="modal wide" role="dialog" aria-modal="true" aria-labelledby="or-title">
    <div class="modal-head"><h2 id="or-title">Orchestrate <span class="mode-badge live" style="margin-left:6px">LIVE</span></h2><button class="btn ghost icon-only" data-live="modal-close" aria-label="Close">${icon('x')}</button></div>
    <form id="or-form" class="modal-body" onsubmit="return false">
      <div class="field"><label>Name (optional)</label><input class="input" name="name" maxlength="${TITLE_MAX}" autocomplete="off" placeholder="Short name for this job"></div>
      <div class="field"><label>Goal</label><textarea class="input" name="goal" rows="5" required placeholder="What should be done? The orchestrator decides how and where."></textarea></div>
      ${repoChoicesHtml(caps)}
      <div class="notice neutral">${icon('shield', 'sm')}<span>An AI CLI (Claude Code) on an AI-capable node becomes the orchestrator. It uses <b>your node's subscription login</b> and a job-scoped token — never your owner token. It waits if no AI node is available.</span></div>
      <div class="notice crit" id="or-error" hidden></div>
    </form>
    <div class="modal-foot"><button class="btn" data-live="modal-close">Cancel</button><button class="btn primary" data-live="orch-submit">${icon('branch', 'sm')}Start</button></div></div></div>`;
}

export async function submitOrchestrate(ctx) {
  const form = document.getElementById('or-form');
  if (!form.reportValidity()) return;
  const fd = new FormData(form);
  try {
    // Goal, name and Git grant only: the orchestrator decides decomposition, nodes and drivers (product direction).
    const r = await ctx.call('orchestrate', orchestrateArgs({ goal: String(fd.get('goal')), name: fd.get('name'), repos: fd.getAll('repo').map(String) }));
    document.getElementById('overlay').innerHTML = '';
    await ctx.refresh();
    location.hash = `#/jobs/${r.job.id}`;
  } catch (err) {
    const box = document.getElementById('or-error');
    box.hidden = false;
    box.textContent = `Could not start: ${err.message}`;
  }
}
