// Client-side world simulator: makes the fleet feel live without a backend.
import { SCRIPTS } from './mock.js';
import { state, emit, log, activity, account, node, accountAvailable, toast } from './store.js';

const TICK_MS = 1200;
let timer = null;
let ticks = 0;

export function startSim() {
  stopSim();
  timer = setInterval(() => {
    if (!state.ui.simRunning) return;
    for (let i = 0; i < state.ui.speed; i++) tick();
    emit();
  }, TICK_MS);
}
export function stopSim() {
  if (timer) clearInterval(timer);
  timer = null;
}

function tick() {
  ticks++;
  const now = Date.now();

  // Transitional states (pausing, resuming, assigned, cancelling) settle after a short delay.
  for (const s of state.sessions) {
    if (s.transitionAt && now >= s.transitionAt) {
      const to = s.transitionTo;
      s.transitionAt = null;
      s.transitionTo = null;
      s.state = to.state;
      if (to.pauseReason) s.pauseReason = to.pauseReason;
      if (to.state === 'paused') log(s, 'system', to.pauseReason === 'quota' ? 'Paused (quota) · checkpoint saved' : 'Paused · checkpoint saved (native session id kept for --resume)');
      if (to.state === 'running') log(s, 'system', `${s.agent} running on ${node(s.nodeId)?.name}`);
      if (to.state === 'cancelled') { s.endedAt = now; log(s, 'system', 'Process interrupted · session cancelled'); }
    }
  }

  // Running sessions make progress.
  for (const s of state.sessions) {
    if (s.state !== 'running') continue;
    const n = node(s.nodeId);
    if (!n?.online) continue;
    if (s.followUp) {
      // A delivered instruction is always acknowledged on the next tick.
      log(s, 'assistant', `On it: "${s.followUp.slice(0, 80)}"`);
      s.followUp = null;
    } else if (Math.random() < 0.55) {
      const script = SCRIPTS[s.scriptKey] ?? SCRIPTS.generic;
      const [kind, text] = script[s.scriptPos % script.length];
      log(s, kind, text);
      s.scriptPos++;
    }
    const inc = 0.008 + Math.random() * 0.02;
    s.progress = Math.min(1, s.progress + inc);
    s.step = Math.min(s.total, Math.max(s.step, Math.floor(s.progress * s.total)));
    const tin = 800 + Math.random() * 3000, tout = 200 + Math.random() * 700;
    s.tokens.input += tin; s.tokens.output += tout; s.tokens.cacheRead += tin * 9;
    const acc = account(s.accountId);
    if (acc.mode === 'hub_api') {
      const cost = (tin * 2 + tout * 10) / 1e6 + 0.004;
      s.costUsd = (s.costUsd ?? 0) + cost;
      acc.spentUsd += cost;
      const b = acc.windows.find((w) => w.key === 'budget');
      if (b) { b.util = acc.spentUsd / acc.budgetUsd; b.detail = `$${acc.spentUsd.toFixed(2)} / $${acc.budgetUsd}`; }
      const rpm = acc.windows.find((w) => w.key === 'rpm');
      if (rpm) { rpm.util = Math.min(0.9, 0.12 + Math.random() * 0.3); rpm.detail = `${Math.round(rpm.util * 50)} / 50`; }
    } else {
      for (const w of acc.windows) w.util = Math.min(1.02, w.util + (w.key === 'five_hour' ? 0.0016 : 0.0004));
    }
    // Turn boundary: deliver queued instructions.
    if (s.queuedInstructions.length && Math.random() < 0.35) {
      const ins = s.queuedInstructions.shift();
      log(s, 'system', 'Turn finished · delivering your instruction via --resume');
      s.followUp = ins.text;
    }
    if (ticks % 9 === 0 && Math.random() < 0.5) {
      s.reports.push({ ts: now, kind: 'interim', title: `Progress ${Math.round(s.progress * 100)}%`, body: `Step ${s.step}/${s.total}. ${(SCRIPTS[s.scriptKey] ?? SCRIPTS.generic).find((x) => x[0] === 'progress')?.[1] ?? 'Working.'}` });
    }
    if (s.progress >= 1) finish(s, now);
  }

  // Quota: exhaustion pauses every active session on that ACCOUNT (any node); reset resumes them.
  for (const acc of state.accounts) {
    const pauseAt = acc.policy.pauseAtUtilization ?? 0.95;
    for (const w of acc.windows) {
      if (w.status !== 'rejected' && w.key !== 'rpm' && w.util >= pauseAt) {
        w.status = 'rejected';
        exhaust(acc, w);
      }
      if (w.resetsAt <= now && w.key !== 'budget') {
        const wasRejected = w.status === 'rejected';
        w.util = w.key === 'rpm' ? 0.1 : 0.03;
        w.status = 'allowed';
        w.resetsAt = now + (w.key === 'rpm' ? 60_000 : w.key === 'five_hour' ? 5 * 3600_000 : 7 * 86400_000);
        if (wasRejected) resetAccount(acc);
      }
    }
  }

  // Node metrics jitter.
  for (const n of state.nodes) {
    if (!n.online) continue;
    const running = state.sessions.filter((s) => s.nodeId === n.id && s.state === 'running').length;
    n.cpu = clamp(n.cpu + (Math.random() - 0.5) * 0.08 + (running * 0.08 - n.cpu) * 0.05, 0.03, 0.97);
    n.mem = clamp(n.mem + (Math.random() - 0.5) * 0.02, 0.2, 1);
    n.cpuHist.push(n.cpu); n.cpuHist.shift();
    n.memHist.push(n.mem); n.memHist.shift();
    n.lastSeen = now;
  }

  // Occasionally an orchestrator asks for approval.
  if (ticks % 45 === 0 && state.approvals.filter((a) => a.status === 'pending').length < 6) {
    const s = state.sessions.find((x) => x.role === 'orchestrator' && x.state === 'running');
    if (s) requestApproval(s);
  }
}

