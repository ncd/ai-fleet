// Mock world for the clickable prototype. Vocabulary mirrors src/shared/types.ts.
// Deterministic (seeded) so screenshots and demos are reproducible.

export function rng(seed = 7) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const M = 60_000;
const H = 60 * M;
const D = 24 * H;

/** Per-session scripts the simulator keeps "typing" while a session runs. */
export const SCRIPTS = {
  release: [
    ['tool', 'Read docs/backlog.md'],
    ['assistant', 'Milestone M4 items are done except the approval inbox polish. Checking open sessions…'],
    ['tool', 'mcp__fleet-hub__session_list {"state":"running"}'],
    ['assistant', 'Test suite on build-vm is at 72%. Waiting for it before tagging.'],
    ['tool', 'mcp__fleet-hub__session_events {"sessionId":"s-tests","waitMs":20000}'],
    ['progress', 'Checklist: 7/13 items done (tests running, changelog awaiting push approval)'],
    ['tool', 'Grep "TODO(v0.3)" src/'],
    ['assistant', 'Found 2 TODOs tagged for v0.3; both are doc-only. Adding them to the changelog task.'],
  ],
  tests: [
    ['tool', 'Bash npm ci'],
    ['system', 'added 4 packages in 3s'],
    ['tool', 'Bash npm run typecheck'],
    ['tool', 'Bash npm test -- --test-reporter=dot'],
    ['assistant', 'Security suite passed (20/20). Scenario suite running: node_disconnect, node_lost, hub_restart…'],
    ['progress', 'Tests: 31/40 passed so far, 0 failed'],
    ['tool', 'Bash npm run ab-eval -- 1'],
    ['assistant', 'A/B eval: both modes pass all scenarios on Linux.'],
  ],
  garden: [
    ['tool', 'Read app/notifications/schedule.ts'],
    ['assistant', 'Reminders need a per-plant schedule. Adding a `nextWateringAt` field and a background task.'],
    ['tool', 'Edit app/models/plant.ts (+12 −2)'],
    ['tool', 'Bash npx expo-doctor'],
    ['progress', 'Schedule model done; wiring local notifications next'],
    ['tool', 'Edit app/notifications/schedule.ts (+48 −0)'],
    ['assistant', 'Local notifications scheduled. Writing tests for DST edge cases.'],
    ['tool', 'Edit app/notifications/schedule.test.ts (+61 −0)'],
  ],
  disk: [
    ['tool', 'Bash Get-PSDrive -PSProvider FileSystem'],
    ['assistant', 'D: is 93% full (1.86 TB of 2 TB). Scanning the largest folders first.'],
    ['tool', 'mcp__fleet-hub__session_create "Mac storage scan" → macbook'],
    ['tool', 'Bash du -sh D:\\src\\*\\node_modules | sort -h | tail'],
    ['progress', 'main scanned: node_modules 41 GB, WSL disk 38 GB, Downloads 22 GB'],
    ['tool', 'mcp__fleet-hub__session_events {"sessionId":"s-macscan"}'],
    ['assistant', 'macbook scan finished: caches 21.4 GB, Docker images 16.8 GB, DerivedData 9.1 GB.'],
    ['progress', 'Report ready — waiting for your decision on what to delete'],
  ],
  orchestrate: [
    ['tool', 'mcp__fleet-hub__fleet_nodes_list {}'],
    ['tool', 'mcp__fleet-hub__accounts_list {}'],
    ['tool', 'mcp__fleet-hub__session_events {"waitMs":20000}'],
    ['assistant', 'Children are progressing; checking interim reports before the next step.'],
  ],
  generic: [
    ['tool', 'Read README.md'],
    ['assistant', 'Reviewing the current structure before making changes.'],
    ['tool', 'Grep "export function" src/'],
    ['progress', 'Analysis complete, starting implementation'],
    ['tool', 'Edit src/index.ts (+8 −3)'],
    ['tool', 'Bash npm test'],
    ['assistant', 'Tests pass. Moving to the next item.'],
  ],
};

