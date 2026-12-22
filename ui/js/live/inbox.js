// LIVE inbox (O5): questions an orchestrator asked the owner, and the reports it published.
// Only the owner answers; the Hub validates every answer again.
import { esc, icon, rel } from '../ui.js';

const pending = (state) => (state.approvals ?? []).filter((a) => a.status === 'pending');

function approvalCard(a) {
  const type = a.multiSelect ? 'checkbox' : 'radio';
  const options = a.options.map((o) => `<label class="row" style="gap:8px;align-items:flex-start;margin:4px 0">
      <input type="${type}" name="choice" value="${esc(o.id)}"><span><b>${esc(o.label)}</b>${o.description ? `<br><span class="small muted">${esc(o.description)}</span>` : ''}</span></label>`).join('');
  return `<form class="card card-pad stack tight" id="ap-${esc(a.id)}" data-approval="${esc(a.id)}" onsubmit="return false">
    <div class="row wrap" style="gap:8px"><span class="pill warn">${icon('message', 'sm')}question</span><span class="small muted">job ${esc(a.jobId.slice(0, 8))} · asked ${rel(a.createdAt)} · by ${a.requestedBy.startsWith('job:') ? 'the orchestrator' : esc(a.requestedBy)}</span></div>
    <p style="margin:6px 0;white-space:pre-wrap">${esc(a.question)}</p>
    ${a.git ? gitLinksRow(a.git) : ''}
    ${options ? `<div>${options}</div>` : ''}
    ${a.allowText ? `<textarea class="input" name="text" rows="2" placeholder="${a.options.length ? 'Optional: add a note' : 'Your answer'}"></textarea>` : ''}
    <div class="notice crit" data-error hidden></div>
    <div class="row" style="justify-content:flex-end"><button class="btn primary" data-live="answer" data-id="${esc(a.id)}">${icon('send', 'sm')}Answer</button></div>
  </form>`;
}

/** O8f-2: SHA-bound GitHub links for a review (verified values only; opened in a new tab). */
export function gitLinksRow(g) {
  const link = (href, label) => `<a class="btn sm" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
  const parts = [];
  if (g.links?.compare) parts.push(link(g.links.compare, `Diff ${String(g.diffBaseSha).slice(0, 7)}…${String(g.remoteHeadSha).slice(0, 7)}`));
  if (g.links?.pr) parts.push(link(g.links.pr, g.prNumber ? `PR #${g.prNumber}${g.prState ? ` (${g.prState})` : ''}` : 'Open pull request'));
  if (g.ciState) parts.push(`<span class="pill ${g.ciState === 'success' ? 'good' : g.ciState === 'failure' ? 'crit' : 'neutral'}">CI ${esc(g.ciState)}</span>`);
  return parts.length ? `<div class="row wrap" style="gap:8px" data-git-links>${parts.join('')}</div>` : '';
}

function answered(a) {
  const ans = a.answer ? [...a.answer.choices.map((c) => a.options.find((o) => o.id === c)?.label ?? c), ...(a.answer.text ? [`“${a.answer.text}”`] : [])].join(' · ') : a.status;
  return `<div class="list-row"><div class="grow"><div class="truncate">${esc(a.question)}</div><div class="meta">${esc(ans)} · ${rel(a.answeredAt ?? a.createdAt)}</div></div><span class="pill ${a.status === 'answered' ? 'good' : 'neutral'}">${esc(a.status)}</span></div>`;
}

function reportCard(r) {
  return `<details class="list-row" style="display:block"><summary><b>${esc(r.title)}</b> <span class="pill ${r.kind === 'final' ? 'good' : 'neutral'}">${esc(r.kind)}</span> <span class="small muted">job ${esc(r.jobId.slice(0, 8))} · ${rel(r.createdAt)}</span></summary>
    <pre class="code-block" style="white-space:pre-wrap;max-height:40vh;overflow:auto">${esc(r.body)}</pre></details>`;
}

export const inboxView = {
  route: /^inbox$/,
  title: () => [{ label: 'Inbox' }],
  render: () => `<div class="page-head"><div class="grow"><h1>Inbox</h1><p>Questions your orchestrators asked you, and the reports they published. Only you can answer.</p></div></div>
    <div class="stack" data-region="pending"></div>
    <div class="split mt">
      <section class="card"><div class="card-head"><h2>Reports</h2></div><div class="card-list" data-region="reports"></div></section>
      <section class="card"><div class="card-head"><h2>Answered</h2></div><div class="card-list" data-region="history"></div></section>
    </div>`,
  regions: {
    pending: ({ state }) => pending(state).map(approvalCard).join('') || '<section class="card card-pad muted">Nothing waiting for you.</section>',
    reports: ({ state }) => (state.reports ?? []).map(reportCard).join('') || '<div class="card-pad muted small">No reports yet.</div>',
    history: ({ state }) => (state.approvals ?? []).filter((a) => a.status !== 'pending').slice(0, 30).map(answered).join('') || '<div class="card-pad muted small">Nothing answered yet.</div>',
  },
  async onClick(el, ctx) {
    if (el.dataset.live !== 'answer') return;
    const form = document.getElementById(`ap-${el.dataset.id}`);
    const fd = new FormData(form);
    const err = form.querySelector('[data-error]');
    try {
      el.disabled = true;
      await ctx.call('approval_answer', { approvalId: el.dataset.id, choices: fd.getAll('choice').map(String), text: String(fd.get('text') ?? '') || undefined });
      await ctx.refresh();
    } catch (e) {
      err.hidden = false;
      err.textContent = e.message;
      el.disabled = false;
    }
  },
};

export const inboxCount = (state) => pending(state).length;
