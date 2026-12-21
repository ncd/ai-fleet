import { state, session, node } from '../store.js';
import { esc, icon, rel, modeBadge } from '../ui.js';

const KIND = {
  git_push: ['branch', 'Git push'], command: ['terminal', 'Command'], session_spawn: ['plus', 'Start sessions'],
  network: ['bolt', 'Network access'], file_write: ['report', 'File write'],
};

function card(a) {
  const s = session(a.sessionId);
  const n = node(s?.nodeId);
  const [ic, label] = KIND[a.kind] ?? ['shield', a.kind];
  return `<section class="card" id="ap-${a.id}">
    <div class="card-head" style="align-items:flex-start">
      <span class="attn" style="padding:0"><span class="ic ${a.risk === 'high' ? 'crit' : a.risk === 'medium' ? 'warn' : 'run'}">${icon(ic)}</span></span>
      <div class="grow"><h2>${esc(a.title)}</h2>
        <div class="sub row wrap" style="gap:0">${label}<span class="chip-sep"></span><a href="#/sessions/${s?.id}"><u>${esc(s?.title ?? a.requestedBy)}</u></a><span class="chip-sep"></span>${esc(n?.name ?? '')}<span class="chip-sep"></span>${s ? modeBadge(s.mode) : ''}<span class="chip-sep"></span>${rel(a.requestedAt)}</div></div>
      <span class="pill ${a.risk === 'high' ? 'crit' : a.risk === 'medium' ? 'warn' : 'neutral'}">${icon(a.risk === 'high' ? 'alert' : 'shield')}${a.risk} risk</span>
    </div>
    <div class="card-body">
      ${a.detail ? `<div class="code-block">${esc(a.detail)}</div>` : ''}
      ${a.risk === 'high' ? `<div class="notice crit mt-s">${icon('alert', 'sm')}<span>Not reversible. In production this approval is confirmed with your passkey, and the node verifies the signature.</span></div>` : ''}
      <div class="row wrap mt">
        <input class="input grow" style="min-width:180px" data-comment-for="${a.id}" placeholder="Comment for the agent (optional)">
        <button class="btn danger" data-action="approval.deny" data-id="${a.id}">${icon('x', 'sm')}Deny</button>
        <button class="btn good solid" data-action="approval.approve" data-id="${a.id}">${icon('check', 'sm')}Approve</button>
      </div>
    </div></section>`;
}

export default {
  title: () => [{ label: 'Approval inbox' }],
  render: () => `
    <div class="page-head"><div class="grow"><h1>Approval inbox</h1><p>Agents pause here before risky steps: pushes, destructive commands, network access, spending API budget.</p></div></div>
    <div data-region="tabs" style="margin-bottom:14px"></div>
    <div data-region="list" class="stack"></div>`,
  regions: {
    tabs: () => {
      const t = state.ui.apTab ?? 'pending';
      const n = state.approvals.filter((a) => a.status === 'pending').length;
      return `<div class="seg"><button class="${t === 'pending' ? 'on' : ''}" data-action="filter" data-key="apTab" data-v="pending">Pending <span class="faint">${n}</span></button><button class="${t === 'history' ? 'on' : ''}" data-action="filter" data-key="apTab" data-v="history">History</button></div>`;
    },
    list: () => {
      const t = state.ui.apTab ?? 'pending';
      if (t === 'pending') {
        const list = state.approvals.filter((a) => a.status === 'pending').sort((a, b) => ({ high: 0, medium: 1, low: 2 })[a.risk] - ({ high: 0, medium: 1, low: 2 })[b.risk]);
        return list.length ? list.map(card).join('') : `<section class="card"><div class="empty">${icon('check')}<div>All caught up. New requests appear here and as push notifications.</div></div></section>`;
      }
      const hist = state.approvals.filter((a) => a.status !== 'pending').sort((a, b) => b.decidedAt - a.decidedAt);
      return `<section class="card"><table class="table responsive"><thead><tr><th>Request</th><th>Decision</th><th>Session</th><th>Comment</th><th class="r">When</th></tr></thead><tbody>
        ${hist.map((a) => `<tr><td class="primary" data-l="Request">${esc(a.title)}</td><td data-l="Decision"><span class="pill ${a.status === 'approved' ? 'good' : 'crit'}">${icon(a.status === 'approved' ? 'check' : 'x')}${a.status}</span></td>
          <td data-l="Session"><a href="#/sessions/${a.sessionId}"><u>${esc(session(a.sessionId)?.title ?? a.requestedBy)}</u></a></td><td data-l="Comment" class="muted">${esc(a.comment || '—')}</td><td data-l="When" class="r muted">${rel(a.decidedAt)}</td></tr>`).join('')}
        </tbody></table></section>`;
    },
  },
};
