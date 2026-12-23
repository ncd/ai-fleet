# Development plan — AI Fleet (roadmap to a complete product)

Status: **living document**, updated after every task. Last update: 2026-12-23.
Detailed tasks: [implement-backlog.md](implement-backlog.md) · decisions and owner gates: [decision-log.md](decision-log.md).
This plan does not repeat finished designs. It points to them: [proposal-orchestrator.md](proposal-orchestrator.md) (O0–O7, G1), [plan-o8-git-workspaces.md](plan-o8-git-workspaces.md) (O8, D1–D25), [plan-o8a.md](plan-o8a.md) (O8a as built), [plan-o9-stats.md](plan-o9-stats.md) (O9 proposal), [sprint-mvp-validation.md](sprint-mvp-validation.md) (V0–V6, R1–R6).
The original M0–M8 backlog in [backlog.md](backlog.md) is **superseded** as a plan. Its product goals are kept, but the architecture changed (Hub on SQLite + HTTP long-poll, Native Agent, Fleet MCP, an AI CLI as orchestrator).

## 0. Current strategy (2026-12-23): Dogfood MVP first

Owner direction: put AI Fleet to use early so that Fleet develops Fleet. Work in vertical slices toward a usable end-to-end flow; small tasks (one agent run each); risk-based verification (targeted tests per change, full suite at the end of a slice, independent review only for security or lifecycle changes); no separate design/test/review documents for simple tasks; no owner wait on reversible low-risk technical choices. Out of scope now: marketplace, billing, multi-tenant, Codex, O9, P4.

**Dogfood MVP** = the owner starts a job from the PWA on `ncd/ai-fleet`; the orchestrator (Claude Code) splits it; nodes run Claude Code in worktrees, commit and publish `fleet/*` branches through D23 permits; the owner follows live, sees diff/CI, retries, pauses, resumes or cancels, and merges in GitHub.

Already usable (fake GitHub / G1 real run): Orchestrate from the PWA, task split and node placement, Claude Code driver, live events, Git state with diff/CI links, pause/resume/cancel, job cancel, task retry and cancel (DF-1), publish with permits, doctor/backup/service units.

Real blockers are owner gates only (step-by-step guide given to the owner on 2026-12-23): (1) `ncd/ai-fleet` on GitHub (push `main`, visibility, a `main` ruleset, App installed read-only); (2) DG-G2 fine-grained PAT for that repo only; (3) DG-B2 `fleet-ai` user, or an explicit owner waiver for the dogfood node; (4) DG-AI standing quota for dogfood runs.

Owner steps in order: [dogfood-checklist.md](dogfood-checklist.md).

| # | Task | Gate | State |
|---|---|---|---|
| DF-0 | Close O8C-4 residuals R1, R6 | — | **Done** (`3deba41`, `2849f81`) |
| DF-1 | PWA Retry/Cancel per task | — | **Done** |
| DF-2 | `dogfood:check` preflight (Hub, node policy, repo, integration) on the fake GitHub | — | READY |
| DF-3 | One-page dogfood gate checklist (replaces a full plan-g2) | — | READY |
| DF-4 | Owner opens the gates above | owner | waiting |
| DF-5 | First real dogfood run (one small task on `ncd/ai-fleet`) | DG-AI | blocked by DF-4 |
| DF-6 | Fix what DF-5 finds | — | — |

Deferred: T12, T13, O8C-4 residuals T1/T2/R3/R4 (until seen in dogfood), G2RO-D Docker node path, T-6 suite loops (T-6 stays OPEN). Agent tiers: haiku for search/docs, sonnet for routine implementation/tests, opus for security and lifecycle work. Each DF task records implement / wait / test / review / rework minutes in the backlog.

## 1. Product definition (what "complete" means)

AI Fleet is the control plane for the owner's own machines, the AI CLIs logged in on them, and the work they do.

