import { state, account, node, accountAvailable } from '../store.js';
import { esc, icon, rel, dur, pct, usd, meter, modeBadge, statePill } from '../ui.js';
import { sessionRow } from './dashboard.js';

const PROVIDER = { anthropic: 'Anthropic', openai: 'OpenAI' };

function windowsBlock(a) {
  return a.windows.map((w) => `${meter(w.label, w.util, { status: w.status, markAt: w.key === 'rpm' ? undefined : a.policy.pauseAtUtilization })}
    <div class="tiny faint" style="margin:2px 0 0 86px">${w.detail ? `${esc(w.detail)} · ` : ''}${w.status === 'rejected' ? '<b style="color:var(--critical-ink)">rejected</b> · ' : ''}resets in ${dur(w.resetsAt - Date.now())}</div>`).join('');
}

function boundNodes(a) {
  if (a.mode === 'hub_api') return state.nodes.filter((n) => n.policy.allowedModes.includes('hub_api'));
  return state.nodes.filter((n) => n.logins.some((l) => l.accountId === a.id));
}

function accountCard(a) {
  const nodes = boundNodes(a);
  const sessions = state.sessions.filter((s) => s.accountId === a.id);
  const active = sessions.filter((s) => ['running', 'resuming', 'assigned', 'awaiting_approval'].includes(s.state)).length;
  const waiting = sessions.filter((s) => s.state === 'queued' || (s.state === 'paused' && s.pauseReason === 'quota')).length;
  return `<a class="card link" href="#/accounts/${a.id}" style="display:block">
    <div class="card-head" style="align-items:flex-start"><div class="grow"><div class="row wrap"><h2>${esc(a.label)}</h2>${modeBadge(a.mode, true)}</div>
      <div class="sub">${PROVIDER[a.provider]} · ${esc(a.plan)} · ${a.scope === 'personal' ? 'personal' : 'shared with tenant'}</div></div>
      ${accountAvailable(a) ? '<span class="pill good">' + icon('check') + 'available</span>' : '<span class="pill crit">' + icon('gauge') + 'exhausted</span>'}</div>
    <div class="card-body">${windowsBlock(a)}
      <div class="row wrap mt small muted" style="gap:0"><span>${active}/${a.policy.maxConcurrentSessions} active</span>${waiting ? `<span class="chip-sep"></span><span style="color:var(--warning-ink)">${waiting} waiting for reset</span>` : ''}<span class="chip-sep"></span><span>${a.mode === 'hub_api' ? 'any hub_api node' : nodes.map((n) => n.name).join(', ') || 'no node logged in'}</span></div>
      <div class="tiny faint mt-s">signal: ${esc(a.signal)}</div></div></a>`;
}

export const accountsList = {
  title: () => [{ label: 'Accounts & quota' }],
  render: () => `
    <div class="page-head"><div class="grow"><h1>Accounts & quota</h1><p>Quota belongs to the account, not the node. Sessions pause at the threshold and resume at reset — never switched to another personal account.</p></div>
      <button class="btn primary" data-action="account.register">${icon('plus', 'sm')}Register account</button></div>
    <div class="grid cols-2" data-region="cards"></div>
    <div class="grid cols-2 mt">
      <div class="notice neutral">${icon('lock', 'sm')}<span><b>A · Node subscription</b> — personal plans (Claude Max, ChatGPT Pro). The login lives on each node; the Hub stores no secret. Quota comes from the CLI's own rate-limit signal.</span></div>
      <div class="notice neutral">${icon('key', 'sm')}<span><b>B · Hub API key</b> — for shared and automated work. The key is encrypted in the Hub; nodes get short-lived session tokens. Exact cost and budgets.</span></div>
    </div>`,
  regions: { cards: () => state.accounts.map(accountCard).join('') },
};

