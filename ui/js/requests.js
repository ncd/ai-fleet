// Human-in-the-loop request cards: permission requests and AskUserQuestion-style questions.
// Cards are reconciled by key so selections and half-typed replies survive live updates.
import { session, node } from './store.js';
import { esc, icon, rel, modeBadge } from './ui.js';

const KIND = {
  git_push: ['branch', 'Git push'], command: ['terminal', 'Command'], session_spawn: ['plus', 'Start sessions'],
  network: ['bolt', 'Network access'], file_write: ['report', 'File write'], question: ['message', 'Question'],
};

const relSpan = (ts) => `<span data-rel="${ts}">${rel(ts)}</span>`;

export function requestCard(a, { showSession = true } = {}) {
  const s = session(a.sessionId);
  const n = node(s?.nodeId);
  const [ic, label] = KIND[a.kind] ?? ['shield', a.kind];
  const isQ = a.type === 'question';
  const tone = isQ ? 'accent' : a.risk === 'high' ? 'crit' : a.risk === 'medium' ? 'warn' : 'run';
  const head = `<div class="card-head" style="align-items:flex-start">
      <span class="attn" style="padding:0"><span class="ic ${tone}">${icon(ic)}</span></span>
      <div class="grow"><h2>${esc(a.title)}</h2>
        <div class="sub row wrap" style="gap:0">${label}<span class="chip-sep"></span>${a.blocking === false ? '<span title="Asked through the Hub MCP: the agent keeps coordinating other work; only this step waits">agent keeps working</span>' : '<span title="Deferred tool call: the session stopped at this step until you respond">session waiting</span>'}${showSession ? `<span class="chip-sep"></span><a href="#/sessions/${s?.id}"><u>${esc(s?.title ?? a.requestedBy)}</u></a><span class="chip-sep"></span>${esc(n?.name ?? '')}<span class="chip-sep"></span>${s ? modeBadge(s.mode) : ''}` : ''}<span class="chip-sep"></span>${relSpan(a.requestedAt)}</div></div>
      ${isQ ? `<span class="pill accent">${icon('message')}${a.questions.length} question${a.questions.length > 1 ? 's' : ''}</span>` : `<span class="pill ${a.risk === 'high' ? 'crit' : a.risk === 'medium' ? 'warn' : 'neutral'}">${icon(a.risk === 'high' ? 'alert' : 'shield')}${a.risk} risk</span>`}
    </div>`;
  if (isQ) {
    const qs = a.questions.map((q, qi) => {
      const name = `${a.id}-q${qi}`;
      const type = q.multiSelect ? 'checkbox' : 'radio';
      return `<fieldset class="q"><legend class="q-head"><span class="pill outline">${esc(q.header)}</span><b>${esc(q.question)}</b>${q.multiSelect ? '<span class="tiny muted">choose any</span>' : ''}</legend>
        <div class="opts">${q.options.map((o) => `<label class="opt"><input type="${type}" name="${name}" value="${esc(o.label)}"><span><b>${esc(o.label)}</b>${o.description ? `<span class="small muted" style="display:block">${esc(o.description)}</span>` : ''}</span></label>`).join('')}
          <label class="opt opt-other"><input type="${type}" name="${name}" value="__other"><span class="grow"><b>Other</b><input class="input mt-s" data-other-for="${name}" placeholder="Type your own answer"></span></label>
        </div></fieldset>`;
    }).join('');
    return `<section class="card request" data-key="${a.id}">${head}<div class="card-body stack">
      ${qs}
      <textarea class="input" rows="2" data-reply-for="${a.id}" placeholder="Add a note for the agent (optional)"></textarea>
      <div class="row wrap"><span class="tiny muted grow">Answers go back to the agent as the tool result; the session resumes where it stopped.</span>
        <button class="btn primary" data-action="question.submit" data-id="${a.id}">${icon('send', 'sm')}Send answers</button></div>
    </div></section>`;
  }
  return `<section class="card request" data-key="${a.id}">${head}<div class="card-body">
    ${a.detail ? `<div class="code-block">${esc(a.detail)}</div>` : ''}
    ${a.risk === 'high' ? `<div class="notice crit mt-s">${icon('alert', 'sm')}<span>Not reversible. In production this approval is confirmed with your passkey, and the node verifies the signature.</span></div>` : ''}
    <textarea class="input mt" rows="2" data-reply-for="${a.id}" placeholder="Reply to the agent… e.g. “not yet, run the tests first”"></textarea>
    <div class="row wrap mt-s">
      <span class="tiny muted grow">Send reply = don't run it as requested; the agent reads your message and adapts.</span>
      <button class="btn danger" data-action="request.deny" data-id="${a.id}">${icon('x', 'sm')}Deny</button>
      <button class="btn" data-action="request.reply" data-id="${a.id}">${icon('message', 'sm')}Send reply</button>
      <button class="btn good solid" data-action="request.approve" data-id="${a.id}">${icon('check', 'sm')}Approve</button>
    </div></div></section>`;
}

/** Keyed list rendering: inserts/removes/reorders cards without touching existing ones. */
export function reconcile(container, items, render) {
  const existing = new Map([...container.children].filter((e) => e.dataset.key).map((e) => [e.dataset.key, e]));
  const want = new Set(items.map((i) => i.id));
  for (const [k, el] of existing) if (!want.has(k)) el.remove();
  let prev = null;
  for (const it of items) {
    let el = existing.get(it.id);
    if (!el) {
      const t = document.createElement('template');
      t.innerHTML = render(it).trim();
      el = t.content.firstElementChild;
    }
    const ref = prev ? prev.nextElementSibling : container.firstElementChild;
    if (el !== ref) container.insertBefore(el, ref);
    prev = el;
  }
}

/** Read a question card's answers. Returns null (and marks the card) if a question is unanswered. */
export function collectAnswers(a, root = document) {
  const answers = {};
  let missing = false;
  a.questions.forEach((q, qi) => {
    const name = `${a.id}-q${qi}`;
    const picked = [...root.querySelectorAll(`input[name="${name}"]:checked`)].map((i) => {
      if (i.value !== '__other') return i.value;
      return root.querySelector(`[data-other-for="${name}"]`)?.value.trim() || '';
    }).filter(Boolean);
    if (!picked.length) missing = true;
    answers[q.question] = picked.join(', ');
  });
  return missing ? null : answers;
}