The product is complete when the owner can do all of the following:
1. **Hand a goal to the fleet.** Click **Orchestrate**. An existing AI CLI (Claude Code on the owner's subscription) plans the work and dispatches tasks through the Fleet MCP to capable nodes (AI and non-AI). *(Done: O0–O7, G1.)*
2. **Get code changes through GitHub.** Each task works in its own worktree from a verified base SHA. The node commits and publishes `fleet/<job>/<task>`. The Hub verifies that state on GitHub. The owner reviews and merges in GitHub, and the Hub verifies the merge. *(O8a–O8g, G2-ro, G2.)*
3. **Follow and steer everything from the phone.** The LIVE PWA shows jobs, nodes, attempts, Git state, approvals and reports, plus notifications for approvals and finished jobs. *(Mostly done: O7, O8.0; Git state in O8g; push notifications in P4.)*
4. **See verified statistics** from Hub records, CLI-reported usage and GitHub, never from transcripts. *(O9, gated.)*
5. **Run it as personal infrastructure.** The Hub runs as a service on a private network (Tailscale). There are backups, a health check, and runbooks for setup, rotation and recovery. *(P track.)*

**Out of scope** (owner decisions): Mode B (Hub-owned API keys; dormant), multi-user teams, billing, Codex (later), Hub write access to GitHub.

## 2. Architecture (as built, with O8 additions)

```
 PWA (LIVE, /app)  ──HTTPS (tailnet)──▶  Hub (Node 26, SQLite WAL)
 Orchestrator CLI  ──Fleet MCP (job token)──▶  │ tasks · jobs · sessions · approvals · reports
                                               │ git_workspaces · verifier (O8d) · GitHub Read Integration (read-only App)
 Native Agents  ◀──HTTP long-poll (node token)─┘
  │ local policy (agents, roots, commands, git.repos) — the Hub cannot change it
  │ drivers: claude-code (subscription login on the node), script-runner, scripted
  │ Git engine (O8b): bare cache, worktree per task, safe config, commit after the turn, secret scan
  └ publish (O8c): fleet/<job>/<task> only, node credential, refspec guard
```

Invariants that every milestone keeps:
- **I1–I5** (proposal-orchestrator.md 15.10): task status derived from the current attempt; one live attempt per task; failure propagation; artifact isolation; the built-in local account runs execution only.
- **Credentials:** the Hub holds no Git or provider login credentials. The only exceptions are the read-only App key (O8d, D12) and the dormant Mode B.
- **The node has the final say:** its local policy is enforced on the node.
- **Claims vs evidence:** node Git claims are never trusted as remote state (D15). Verified states come only from GitHub evidence (D25).

## 3. Status (2026-12-22)

| Track | Milestones | State |
|---|---|---|
| Validation | V0–V5, spike #1 | Done (V6 spike #2 superseded by G1) |
| Interaction prototype | R1–R6, U1–U2 | Done (Docker node, LIVE PWA, 7-step demo) |
| Orchestration | O0–O7, G1 | Done and accepted (G1 real run 13/13) |
| Git workspaces | O8.0 | Done and accepted |
| | O8a | **Done** (`b85bcba` + review fixes `ba81375`); owner review of the fixes pending, non-blocking |
| | O8b | **Done** on `feat/o8b-git-engine` (O8B-1…O8B-8, incl. O8B-4A); owner closed the O8b decisions 2026-12-22 |
| | O8d | **Done**: O8D-1…10 on `feat/o8d-github-read`, including key storage (DG-KEY = B: a 0600 PEM file) and the `hub main` wiring |
| | O8c | **Done** (O8C-1…3, O8C-2b) |
| | O8e, O8f, O8g, O8h-1 | **Done**: Git dependencies, orchestrator brief, SHA-bound reviews and links, PWA Git state, diff and CI, MVP Git flow e2e |
| | O8b2 (code) | **Done** (O8B2-1…5 incl. runbook); real users are DG-B2 |
| | G2-ro | **Done 2026-12-22** on real GitHub (read-only). Findings fixed: G2RO-F1 token format, G2RO-F2 → owner attestation (DG-D23B), G2RO-F3 placement re-check (DG-F3). T12 DEFERRED_BY_OWNER; T13 waits for owner approval. Plan and results: plan-g2ro.md |
| | G2 | Owner gate DG-G2; also needs DG-B2. O8C-4 (pre-publish D23 re-check, A-21/A-22) **done** |
| Stats | O9 | Proposal, owner gate DG-O9 |
| Productization | P1–P3 | **Done** (doctor, service templates and runbook, backup/restore/retention); P4 is DG-P4 |

Evidence baseline at `e657089` (all READY work done after DG-KEY): typecheck clean; default suite 274/274; `test:ext` 23 pass + 1 skip; Docker e2e 10/10; `demo:live --check` 8/8 (step 8: Git on the fake GitHub through the key-file path); no leaked daemons, temp dirs or `fleet-*` containers.

## 4. Milestones and dependencies

```
O8a ─┬─▶ O8b ──▶ O8c ──┐
     │    └─▶ O8b2 (code) ──────────────┐
     └─▶ O8d ─────────┼─▶ O8e ──▶ O8f ──▶ O8g ──▶ [DG-G2RO] G2-ro ──▶ [DG-B2] O8b2 setup ──▶ [DG-G2] G2
                      │
O9 (V1/V2 metrics) ◀── [DG-O9] ;  O9 (V3 GitHub metrics) needs O8d
P1 ─ P2 ─ P3 (independent) ;  P4 push notifications [DG-P4]
```

| Milestone | Goal | Depends on | Acceptance (summary; details in the backlog and plan-o8 16.13) |
|---|---|---|---|
| **O8b** Node Git engine | Worktree per task at `base_sha`, safe Git, commit after the turn, secret scan | O8a | Real `git` over a local `git daemon`. Hooks, filters, fsmonitor and `file://` never run. Commit with the D24 identity gives `local_committed`, accepted by the O8a guard. A planted secret blocks the commit. The AI env has no Git credential (canary). |
| **O8b2** OS-user isolation | AI CLI runs as `fleet-ai` through a fixed launcher; UID self-check fails closed | O8b | Code and tests with a fake launcher. Real macOS users are set up by the owner (DG-B2). |
| **O8c** Publish | Push only `refs/heads/fleet/<job>/<task>` with the node's credential | O8b | Refspec guard (no force, no tags, no other refs). Identity guard. Read-only nodes never push. Push claim gives `publish_claimed` only. Credential canary never leaves the Git subprocess. |
| **O8d** GitHub Read Integration | Read-only App auth, `base_sha` resolution, verifier, ruleset check, PR/CI polling | O8a | Fake GitHub API only. Evidence rule, D25 schedule on a fake clock, D23 ruleset cases (16.14), placement-time scope re-check (MINOR-2). |
| **O8e** Git dependencies and orchestrator | Dependent base = dependency `remote_head_sha`; brief and tools carry Git | O8c, O8d | A `local_committed` dependency blocks its dependents. No artifact is used as a Git transport. |
| **O8f** Review and merge | SHA-bound review approvals; Inbox compare/PR links; `merged` from evidence | O8d (O8e for full flow) | Stale review when the branch moves; merge only with `reviewed_sha` contained. |
| **O8g** PWA Git state | Job page shows repo, branch, verified state, diff and CI from GitHub | O8d, O8f | Headless Chrome checks. |
| **G2-ro** | Real GitHub, read-only | O8a–O8d + **DG-G2RO** | plan-o8 16.13; execution plan **plan-g2ro.md** (ready, not approved) |
| **G2** | Real GitHub, write-enabled | O8a–O8g, O8b2 setup + **DG-G2** | plan-o8 16.13 |
| **O9** Stats | Verified-source statistics in the PWA | **DG-O9**; V3 needs O8d | plan-o9-stats.md |
| **P1** Hub doctor | Bind-address safety, tailnet URL, config checks | — | A public or `0.0.0.0` bind is flagged (unit test). |
| **P2** Service runbook | launchd/systemd units and setup runbook | P1 | Files and docs only. Installing them on a machine is the owner's step. |
| **P3** Backup and retention | Online SQLite backup, restore check, event retention | — | Restore test. Retention never deletes evidence of open jobs. |
| **P4** Push notifications | Web Push for approvals and finished jobs | **DG-P4** | Fake push endpoint in tests. No real push service before approval. |

## 5. MVP scope, critical path and order

**MVP** = product items 1, 2, 3 and 5 (§1): orchestrate; Git through GitHub with verified states, review and merge; follow it all in the PWA; run as a service with doctor and backups. **Not in the MVP:** O9 Stats (DG-O9) and P4 Web Push (DG-P4). Both come after it and are gated.

**Remaining work to the MVP** (details and acceptance in the backlog):

| Group | Tasks | State |
|---|---|---|
| GitHub read integration | O8D-2a → O8D-3 → O8D-4 → O8D-5 → O8D-8 → O8D-9; O8D-6; O8D-7; O8D-10a | **Done** |
| Key storage and wiring | O8D-2b → O8D-10b → O8H-2 | **Done** (DG-KEY = B) |
| Git dependencies, orchestrator | O8E-1 → O8E-2 | **Done** |
| Review and merge | O8F-1 → O8F-2 | **Done** |
| PWA Git state | O8G-1 → O8G-2 | **Done** |
| MVP acceptance | O8H-1 e2e and O8H-2 live-demo Git step **Done** (`demo:live --check` 8/8) | |
| Isolation (code) | O8B2-1…5 | **Done** |
| Docker deploy key | O8C-2b | **Done** |
| Operations | P1, P2, P3 | **Done** |
| Follow-ups | O8A-F1, O8A-F2 | **Done** |
| Real-world gates | G2-ro (DG-G2RO) **done**; O8B2-S (DG-B2), G2 (DG-G2) | owner |
| Before G2 | O8C-4 pre-publish D23 re-check (A-21) | **Done** (DG-PUB approved, option a) |

**Critical path:** O8D-2a → O8D-3 → O8D-4 → O8D-5 → (O8E, O8F, O8D-8 → O8D-9, O8G) → O8H-1 → [DG-G2RO] G2-ro (done) → O8C-4 (done) → [DG-B2] O8b2 setup → [DG-G2] G2. O8D-2b/O8D-10 must close before G2-ro, but nothing before it waits on them.

**Order while gates are closed:**
1. O8D-2a, 3, 4, 5, 6, 7, 8, 9
2. O8E
3. O8F
4. O8G
5. O8H-1
6. O8C-2b
7. O8B2-1…4
8. P1, P3, P2
9. O8A-F1/F2

Everything runs against local bare repos, the fake GitHub API and scripted drivers.

## 6. Decision gates (owner)

The register is in [decision-log.md §3](decision-log.md#3-owner-decision-gates).
- **DG-G2RO:** real GitHub, read-only (test repo, read-only App, deploy key). The execution plan is ready in plan-g2ro.md; its §10 lists the decisions.
- **DG-B2:** create the macOS users and the sudo rule on the real Mac.
- **DG-G2:** write-enabled run with the PAT.
- **DG-O9:** approve the O9 proposal.
- **DG-P4:** enable Web Push to external push services.
- **DG-AI:** any real AI CLI run.
- **DG-REL:** push, merge or release.

## 7. Working agreement (autonomous mode)

- Tasks are taken from [implement-backlog.md](implement-backlog.md) in dependency order. One focused commit per task, on the milestone branch (decision-log A-1). Never on `main`; no push or merge.
- Each task is done only with evidence: typecheck, the default suite, the task's own tests, and `test:ext` / Docker e2e / live demo when the task touches their area. Then a self-review of the diff for security and compatibility. Findings are fixed before the task is marked DONE.
- After every task: update the backlog status and this plan's §3, then report the commit, files, tests, findings and next task.
- Work pauses only at a decision gate, or when no safe work is left.