export const accountDetail = {
  title: (id) => [{ label: 'Accounts', href: '#/accounts' }, { label: account(id)?.label ?? 'Not found' }],
  render: (id) => {
    const a = account(id);
    if (!a) return '<div class="empty">Account not found.</div>';
    const p = a.policy;
    return `<div data-region="head"></div>
      <div class="split mt">
        <div class="stack">
          <section class="card"><div class="card-head"><h2>Quota windows</h2><span class="small muted">${esc(a.signal)}</span></div><div class="card-body" data-region="windows"></div></section>
          <section class="card"><div class="card-head"><h2>Sessions on this account</h2></div><div class="card-list" data-region="sessions"></div></section>
        </div>
        <div class="stack">
          <section class="card"><div class="card-head"><h2>Quota policy</h2></div>
            <form class="card-body stack" data-form="account-policy">
              <div class="field"><label>Pause new work at utilization</label><div class="row"><input class="input" type="number" name="pauseAt" min="50" max="100" value="${Math.round(p.pauseAtUtilization * 100)}" style="width:90px"><span class="muted">%</span></div><span class="hint">Running sessions stop at their next safe boundary; they resume at reset.</span></div>
              <div class="field"><label>Max concurrent sessions</label><input class="input" type="number" name="maxConc" min="1" max="${a.mode === 'hub_api' ? 32 : 3}" value="${p.maxConcurrentSessions}" style="width:90px">${a.mode === 'node_subscription' ? '<span class="hint">Capped at 3 for personal subscriptions.</span>' : ''}</div>
              <div class="field"><label>Fallback cool-down when no reset time is known</label><div class="row"><input class="input" type="number" name="cooldown" min="1" value="${p.fallbackCooldownMin}" style="width:90px"><span class="muted">minutes</span></div><span class="hint">Used only if the provider gives no reset signal. Windows are never hardcoded.</span></div>
              ${a.mode === 'hub_api' ? `<div class="field"><label>Monthly budget</label><div class="row"><span class="muted">$</span><input class="input" type="number" name="budget" min="1" value="${a.budgetUsd}" style="width:110px"></div></div>` : ''}
              <div class="field"><label>Windows</label><div class="stack tight">${(p.windows ?? []).map((w) => `<div class="row small"><code>${esc(w.name)}</code><span class="muted">${w.hours >= 1 ? `${w.hours}h` : `${Math.round(w.hours * 60)}m`}${w.maxRequests ? ` · ${w.maxRequests} requests` : ''}</span></div>`).join('') || '<span class="small muted">Learned from provider signals</span>'}</div></div>
              <button type="button" class="btn primary" data-action="account.save" data-id="${a.id}" style="align-self:flex-start">Save policy</button>
            </form></section>
          <section class="card card-pad" data-region="guard"></section>
        </div>
      </div>`;
  },
  regions: {
    head: (id) => {
      const a = account(id);
      return `<div class="page-head" style="margin-bottom:0"><div class="grow"><div class="row wrap" style="gap:10px"><h1>${esc(a.label)}</h1>${modeBadge(a.mode, true)}${accountAvailable(a) ? '<span class="pill good">' + icon('check') + 'available</span>' : '<span class="pill crit">' + icon('gauge') + 'exhausted</span>'}</div>
        <p>${PROVIDER[a.provider]} · ${esc(a.plan)} · ${a.scope === 'personal' ? 'personal — only your sessions' : 'shared with the tenant'}${a.keyHint ? ` · key <code>${esc(a.keyHint)}</code> (write-only)` : ''}</p></div>
        <button class="btn" data-action="new-session" data-account="${a.id}" ${accountAvailable(a) ? '' : 'title="Will be queued until reset"'}>${icon('plus', 'sm')}New session</button></div>`;
    },
    windows: (id) => {
      const a = account(id);
      const nodes = boundNodes(a);
      return `${windowsBlock(a)}
        <div class="mt small"><span class="muted">${a.mode === 'hub_api' ? 'Eligible nodes (policy allows hub_api):' : 'Logged in on:'}</span> ${nodes.map((n) => `<a href="#/nodes/${n.id}"><u>${esc(n.name)}</u></a>`).join(', ') || '—'}</div>
        ${a.mode === 'node_subscription' ? `<p class="tiny faint mt-s">The same login on several machines shares one quota. Exhaustion reported by any node pauses sessions on all of them.</p>` : `<p class="tiny faint mt-s">Spent ${usd(a.spentUsd)} of ${usd(a.budgetUsd)} this month. At the budget, sessions pause until you raise it.</p>`}`;
    },
    sessions: (id) => state.sessions.filter((s) => s.accountId === id).map((s) => sessionRow(s)).join('') || '<div class="empty">No sessions.</div>',
    guard: (id) => {
      const a = account(id);
      return a.mode === 'node_subscription'
        ? `<h3>Guardrails</h3><ul class="small muted" style="padding-left:18px;margin:8px 0 0;line-height:1.7"><li>Personal: only your own sessions can use it.</li><li>No secret stored in the Hub; login stays on the node.</li><li>Never auto-switched to another personal account.</li><li>At most 3 sessions at once.</li></ul>`
        : `<h3>Guardrails</h3><ul class="small muted" style="padding-left:18px;margin:8px 0 0;line-height:1.7"><li>Key encrypted at rest, never shown again.</li><li>Nodes get a session token, revoked on pause/end.</li><li>Hub enforces request windows and budget before calling the provider.</li></ul>`;
    },
  },
};
