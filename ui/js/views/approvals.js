import { state, session, subscribe } from '../store.js';
import { esc, icon, rel } from '../ui.js';
import { requestCard, reconcile } from '../requests.js';

const RISK_ORDER = { high: 0, medium: 1, low: 2 };
const pending = () => state.approvals.filter((a) => a.status === 'pending')
  .sort((a, b) => (a.type === 'question') - (b.type === 'question') || RISK_ORDER[a.risk] - RISK_ORDER[b.risk] || b.requestedAt - a.requestedAt);

const DECISION = {
  approved: ['good', 'check', 'approved'], denied: ['crit', 'x', 'denied'],
  replied: ['accent', 'message', 'replied'], answered: ['good', 'message', 'answered'],
};

export default {
  title: () => [{ label: 'Inbox' }],
  render: () => `
    <div class="page-head"><div class="grow"><h1>Inbox</h1><p>Agents stop here when they need you: approvals before risky steps, and questions with choices. Answer with one click, or reply in your own words.</p></div></div>
    <div data-region="tabs" style="margin-bottom:14px"></div>
    <div id="req-list" class="stack"></div>
    <div data-region="empty"></div>
    <div data-region="history"></div>`,
  regions: {
    tabs: () => {
      const t = state.ui.apTab ?? 'pending';
      const list = pending();
      const q = list.filter((a) => a.type === 'question').length;
      return `<div class="seg"><button class="${t === 'pending' ? 'on' : ''}" data-action="filter" data-key="apTab" data-v="pending">Waiting <span class="faint">${list.length}</span></button><button class="${t === 'history' ? 'on' : ''}" data-action="filter" data-key="apTab" data-v="history">History</button></div>
        ${t === 'pending' && list.length ? `<span class="small muted" style="margin-left:10px">${list.length - q} approval${list.length - q === 1 ? '' : 's'} · ${q} question${q === 1 ? '' : 's'}</span>` : ''}`;
    },
    empty: () => ((state.ui.apTab ?? 'pending') === 'pending' && !pending().length
      ? `<section class="card"><div class="empty">${icon('check')}<div>All caught up. New requests appear here and as push notifications.</div></div></section>` : ''),
    history: () => {
      if ((state.ui.apTab ?? 'pending') !== 'history') return '';
      const hist = state.approvals.filter((a) => a.status !== 'pending').sort((a, b) => b.decidedAt - a.decidedAt);
      return `<section class="card"><table class="table responsive"><thead><tr><th>Request</th><th>Outcome</th><th>Session</th><th>Your response</th><th class="r">When</th></tr></thead><tbody>
        ${hist.map((a) => {
          const [cls, ic, label] = DECISION[a.status] ?? ['neutral', 'more', a.status];
          const resp = a.answers ? Object.values(a.answers).join(' · ') + (a.comment ? ` — “${a.comment}”` : '') : a.comment || '—';
          return `<tr><td class="primary" data-l="Request">${esc(a.title)}</td><td data-l="Outcome"><span class="pill ${cls}">${icon(ic)}${label}</span></td>
          <td data-l="Session"><a href="#/sessions/${a.sessionId}"><u>${esc(session(a.sessionId)?.title ?? a.requestedBy)}</u></a></td><td data-l="Your response" class="muted">${esc(resp)}</td><td data-l="When" class="r muted">${rel(a.decidedAt)}</td></tr>`;
        }).join('')}</tbody></table></section>`;
    },
  },
  mount: (root) => {
    const list = root.querySelector('#req-list');
    const paint = () => reconcile(list, (state.ui.apTab ?? 'pending') === 'pending' ? pending() : [], (a) => requestCard(a));
    paint();
    return subscribe(paint);
  },
};
