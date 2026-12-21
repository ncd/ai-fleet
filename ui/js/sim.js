// Client-side world simulator: makes the fleet feel live without a backend.
import { SCRIPTS } from './mock.js';
import { state, emit, log, activity, account, node, accountAvailable, toast, spawnChild, children, handoffTargets, handoffOrchestrator, HANDOFF_GRACE_MS } from './store.js';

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
    if (s.orch) { orchestrate(s, now); continue; }
    if (s.afterAnswer && s.afterAnswer.requestId === 'q-cleanup') {
      const picked = Object.values(s.afterAnswer.answers)[0] ?? '';
      s.afterAnswer = null;
      log(s, 'assistant', `Got it. Preparing to delete: ${picked}. This is destructive, so I'm asking for approval first.`);
      const cmds = { 'Caches': 'rm -rf ~/Library/Caches/*', 'Docker images': 'docker image prune -a --filter "until=720h"', 'Xcode DerivedData': 'rm -rf ~/Library/Developer/Xcode/DerivedData', 'iOS backups': 'rm -rf ~/Library/Application\\ Support/MobileSync/Backup/*' };
      const lines = picked.split(', ').map((p) => cmds[p]).filter(Boolean);
      state.approvals.unshift({ id: 'ap-cleanup', sessionId: s.id, kind: 'command', risk: 'high', type: 'permission',
        title: `Delete ${picked || 'selected items'} on macbook`, detail: lines.map((l) => `$ ${l}`).join('\n') + '\n\nNot reversible',
        requestedAt: now, requestedBy: s.title, status: 'pending' });
      s.state = 'awaiting_approval';
      log(s, 'approval', 'Approval requested (high risk): delete selected items · session stopped until you respond');
      activity('approvals', `${s.title} asks to delete files on macbook (high risk)`, '#/approvals');
      continue;
    }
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

  // Subagents and background commands inside running sessions (several agents per node).
  for (const s of state.sessions) {
    if (s.state !== 'running' || !s.subagents) continue;
    for (const sub of s.subagents) {
      if (sub.state !== 'running' || sub.endless) continue;
      sub.progress = Math.min(1, sub.progress + 0.03 + Math.random() * 0.05);
      if (Math.random() < 0.3) sub.activity = (SUB_ACTIVITY[sub.kind] ?? SUB_ACTIVITY.subagent)[Math.floor(Math.random() * 4)];
      if (sub.progress >= 1) {
        sub.state = 'completed';
        sub.endedAt = now;
        log(s, 'tool', `${sub.kind === 'background' ? 'Background command finished' : 'Subagent finished'}: ${sub.title}`);
      }
    }
    const live = s.subagents.filter((x) => x.state === 'running' && !x.endless).length;
    if (live < 2 && Math.random() < 0.03) {
      const pool = SUB_POOL[s.scriptKey] ?? SUB_POOL.generic;
      const [title, kind, activityText] = pool[Math.floor(Math.random() * pool.length)];
      s.subagents.push({ id: `sa-${Math.random().toString(36).slice(2, 7)}`, title, kind, state: 'running', startedAt: now, progress: 0.02, activity: activityText, model: kind === 'subagent' ? 'Haiku 5.5' : undefined });
      log(s, 'tool', kind === 'subagent' ? `Task(subagent) "${title}"` : `Bash (background) ${activityText}`);
    }
  }

  // Orchestrators checkpoint their plan/decisions to the Hub; if one becomes unreachable past the
  // grace period, the Hub hands it off — automatically only to the SAME account on another node.
  for (const s of state.sessions) {
    if (s.role !== 'orchestrator' || s.parentId || !s.orchestration || s.handedOffTo) continue;
    if (s.state === 'running' && ticks % 10 === 0) s.orchestration.checkpointAt = now;
    const n = node(s.nodeId);
    if ((s.state === 'disconnected' || (!n?.online && ['running', 'awaiting_answer', 'awaiting_approval'].includes(s.state))) && now - (n?.lastSeen ?? now) > HANDOFF_GRACE_MS) {
      if (s.orchestration.autoHandoff !== 'same-account') continue;
      const target = handoffTargets(s).find((t) => t.sameAccount);
      if (target) handoffOrchestrator(s.id, target, { auto: true });
      else if (!s.orchestration.handoffBlockedLogged) {
        s.orchestration.handoffBlockedLogged = true;
        log(s, 'system', `Auto-handoff not possible: no other online node is logged in to ${account(s.accountId).label}. Moving to another account needs your decision.`);
        activity('alert', `Orchestrator of "${s.title}" is down — hand off needs your decision`, `#/sessions/${s.id}`);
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

// Simulated orchestrator: plan → spawn children within limits → follow → report. In production this
// is the AI's own reasoning through the Hub MCP tools; the Hub only enforces the constraints.
const PLAN = [
  { title: 'Map the relevant code', model: 'Haiku 5.5', steps: 4, script: 'generic', why: 'read-only exploration, the cheapest model is enough' },
  { title: 'Implement the change', model: 'Sonnet 5.5', steps: 8, script: 'garden', why: 'focused code edits; good quality per quota' },
  { title: 'Run the test suite on Linux', model: 'Sonnet 5.5', steps: 6, script: 'tests', why: 'needs a clean Linux box', linux: true },
];

function orchestrate(s, now) {
  const o = s.orch;
  o.tick++;
  s.tokens.input += 600; s.tokens.output += 150; s.tokens.cacheRead += 5000;
  const acc = account(s.accountId);
  if (acc.mode === 'node_subscription') for (const w of acc.windows) w.util = Math.min(1.02, w.util + (w.key === 'five_hour' ? 0.0008 : 0.0002));
  if (o.phase === 'planning') {
    if (o.tick === 1) log(s, 'assistant', 'Reading the request and checking which nodes, accounts and quota I can use.');
    if (o.tick === 2) { log(s, 'tool', 'mcp__fleet-hub__fleet_nodes_list {}'); log(s, 'tool', 'mcp__fleet-hub__accounts_list {}'); }
    if (o.tick >= 3) {
      o.queue = PLAN.map((t) => ({ ...t }));
      s.total = o.queue.length + 2;
      s.step = 1;
      s.progress = 0.12;
      s.reports.push({ ts: now, kind: 'interim', title: 'Plan', body: o.queue.map((t, i) => `${i + 1}. ${t.title} — ${t.model} (${t.why})`).join('\n') + `\n\nAt most ${o.maxParallel} in parallel.` });
      log(s, 'progress', `Plan ready: ${o.queue.length} sub-tasks, max ${o.maxParallel} in parallel`);
      o.phase = 'running';
    }
    return;
  }
  if (o.phase === 'running') {
    const kids = children(s.id);
    const active = kids.filter((k) => !['completed', 'failed', 'cancelled', 'lost'].includes(k.state)).length;
    if (o.queue.length && active < o.maxParallel && !o.waitingApproval) {
      const task = o.queue.shift();
      if (task.linux) {
        const apiAllowed = o.allowed.includes('acc-api') && accountAvailable(account('acc-api'));
        if (!apiAllowed) {
          log(s, 'assistant', 'build-vm (Linux) only runs with the API key, which this task may not use — running tests on a subscription node instead.');
          spawnChild(s, { ...task, title: 'Run the test suite', why: 'tests; API key not allowed for this task' });
        } else if (o.askBeforeApi) {
          o.waitingApproval = true;
          const ap = { id: `ap-${Math.random().toString(36).slice(2, 7)}`, sessionId: s.id, kind: 'session_spawn', risk: 'low',
            title: `Start "${task.title}" on build-vm with the API key (est. $0.40)`,
            detail: `Orchestrator wants a clean Linux node.\n${task.model} · hub_api · build-vm\nBudget after ≈ $${(account('acc-api').spentUsd + 0.4).toFixed(2)} / $${account('acc-api').budgetUsd}`,
            requestedAt: now, requestedBy: s.title, status: 'pending', blocking: false, pendingTask: { ...task, forceApi: true } };
          state.approvals.unshift(ap);
          log(s, 'approval', `Asking you before using the API key: ${ap.title}`);
          activity('approvals', `${s.title} asks to use the API key`, '#/approvals');
          toast('Orchestrator asks before using the API key', 'approvals');
        } else spawnChild(s, { ...task, forceApi: true });
      } else spawnChild(s, task);
    } else if (o.tick % 4 === 0) {
      const script = SCRIPTS.orchestrate;
      const [kind, text] = script[s.scriptPos++ % script.length];
      log(s, kind, text);
    }
    if (o.waitingApproval && !state.approvals.some((a) => a.sessionId === s.id && a.status === 'pending')) o.waitingApproval = false;
    const done = kids.filter((k) => k.state === 'completed').length;
    const planned = done + active + o.queue.length + (o.waitingApproval ? 1 : 0);
    s.step = 1 + done;
    s.progress = Math.max(s.progress, 0.12 + 0.83 * (planned ? done / planned : 0));
    if (!o.queue.length && !o.waitingApproval && kids.length && active === 0) {
      o.phase = 'done';
      s.progress = 1;
      s.step = s.total;
      s.reports.push({ ts: now, kind: 'final', title: 'Summary', body: kids.map((k) => `**${k.title}** — ${k.state} on ${node(k.nodeId)?.name ?? '—'} (${k.model})`).join('\n') });
      finish(s, now);
    }
  }
}

function finish(s, now) {
  const acc = account(s.accountId);
  for (const sub of s.subagents ?? []) if (sub.state === 'running') { sub.state = sub.endless ? 'cancelled' : 'completed'; sub.endedAt = now; }
  if (s.interactive) {
    s.state = 'awaiting_input';
    if (!s.orch) s.reports.push({ ts: now, kind: 'final', title: 'Turn complete', body: `Finished step ${s.total}/${s.total}. Waiting for your next instruction, or close the session.` });
    log(s, 'assistant', 'Done with this turn. Send an instruction to continue, or close the session.');
    activity('message', `"${s.title}" is waiting for you`, `#/sessions/${s.id}`);
    toast(`"${s.title}" is waiting for your reply`, 'message');
  } else {
    s.state = 'completed';
    s.endedAt = now;
    if (!s.orch) s.reports.push({ ts: now, kind: 'final', title: 'Completed', body: `All ${s.total} steps done on ${node(s.nodeId)?.name}${acc.mode === 'hub_api' ? ` · cost $${(s.costUsd ?? 0).toFixed(2)}` : ''}.` });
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

const SUB_ACTIVITY = {
  subagent: ['Reading files', 'Grep across the repo', 'Summarizing findings', 'Checking edge cases'],
  background: ['still running…', 'compiling…', 'running tests…', 'watching files…'],
};
const SUB_POOL = {
  release: [['Explore: list breaking changes since v0.2', 'subagent', 'git log v0.2.0..HEAD'], ['Verify docs links', 'subagent', 'Reading docs/*.md']],
  tests: [['Re-run flaky scenario 3×', 'background', 'npm test -- --test-name-pattern=node_lost'], ['Explain a failing assertion', 'subagent', 'Reading test output']],
  garden: [['Check iOS permission flow', 'subagent', 'Reading expo-notifications docs'], ['Type check', 'background', 'npx tsc --noEmit']],
  generic: [['Explore related code', 'subagent', 'Grep "export" src/'], ['Run tests', 'background', 'npm test']],
};

const APPROVAL_POOL = [
  { type: 'question', kind: 'question', risk: 'low', title: 'Release details', questions: [
    { header: 'Version', question: 'Which version should this release be?', multiSelect: false, options: [
      { label: '0.3.0 (minor)', description: 'new UI prototype and execution modes' }, { label: '0.2.1 (patch)', description: 'fixes only' }] },
    { header: 'Changelog', question: 'What should the changelog include?', multiSelect: true, options: [
      { label: 'User-facing changes' }, { label: 'Internal refactors' }, { label: 'Docs' }] }] },
  { kind: 'command', risk: 'medium', title: 'Run database migration on homelab NAS', detail: '$ ./migrate.sh --apply\n\nTouches: /volume1/data (4 tables)' },
  { kind: 'session_spawn', risk: 'low', title: 'Start "Dependency audit" on build-vm (API · est. $0.60)', detail: 'Haiku 5.5 · hub_api · budget after ≈ $14' },
  { kind: 'git_push', risk: 'medium', title: 'Force-push rebased branch feat/quota-ui', detail: '$ git push --force-with-lease origin feat/quota-ui' },
];
let poolPos = 0;

export function requestApproval(s) {
  const tpl = APPROVAL_POOL[poolPos++ % APPROVAL_POOL.length];
  state.approvals.unshift({ id: `ap-${Math.random().toString(36).slice(2, 7)}`, sessionId: s.id, ...tpl, requestedAt: Date.now(), requestedBy: s.title, status: 'pending' });
  log(s, 'approval', `${tpl.type === 'question' ? 'Question for you' : 'Approval requested'}: ${tpl.title} · session stopped until you respond`);
  if (s.state === 'running') s.state = tpl.type === 'question' ? 'awaiting_answer' : 'awaiting_approval';
  activity('approvals', `${s.title} requested approval: ${tpl.title}`, '#/approvals');
  toast('New approval request', 'approvals');
}

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