export function seed(now = Date.now()) {
  const r = rng(11);
  const hist = (base, spread, n = 40) => Array.from({ length: n }, () => Math.max(0.02, Math.min(0.99, base + (r() - 0.5) * spread)));

  const nodes = [
    {
      id: 'n-macbook', name: 'macbook', kind: 'laptop', os: 'macOS 27.2.1', arch: 'arm64', ip: '100.88.12.7', online: true,
      lastSeen: now, agentVersion: '0.2.0', uptime: 6 * D + 4 * H, cpu: 0.22, mem: 0.78, disk: 0.89,
      cpuHist: hist(0.25, 0.25), memHist: hist(0.76, 0.08),
      agents: [{ id: 'claude-code', version: '2.1.353' }, { id: 'codex', version: '0.98.0' }],
      logins: [{ localRef: 'claude-personal', accountId: 'acc-claude-personal' }, { localRef: 'codex-personal', accountId: 'acc-codex' }],
      policy: { allowedModes: ['node_subscription'], agents: ['claude-code', 'codex'], workspaceRoots: ['~/Workspace'], maxConcurrency: 3, paused: false },
      draining: false,
    },
    {
      id: 'n-main', name: 'main', kind: 'desktop', os: 'Windows 11 Pro', arch: 'x64', ip: '100.88.12.4', online: true, hostsHub: true,
      lastSeen: now, agentVersion: '0.2.0', uptime: 18 * D, cpu: 0.09, mem: 0.43, disk: 0.93,
      cpuHist: hist(0.12, 0.12), memHist: hist(0.42, 0.06),
      agents: [{ id: 'claude-code', version: '2.1.353' }, { id: 'codex', version: '0.98.0' }],
      logins: [{ localRef: 'claude-personal', accountId: 'acc-claude-personal' }, { localRef: 'claude-work', accountId: 'acc-claude-work' }],
      policy: { allowedModes: ['node_subscription'], agents: ['claude-code', 'codex'], workspaceRoots: ['D:\\src'], maxConcurrency: 4, paused: false },
      draining: false,
    },
    {
      id: 'n-build', name: 'build-vm', kind: 'vm', os: 'Ubuntu 24.04 LTS', arch: 'x64', ip: '100.88.12.21', online: true,
      lastSeen: now, agentVersion: '0.2.0', uptime: 41 * D, cpu: 0.54, mem: 0.61, disk: 0.37,
      cpuHist: hist(0.5, 0.35), memHist: hist(0.6, 0.1),
      agents: [{ id: 'claude-code', version: '2.1.353' }],
      logins: [],
      policy: { allowedModes: ['hub_api', 'node_subscription'], agents: ['claude-code'], workspaceRoots: ['/srv/work'], maxConcurrency: 6, paused: false },
      draining: false,
    },
    {
      id: 'n-studio', name: 'studio', kind: 'desktop', os: 'macOS 27.1', arch: 'arm64', ip: '100.88.12.9', online: false,
      lastSeen: now - 14 * M, agentVersion: '0.1.9', uptime: 0, cpu: 0, mem: 0, disk: 0.66,
      cpuHist: hist(0.3, 0.2), memHist: hist(0.55, 0.1),
      agents: [{ id: 'claude-code', version: '2.1.340' }],
      logins: [{ localRef: 'claude-personal', accountId: 'acc-claude-personal' }],
      policy: { allowedModes: ['node_subscription'], agents: ['claude-code'], workspaceRoots: ['~/Projects'], maxConcurrency: 2, paused: false },
      draining: false,
    },
  ];

  const accounts = [
    {
      id: 'acc-claude-personal', provider: 'anthropic', label: 'Claude Max', plan: 'Max · personal', mode: 'node_subscription', scope: 'personal',
      owner: 'you', signal: 'CLI rate_limit_event', status: 'available',
      windows: [
        { key: 'five_hour', label: '5-hour', util: 0.58, resetsAt: now + 2 * H + 14 * M, status: 'allowed' },
        { key: 'seven_day', label: '7-day', util: 0.42, resetsAt: now + 3 * D + 4 * H, status: 'allowed' },
      ],
      policy: { pauseAtUtilization: 0.95, maxConcurrentSessions: 3, fallbackCooldownMin: 30, windows: [{ name: 'five_hour', hours: 5 }, { name: 'seven_day', hours: 168 }] },
    },
    {
      id: 'acc-claude-work', provider: 'anthropic', label: 'Claude Team', plan: 'Team · work', mode: 'node_subscription', scope: 'personal',
      owner: 'you', signal: 'CLI rate_limit_event', status: 'exhausted',
      windows: [
        { key: 'five_hour', label: '5-hour', util: 1, resetsAt: now + 38 * M, status: 'rejected' },
        { key: 'seven_day', label: '7-day', util: 0.71, resetsAt: now + 5 * D + 2 * H, status: 'allowed' },
      ],
      policy: { pauseAtUtilization: 0.95, maxConcurrentSessions: 2, fallbackCooldownMin: 30, windows: [{ name: 'five_hour', hours: 5 }, { name: 'seven_day', hours: 168 }] },
    },
    {
      id: 'acc-codex', provider: 'openai', label: 'ChatGPT Pro', plan: 'Pro · personal (Codex)', mode: 'node_subscription', scope: 'personal',
      owner: 'you', signal: 'CLI usage notice', status: 'available',
      windows: [
        { key: 'five_hour', label: '5-hour', util: 0.18, resetsAt: now + 3 * H + 40 * M, status: 'allowed' },
        { key: 'weekly', label: 'Weekly', util: 0.27, resetsAt: now + 4 * D, status: 'allowed' },
      ],
      policy: { pauseAtUtilization: 0.95, maxConcurrentSessions: 2, fallbackCooldownMin: 30, windows: [{ name: 'five_hour', hours: 5 }, { name: 'weekly', hours: 168 }] },
    },
    {
      id: 'acc-api', provider: 'anthropic', label: 'Anthropic API', plan: 'Automation key · shared', mode: 'hub_api', scope: 'tenant',
      owner: 'tenant', signal: 'Gateway headers + hub windows', status: 'available', spentUsd: 12.4, budgetUsd: 50,
      windows: [
        { key: 'rpm', label: 'Requests/min', util: 0.22, resetsAt: now + 41_000, status: 'allowed', detail: '11 / 50' },
        { key: 'budget', label: 'Budget', util: 0.248, resetsAt: now + 10 * D, status: 'allowed', detail: '$12.40 / $50' },
      ],
      policy: { pauseAtUtilization: 0.95, maxConcurrentSessions: 8, fallbackCooldownMin: 5, budgetUsd: 50, windows: [{ name: 'rpm', hours: 1 / 60, maxRequests: 50 }] },
      keyHint: 'sk-ant-…4f2a',
    },
  ];

  const projects = [
    { id: 'p-fleet', name: 'ai-fleet', repo: 'github.com/you/ai-fleet', description: 'This project: Hub, agents, PWA.' },
    { id: 'p-garden', name: 'garden-planner', repo: 'github.com/you/garden-planner', description: 'Watering reminders app (Expo).' },
    { id: 'p-homelab', name: 'homelab', repo: 'local: D:\\src\\homelab', description: 'Machines, storage, Tailscale.' },
    { id: 'p-blog', name: 'blog', repo: 'github.com/you/blog', description: 'Personal blog posts.' },
  ];

  const S = (o) => ({
    interactive: false, parentId: null, role: 'standalone', pauseReason: null, desired: 'running',
    progress: 0, step: 0, total: 10, tokens: { input: 0, output: 0, cacheRead: 0 }, costUsd: null,
    logs: [], reports: [], queuedInstructions: [], scriptKey: 'generic', scriptPos: 0, events: 0, subagents: [], ...o,
  });
  const sub = (id, title, kind, startAgo, progress, activity, extra = {}) => ({ id, title, kind, startedAt: now - startAgo, progress, activity,
    state: progress >= 1 ? 'completed' : 'running', endedAt: progress >= 1 ? now - Math.round(startAgo / 3) : undefined, model: kind === 'subagent' ? 'Haiku 5.5' : undefined, ...extra });

  const sessions = [
    S({ id: 's-release', title: 'Release prep: v0.3 checklist', projectId: 'p-fleet', nodeId: 'n-macbook', accountId: 'acc-claude-personal', mode: 'node_subscription',
      agent: 'claude-code', model: 'Opus 5.5', state: 'running', role: 'orchestrator', interactive: true, progress: 0.46, step: 6, total: 13,
      startedAt: now - 52 * M, scriptKey: 'release', tokens: { input: 412_000, output: 61_300, cacheRead: 9_800_000 },
      orchestration: { orphanPolicy: 'continue', autoHandoff: 'same-account', checkpointAt: now - 3 * M },
      subagents: [
        sub('sa-todo', 'Explore: find TODO(v0.3) markers', 'subagent', 6 * M, 0.62, 'Grep "TODO(v0.3)" src/ docs/'),
        sub('sa-review', 'Review changelog draft for accuracy', 'subagent', 14 * M, 1, 'Reviewed 54 lines; 2 fixes suggested'),
        sub('bg-build', 'Build watcher', 'background', 30 * M, 0.5, 'npm run build -- --watch', { endless: true }),
      ] }),
    S({ id: 's-tests', title: 'Run full test suite on Linux', projectId: 'p-fleet', nodeId: 'n-build', accountId: 'acc-api', mode: 'hub_api',
      agent: 'claude-code', model: 'Sonnet 5.5', state: 'running', role: 'worker', parentId: 's-release', progress: 0.72, step: 29, total: 40,
      startedAt: now - 18 * M, scriptKey: 'tests', costUsd: 0.84, tokens: { input: 96_000, output: 12_800, cacheRead: 1_400_000 },
      subagents: [
        sub('bg-tests', 'Test suite', 'background', 9 * M, 0.72, 'npm test -- --test-concurrency=4'),
        sub('sa-logs', 'Analyze slow scenario logs', 'subagent', 4 * M, 0.35, 'Reading node_lost timings'),
      ] }),
    S({ id: 's-changelog', title: 'Update CHANGELOG and docs', projectId: 'p-fleet', nodeId: 'n-main', accountId: 'acc-claude-personal', mode: 'node_subscription',
      agent: 'claude-code', model: 'Haiku 5.5', state: 'awaiting_approval', role: 'worker', parentId: 's-release', progress: 0.9, step: 9, total: 10,
      startedAt: now - 21 * M, tokens: { input: 38_000, output: 9_100, cacheRead: 410_000 } }),
    S({ id: 's-winbuild', title: 'Windows build smoke test', projectId: 'p-fleet', nodeId: 'n-main', accountId: 'acc-claude-work', mode: 'node_subscription',
      agent: 'claude-code', model: 'Sonnet 5.5', state: 'paused', pauseReason: 'quota', role: 'worker', parentId: 's-release', progress: 0.3, step: 3, total: 10,
      startedAt: now - 33 * M, tokens: { input: 51_000, output: 7_400, cacheRead: 690_000 } }),
    S({ id: 's-garden', title: 'Add watering reminders (local notifications)', projectId: 'p-garden', nodeId: 'n-macbook', accountId: 'acc-codex', mode: 'node_subscription',
      agent: 'codex', model: 'GPT-5.5 Codex', state: 'running', interactive: true, progress: 0.33, step: 4, total: 12,
      startedAt: now - 27 * M, scriptKey: 'garden', tokens: { input: 120_000, output: 22_000, cacheRead: 0 },
      subagents: [sub('sa-dst', 'Write DST edge-case tests', 'subagent', 7 * M, 0.4, 'Edit schedule.test.ts', { model: 'GPT-5.5 Codex mini' })] }),
    S({ id: 's-disk', title: 'Investigate disk usage on main and macbook', projectId: 'p-homelab', nodeId: 'n-main', accountId: 'acc-claude-personal', mode: 'node_subscription',
      agent: 'claude-code', model: 'Opus 5.5', state: 'awaiting_answer', role: 'orchestrator', interactive: true, progress: 0.8, step: 4, total: 5,
      startedAt: now - 44 * M, scriptKey: 'disk', orchestration: { orphanPolicy: 'continue', autoHandoff: 'same-account', checkpointAt: now - 6 * M }, tokens: { input: 201_000, output: 18_400, cacheRead: 3_100_000 } }),
    S({ id: 's-macscan', title: 'Mac storage scan', projectId: 'p-homelab', nodeId: 'n-macbook', accountId: 'acc-claude-personal', mode: 'node_subscription',
      agent: 'claude-code', model: 'Haiku 5.5', state: 'completed', role: 'worker', parentId: 's-disk', progress: 1, step: 4, total: 4,
      startedAt: now - 40 * M, endedAt: now - 31 * M, tokens: { input: 22_000, output: 3_900, cacheRead: 180_000 } }),
    S({ id: 's-blogpost', title: 'Draft post: running agents across machines', projectId: 'p-blog', nodeId: 'n-studio', accountId: 'acc-claude-personal', mode: 'node_subscription',
      agent: 'claude-code', model: 'Opus 5.5', state: 'disconnected', progress: 0.4, step: 4, total: 10, interactive: true,
      startedAt: now - 70 * M, tokens: { input: 88_000, output: 14_000, cacheRead: 900_000 } }),
    S({ id: 's-flaky', title: 'Fix flaky node_disconnect test', projectId: 'p-fleet', nodeId: 'n-build', accountId: 'acc-api', mode: 'hub_api',
      agent: 'claude-code', model: 'Sonnet 5.5', state: 'completed', progress: 1, step: 8, total: 8, costUsd: 1.92,
      startedAt: now - 5 * H, endedAt: now - 4 * H - 20 * M, tokens: { input: 310_000, output: 28_000, cacheRead: 2_200_000 } }),
    S({ id: 's-quotaparser', title: 'Refactor quota signal parser', projectId: 'p-fleet', nodeId: null, accountId: 'acc-claude-work', mode: 'node_subscription',
      agent: 'claude-code', model: 'Opus 5.5', state: 'queued', progress: 0, step: 0, total: 10, startedAt: now - 9 * M }),
    S({ id: 's-sqlite', title: 'Migrate plant DB to SQLite', projectId: 'p-garden', nodeId: 'n-macbook', accountId: 'acc-claude-personal', mode: 'node_subscription',
      agent: 'claude-code', model: 'Sonnet 5.5', state: 'paused', pauseReason: 'user', progress: 0.55, step: 6, total: 11,
      startedAt: now - 3 * H, tokens: { input: 140_000, output: 21_000, cacheRead: 1_700_000 } }),
    S({ id: 's-gwreview', title: 'Security review of hub_api gateway', projectId: 'p-fleet', nodeId: 'n-build', accountId: 'acc-api', mode: 'hub_api',
      agent: 'claude-code', model: 'Opus 5.5', state: 'failed', progress: 0.6, step: 6, total: 10, costUsd: 2.31,
      error: 'Agent stopped: permission denied for Bash(curl) — network egress not allowed by node policy',
      startedAt: now - 7 * H, endedAt: now - 6 * H - 30 * M, tokens: { input: 280_000, output: 31_000, cacheRead: 1_900_000 } }),
    S({ id: 's-proofread', title: 'Proofread drafts folder', projectId: 'p-blog', nodeId: 'n-macbook', accountId: 'acc-claude-personal', mode: 'node_subscription',
      agent: 'claude-code', model: 'Haiku 5.5', state: 'cancelled', progress: 0.2, step: 1, total: 5,
      startedAt: now - 26 * H, endedAt: now - 26 * H + 6 * M, tokens: { input: 9_000, output: 1_200, cacheRead: 40_000 } }),
    S({ id: 's-tskeys', title: 'Rotate Tailscale auth keys', projectId: 'p-homelab', nodeId: 'n-main', accountId: 'acc-claude-personal', mode: 'node_subscription',
      agent: 'claude-code', model: 'Sonnet 5.5', state: 'completed', progress: 1, step: 6, total: 6,
      startedAt: now - 28 * H, endedAt: now - 27 * H, tokens: { input: 64_000, output: 8_800, cacheRead: 600_000 } }),
  ];

  // Seed logs + reports.
  for (const s of sessions) {
    const t0 = s.startedAt;
    const node = nodes.find((n) => n.id === s.nodeId);
    const acc = accounts.find((a) => a.id === s.accountId);
    s.logs.push({ ts: t0, kind: 'system', text: s.nodeId ? `assigned to ${node?.name} · ${acc?.label} (${s.mode === 'hub_api' ? 'B · hub gateway token' : 'A · local login'})` : `queued · waiting for ${acc?.label} quota` });
    if (s.nodeId) {
      s.logs.push({ ts: t0 + 2000, kind: 'system', text: `${s.agent} started in ${node?.policy.workspaceRoots[0]}${s.agent === 'claude-code' ? ' · apiKeySource=none' : ''}` });
      const script = SCRIPTS[s.scriptKey] ?? SCRIPTS.generic;
      const n = Math.min(script.length, Math.max(3, Math.round(s.progress * 14)));
      for (let i = 0; i < n; i++) {
        const [kind, text] = script[i % script.length];
        s.logs.push({ ts: t0 + 4000 + i * ((Math.min(now, s.endedAt ?? now) - t0 - 6000) / n), kind, text });
      }
      s.scriptPos = n;
    }
    s.events = s.logs.length + 3;
  }
  const add = (id, ...entries) => sessions.find((s) => s.id === id).logs.push(...entries);
  add('s-changelog', { ts: now - 2 * M, kind: 'approval', text: 'Approval requested: git push origin release/v0.3 (waiting)' });
  add('s-disk', { ts: now - 6 * M, kind: 'approval', text: 'AskUserQuestion deferred (2 questions) · session stopped until you answer · resumes with --resume' });
  add('s-winbuild', { ts: now - 6 * M, kind: 'quota', text: 'Claude Team 5-hour window exhausted (rate_limit_event status=rejected) · paused at step boundary · resumes at reset' });
  add('s-blogpost', { ts: now - 14 * M, kind: 'error', text: 'node studio stopped responding · session marked disconnected (lost after 10 min grace is disabled for interactive sessions)' });
  add('s-sqlite', { ts: now - 2 * H, kind: 'user', text: 'Paused by you' });

  const rep = (id, ...r) => sessions.find((s) => s.id === id).reports.push(...r);
  rep('s-release',
    { ts: now - 40 * M, kind: 'interim', title: 'Plan', body: 'Split into 3 workers: Linux test suite (build-vm, API), changelog + docs (main), Windows smoke test (main, work account).' },
    { ts: now - 12 * M, kind: 'interim', title: 'Checklist 6/13', body: 'Tests 72% green so far. Changelog drafted, waiting for push approval. Windows smoke test paused: work account quota exhausted, resumes at reset (no account switching).' });
  rep('s-disk',
    { ts: now - 31 * M, kind: 'interim', title: 'macbook scanned', body: 'macbook: 89% used. Largest: ~/Library/Caches 21.4 GB, Docker images 16.8 GB, Xcode DerivedData 9.1 GB.' },
    { ts: now - 9 * M, kind: 'final', title: 'Storage report', body: 'Both machines are about 85–93% full on their main disks.\n\n**main (Windows)** — 93% used: `D:\\src\\*/node_modules` 41 GB, WSL ext4.vhdx 38 GB, Downloads 22 GB.\n**macbook** — 89% used: caches 21.4 GB, Docker images 16.8 GB, DerivedData 9.1 GB.\n\nSafe to reclaim ≈ 70 GB without touching projects. Reply with which items to delete; destructive steps will ask for approval.' });
  rep('s-flaky', { ts: now - 4 * H - 20 * M, kind: 'final', title: 'Flaky test fixed', body: 'Root cause: the test created the session before the Hub noticed the node going offline. Added an explicit wait on node state. 5/5 full runs green.' });
  rep('s-macscan', { ts: now - 31 * M, kind: 'final', title: 'Mac storage scan', body: '**Storage** 89% used of 1 TB. Caches 21.4 GB · Docker 16.8 GB · DerivedData 9.1 GB · iOS backups 7.7 GB.' });
  rep('s-tskeys', { ts: now - 27 * H, kind: 'final', title: 'Keys rotated', body: 'Rotated 4 auth keys, updated ACL tags (tag:hub, tag:node). Old keys expire in 24h.' });
  rep('s-garden', { ts: now - 8 * M, kind: 'interim', title: 'Schedule model', body: 'Added `nextWateringAt` per plant and a background scheduler. Next: notification permissions + tests.' });
  rep('s-sqlite', { ts: now - 2 * H - 5 * M, kind: 'interim', title: 'Schema drafted', body: 'plants, waterings, reminders tables. Migration script written, not yet run.' });

  const approvals = [
    { id: 'ap-push', sessionId: 's-changelog', kind: 'git_push', risk: 'medium', title: 'Push branch release/v0.3 to origin',
      detail: '$ git push origin release/v0.3\n\n 3 commits · 4 files changed, 86 insertions(+), 12 deletions(-)\n CHANGELOG.md | 54 ++++++++\n docs/README.md | 18 ++--',
      requestedAt: now - 2 * M, requestedBy: 'Update CHANGELOG and docs', status: 'pending' },
    { id: 'q-cleanup', type: 'question', sessionId: 's-disk', kind: 'question', risk: 'low', title: 'What should I clean up?',
      requestedAt: now - 6 * M, requestedBy: 'Investigate disk usage (orchestrator)', status: 'pending',
      questions: [
        { header: 'macbook', question: 'Which items should I delete on macbook?', multiSelect: true, options: [
          { label: 'Caches', description: '~/Library/Caches · 21.4 GB · rebuilt automatically' },
          { label: 'Docker images', description: 'unused for 30+ days · 16.8 GB' },
          { label: 'Xcode DerivedData', description: '9.1 GB · rebuilt on next build' },
          { label: 'iOS backups', description: '7.7 GB · not recoverable' } ] },
        { header: 'main', question: 'Remove node_modules in inactive projects on main (41 GB)?', multiSelect: false, options: [
          { label: 'Yes, untouched 30+ days', description: 'reinstall with npm ci when needed' },
          { label: 'No', description: 'leave main as it is' } ] },
      ] },
    { id: 'ap-spawn', sessionId: 's-release', kind: 'session_spawn', risk: 'low', blocking: false, title: 'Start 2 child sessions on build-vm (API key · est. $1.40)',
      detail: 'Orchestrator wants to start:\n 1. "Lint + format check" — Sonnet 5.5, hub_api\n 2. "Bundle size report" — Haiku 5.5, hub_api\n\nBudget after: ~$13.80 / $50',
      requestedAt: now - 1 * M, requestedBy: 'Release prep (orchestrator)', status: 'pending' },
    { id: 'ap-dep', sessionId: 's-garden', kind: 'command', risk: 'low', title: 'Install dependency expo-notifications',
      detail: '$ npx expo install expo-notifications\n\nNetwork access to registry.npmjs.org',
      requestedAt: now - 4 * M, requestedBy: 'Add watering reminders', status: 'pending' },
    { id: 'ap-h1', sessionId: 's-flaky', kind: 'git_push', risk: 'medium', title: 'Push fix/flaky-disconnect-test', requestedAt: now - 4 * H - 25 * M, requestedBy: 'Fix flaky test', status: 'approved', decidedAt: now - 4 * H - 22 * M, comment: '' , detail: '' },
    { id: 'ap-h2', sessionId: 's-gwreview', kind: 'network', risk: 'high', title: 'Allow outbound curl to api.anthropic.com from build-vm', requestedAt: now - 6 * H - 35 * M, requestedBy: 'Security review', status: 'denied', decidedAt: now - 6 * H - 31 * M, comment: 'Use the gateway; no direct egress.', detail: '' },
    { id: 'ap-h3', sessionId: 's-tskeys', kind: 'command', risk: 'high', title: 'Revoke 4 Tailscale auth keys', requestedAt: now - 27 * H - 20 * M, requestedBy: 'Rotate keys', status: 'approved', decidedAt: now - 27 * H - 18 * M, comment: 'ok', detail: '' },
  ];

  // Stats: last 30 days of busy hours per subscription + weekday×hour heatmap + model share.
  const days = [];
  for (let i = 29; i >= 0; i--) {
    const d = new Date(now - i * D);
    const ramp = i > 16 ? 0.15 : 1; // usage picked up ~2 weeks ago
    const weekend = d.getDay() === 0 || d.getDay() === 6 ? 1.4 : 1;
    days.push({
      label: d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }),
      short: d.toLocaleDateString([], { day: 'numeric', month: 'short' }),
      values: {
        personal: +(r() * 22 * ramp * weekend).toFixed(1),
        work: +(r() < 0.6 ? r() * 9 * ramp : 0).toFixed(1),
        api: +(r() * 4 * ramp).toFixed(1),
      },
    });
  }
  const heat = Array.from({ length: 7 }, (_, d) =>
    Array.from({ length: 24 }, (_, h) => {
      const evening = h >= 19 || h <= 2 ? 1.6 : 1;
      const work = h >= 9 && h <= 17 && d < 5 ? 1.3 : 1;
      const night = h >= 3 && h <= 7 ? 0.35 : 1;
      return Math.round(r() * 55 * evening * work * night + (d === 4 || d === 6 ? 25 : 0));
    }));

  const activity = [
    { ts: now - 1 * M, icon: 'approvals', text: 'Release prep requested approval to start 2 sessions on build-vm', href: '#/approvals' },
    { ts: now - 2 * M, icon: 'approvals', text: 'Update CHANGELOG requested approval: git push', href: '#/approvals' },
    { ts: now - 6 * M, icon: 'gauge', text: 'Claude Team 5-hour window exhausted · 1 session paused, 1 queued', href: '#/accounts/acc-claude-work' },
    { ts: now - 6 * M, icon: 'message', text: 'Investigate disk usage asked you 2 questions', href: '#/approvals' },
    { ts: now - 14 * M, icon: 'wifiOff', text: 'studio went offline · 1 session disconnected', href: '#/nodes/n-studio' },
    { ts: now - 18 * M, icon: 'branch', text: 'Release prep started "Run full test suite on Linux" on build-vm', href: '#/sessions/s-tests' },
    { ts: now - 31 * M, icon: 'check', text: 'Mac storage scan completed on macbook', href: '#/sessions/s-macscan' },
  ];

  return {
    hub: { version: '0.2.0', build: 'a942fc8', startedAt: now - 3 * H - 12 * M, host: 'main', online: true },
    nodes, accounts, projects, sessions, approvals, activity,
    stats: {
      days, heat,
      models: [
        { label: 'Opus 5.5', value: 11_972_100_000, color: '--s1' },
        { label: 'Sonnet 5.5', value: 2_196_000_000, color: '--s2' },
        { label: 'Haiku 5.5', value: 813_200_000, color: '--s3' },
        { label: 'Other', value: 140_000_000, color: '--text-3' },
      ],
      efficiency: { added: 258_000, removed: 413_000, commits: 1319, files: 2680, rework: 0.04, feedback: 0.04, linesPerMsg: 156 },
    },
    ui: { theme: localStorage.getItem('fleet-theme') ?? 'system', simRunning: true, speed: 1, demoOpen: true },
    toasts: [],
  };
}