function finish(s, now) {
  const acc = account(s.accountId);
  if (s.interactive) {
    s.state = 'awaiting_input';
    s.reports.push({ ts: now, kind: 'final', title: 'Turn complete', body: `Finished step ${s.total}/${s.total}. Waiting for your next instruction, or close the session.` });
    log(s, 'assistant', 'Done with this turn. Send an instruction to continue, or close the session.');
    activity('message', `"${s.title}" is waiting for you`, `#/sessions/${s.id}`);
    toast(`"${s.title}" is waiting for your reply`, 'message');
  } else {
    s.state = 'completed';
    s.endedAt = now;
    s.reports.push({ ts: now, kind: 'final', title: 'Completed', body: `All ${s.total} steps done on ${node(s.nodeId)?.name}${acc.mode === 'hub_api' ? ` · cost $${(s.costUsd ?? 0).toFixed(2)}` : ''}.` });
    log(s, 'system', 'Session completed');
    activity('check', `"${s.title}" completed on ${node(s.nodeId)?.name}`, `#/sessions/${s.id}`);
  }
}

export function exhaust(acc, w) {
  acc.status = 'exhausted';
  const affected = state.sessions.filter((s) => s.accountId === acc.id && ['running', 'assigned', 'resuming'].includes(s.state));
  for (const s of affected) {
    s.state = 'pausing';
    s.transitionAt = Date.now() + 1000;
    s.transitionTo = { state: 'paused', pauseReason: 'quota' };
    log(s, 'quota', `${acc.label} ${w.label} window at ${Math.round(w.util * 100)}% (status=rejected) · pausing at step boundary · auto-resume at reset · no account switching`);
  }
  activity('gauge', `${acc.label} ${w.label} window exhausted · ${affected.length} session(s) paused`, `#/accounts/${acc.id}`);
  toast(`${acc.label} quota exhausted · ${affected.length} paused`, 'gauge');
}

export function resetAccount(acc) {
  if (!accountAvailable(acc)) return;
  acc.status = 'available';
  let resumed = 0;
  for (const s of state.sessions.filter((x) => x.accountId === acc.id)) {
    if (s.state === 'paused' && s.pauseReason === 'quota' && s.desired === 'running' && node(s.nodeId)?.online) {
      s.state = 'resuming';
      s.pauseReason = null;
      s.transitionAt = Date.now() + 1200;
      s.transitionTo = { state: 'running' };
      log(s, 'system', `${acc.label} quota reset · resuming with --resume`);
      resumed++;
    }
    if (s.state === 'queued') {
      const n = state.nodes.find((x) => x.online && x.logins.some((l) => l.accountId === acc.id)) ?? state.nodes.find((x) => x.online);
      s.nodeId = n.id;
      s.state = 'assigned';
      s.transitionAt = Date.now() + 1500;
      s.transitionTo = { state: 'running' };
      log(s, 'system', `${acc.label} quota available · assigned to ${n.name}`);
      resumed++;
    }
  }
  activity('refresh', `${acc.label} quota reset · ${resumed} session(s) resumed`, `#/accounts/${acc.id}`);
  toast(`${acc.label} reset · ${resumed} resumed`, 'refresh');
}

const APPROVAL_POOL = [
  { kind: 'command', risk: 'medium', title: 'Run database migration on homelab NAS', detail: '$ ./migrate.sh --apply\n\nTouches: /volume1/data (4 tables)' },
  { kind: 'session_spawn', risk: 'low', title: 'Start "Dependency audit" on build-vm (API · est. $0.60)', detail: 'Haiku 5.5 · hub_api · budget after ≈ $14' },
  { kind: 'git_push', risk: 'medium', title: 'Force-push rebased branch feat/quota-ui', detail: '$ git push --force-with-lease origin feat/quota-ui' },
];
let poolPos = 0;

export function requestApproval(s) {
  const tpl = APPROVAL_POOL[poolPos++ % APPROVAL_POOL.length];
  state.approvals.unshift({ id: `ap-${Math.random().toString(36).slice(2, 7)}`, sessionId: s.id, ...tpl, requestedAt: Date.now(), requestedBy: s.title, status: 'pending' });
  log(s, 'approval', `Approval requested: ${tpl.title}`);
  activity('approvals', `${s.title} requested approval: ${tpl.title}`, '#/approvals');
  toast('New approval request', 'approvals');
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
