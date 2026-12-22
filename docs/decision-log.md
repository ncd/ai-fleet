# Decision log — AI Fleet

Status: living document. Roadmap: [development-plan.md](development-plan.md) · tasks: [implement-backlog.md](implement-backlog.md).
Frozen decisions are listed by reference to the document that holds their full text. **Do not change them without an owner decision.**

## 1. Frozen decisions (owner-approved)

| Area | Decisions | Source |
|---|---|---|
| Direction | Mode A only (subscription login stays on the node). Mode B disabled behind `FLEET_EXT_HUB_API`, code kept dormant. The orchestrator is an existing AI CLI (Claude Code) driving the fleet through the Fleet MCP. Execution is capability-based, including non-AI nodes. | proposal-orchestrator.md 15.1, 15.00, 15.0 |
| Invariants | I1 task status from the current attempt; I2 one live attempt per task; I3 failure propagation; I4 artifact isolation (an id is never a credential); I5 built-in local account runs execution only | proposal-orchestrator.md 15.10 |
| Tokens | Job-scoped orchestrator tokens, minted per turn, revoked on stop/handover; owner tokens and provider credentials never reach an AI session | proposal-orchestrator.md 15.7, O3/O4/O6 |
| Orchestrator lockdown | `--tools ""`, `dontAsk`, no slash commands, project/local settings only, managed instructions only, fail-closed tool guard at `init` | proposal-orchestrator.md 15.15–15.17 |
| Git workspaces | D1–D25 (GitHub is the source of truth; worktree per task; `fleet/<job>/<task>`; Hub holds no Git credential and never writes to GitHub; read-only App incl. Administration: read; ruleset fails closed; D24 identity; D25 cadence; D19 two macOS users before write; D20 single-repo PAT; D21 Docker read-only deploy key; D22 Stats separate) | plan-o8-git-workspaces.md 16.1 |
| O8a | O8a-1…O8a-6 (explicit job repo grant; Hub-built branch; full transition guard; `github_integration` schema-only; nullable `base_sha`, no dispatch without it; SHA-1 and SHA-256) and the review fixes (attempt fencing, refused claims never stored, CAS, capability filtering, strict `baseRef`) | plan-o8a.md §0, §0a |
| Safety rules | No real AI CLI run or quota use without per-run approval. No push or merge. No credentials created or used without permission. `~/.claude` work profile never used (personal profile `~/.claude-personal`). | owner instructions |

## 2. Implementation decisions and assumptions (made autonomously)

Each entry is reversible and inside the frozen contracts. A-numbers are stable.

| # | Decision / assumption | Why | Revisit if |
|---|---|---|---|
| A-1 | **Branches:** one branch per milestone, stacked on the previous one (`feat/o8b-git-engine` from `feat/interaction-prototype`, then `feat/o8d-…`, …). One commit per backlog task. Nothing is merged; the owner decides how to land them (DG-REL). | Owner rule: a fitting branch per task, never `main`; stacking keeps history reviewable | The owner prefers one long branch |
| A-2 | **Test transports:** Git integration tests use a local `git daemon` (fetch) and a small Node HTTP server wrapping `git http-backend` (push with Basic auth from a canary credential). No `file://`: `protocol.file.allow=never` stays on, as in production. | plan-o8 16.10; tests exercise the real safe config | — |
| A-3 | **Remote URL:** the node derives `https://github.com/<owner>/<name>.git` from the canonical repo id. Local policy may set a `remote` override per repo (local only, never reported to the Hub) for tests and for SSH deploy keys (Docker). | Capabilities must never contain URLs (O8a); tests need local transports | — |
| A-4 | **Commit granularity:** the agent commits after every completed turn that changed files (interactive sessions get one commit per turn). Empty turns make no commit. | plan-o8 16.2.1 "commit after the turn"; the O8a chain accepts successive commits | — |
| A-5 | **Retry on a published branch:** a new attempt starts from `base_sha` (O8a fencing). If the branch already exists on the remote with commits that are not ancestors, the non-force push is refused and the task fails with `publish_conflict`; the owner decides (cancel, or a new task). No automatic force push. | D3 forbids force push; safest default | The owner wants per-attempt branches |
| A-6 | ~~App private key configuration (O8d): a CLI command encrypting the PEM into the DB.~~ **Superseded by DG-KEY = B (2026-12-22):** a 0600 PEM file on the Hub host, see A-18. The key never enters the DB, MCP, the PWA or the network. | D12: the key lives only in the Hub; smallest exposure | — |
| A-7 | **Secret scan (O8b):** a fixed pattern set (GitHub tokens/PATs, AWS keys, private-key blocks, Slack, Anthropic/OpenAI-style keys, generic `password=` assignments with long values) plus per-file and total size limits. Matches block the commit; the event carries only a code and a file count, never the match. | TG10; no new dependency | A real scanner is approved |
| A-8 | **Docker image:** add `git` (Debian package) to the node-agent image for O8b. Docker nodes stay `read` (D21). **Owner-approved 2026-12-22** (dependency only; no push/write path). | Needed for the Docker e2e in plan-o8 16.10 | — |
| A-9 | **O8a follow-ups** (MINOR-1 precise node scope at `task_create`; MINOR-7 pre-O8a database test) are low-priority backlog items. They are not safety issues. | Owner instruction (O8a review) | — |
| A-10 | **Placement-time revocation policy (O8d-6):** when the job grant or the installation stops covering a repo, queued attempts wait, and running attempts are cancelled; their later claims are refused by the fencing. The owner sees the reason. | MINOR-2; fail closed | The owner prefers letting running attempts finish locally |

| A-11 | **O8D-2 split:** the GitHub client and App auth take the key from a `KeyProvider` (O8D-2a), so all O8d logic is built and tested on the fake without a schema change. Key storage (O8D-2b) is an owner decision. The recommendation is a 0600 key file on the Hub host instead of a DB column; that would replace A-6. | Owner rule: no DB migration without approval; hold only the blocked task | The owner approves option (A), the DB column |
| A-13 | **Git dependency base (O8E-1):** a Git task whose dependencies include exactly one Git task on the same repo builds on that task's verified head; more than one is refused, and so is a same-repo dependency that does not publish. `baseRef` stays required (contract unchanged) but is ignored for such tasks. | Keeps `TaskGitSpec` frozen; deterministic, verified bases only | The owner wants an explicit `baseFrom: <task>` field |
| A-14 | **Review approvals (O8F-1):** Hub-created Inbox approvals (`requested_by = hub:review`) carry the bound SHA in the approve option id and are linked through `git_workspaces.review_approval_id`. An answer is accepted only while that SHA is still the verified head. A push to the branch on GitHub cancels the review and opens a new one. | No schema change; SHA binding is checked at answer time | — |
| A-15 | **New owner-only MCP tool `task_git_details` (O8G-2):** an additive read API for the PWA (diff stats and check runs from GitHub). It is never given to job tokens. | Planned in O8G-2; owner-only, read-only | — |
| A-16 | **TG17 enforcement (O8B2-2):** the UID self-check applies to nodes that hold `git.credentialFile` and run an AI CLI driver (`claude-code`). Nodes with execution drivers only are exempt, because no AI process runs there. | Fail closed exactly where TG17 applies, without breaking read-only and Docker nodes | — |
| A-17 | **Launcher contract (O8B2-5):** the launcher is the CLI. Its argv is `launcher… [--fleet-env=<file>] <CLI args>`. The env file holds only allowlisted `KEY=VALUE` lines, and per-turn files are shared through the `aiLauncher.gid` group (2750/0640) under the workspace root. | `sudo` resets env and the AI user cannot read the agent's private temp files; a fixed program keeps the sudo rule narrow | — |
| A-18 | **App key file and binding (O8D-2b, O8D-10b):** `FLEET_GITHUB_APP_KEY_FILE`, `FLEET_GITHUB_APP_ID` and `FLEET_GITHUB_INSTALLATION_ID` are set together or not at all. The file must be a regular RSA PEM, 0600/0400, owned by the Hub user, at most 16 KiB. Its directory must be owned by the Hub user or root, with no group/other write and no other access. Any defect refuses the Hub start (checked before the data dir is created). The provider re-reads the file on every token mint, so rotation is an atomic file swap. `hub main` upserts the `github_integration` row for the only tenant (or `FLEET_GITHUB_TENANT`); a changed App or installation resets the repo scope. `FLEET_GITHUB_API_URL` may be plain http only on loopback (tests and the demo). | Owner rule DG-KEY = B: fail closed, never create a key; an upsert of the integration row is normal runtime data, not a migration | Multi-tenant Hubs need one key per tenant |
| A-12 | **MVP scope:** product items 1, 2, 3 and 5. O9 Stats and P4 Web Push come after the MVP (both are already gated). | Owner asked for a plan to a usable MVP | The owner wants Stats or push in the MVP |

## 3. Owner decision gates

The work pauses at these points. Each entry lists the decision needed, its impact and the recommendation.

| Gate | Decision needed | Impact | Recommendation | State |
|---|---|---|---|---|
| **DG-G2RO** | Create a dedicated test repo, the read-only GitHub App (Metadata, Contents, Pull requests, Checks, Commit statuses, Administration: read) installed only on it, and a read-only deploy key; approve a read-only run | First real GitHub contact; validates API assumptions (16.15 item 7) | Approve the run in plan-g2ro.md §10 (with R-2 probe yes, R-3 Mac host node) | **Approved 2026-12-22** (R-2 probe yes, R-3 Mac host node, Orca generates the deploy key). Start waits on the owner confirming this machine may hold keys. |
| **DG-B2** | Create the macOS users `fleet-node` / `fleet-ai`, the group and the narrow sudo rule (runbook from O8b2) | System change on the owner's Mac | Do it after the O8b2 code and runbook are reviewed | Not yet reachable |
| **DG-G2** | Create the single-repo fine-grained PAT (D20) and approve the write-enabled run | Writes to GitHub; uses quota | Only after G2-ro and DG-B2 pass and the ruleset is verified (D23) | Not yet reachable |
| **DG-AI** | Any real AI CLI run (Claude Code on the subscription) | Consumes quota | Per run, with a stated budget | Closed |
| **DG-O9** | Approve the O9 Stats proposal (metrics, levels, no transcripts) | Adds a feature track | Approve V1/V2 metrics now, V3 after O8d | Open, not blocking |
| **DG-P4** | Enable Web Push to external push services (Apple/Google) | Outward-facing traffic; a VAPID key on the Hub | Implement against a fake endpoint first; enable later | Not yet reachable |
| **DG-KEY** | Where the GitHub App private key lives on the Hub: (A) an encrypted DB column (migration) or (B) a 0600 PEM file named in Hub config (recommended) | Security boundary plus a DB migration | (B) | **Decided 2026-12-22: (B)**, no DB column, no migration (A-18) |
| **DG-D23B** | How D23 proves "no bypass actor" when a read-only App cannot see `bypass_actors` (G2RO-F2): (A) an owner attestation bound to ruleset id + `updated_at`, (B) Administration: write, (C) drop the check | Security boundary (D23); blocks G2 publishing | (A) | Open |
| **DG-REL** | Push branches, merge to `main`, deploy | Irreversible or outward-facing | Owner-driven | Closed |

## 4. Resolved questions log

| Date | Question | Resolution |
|---|---|---|
| 2026-12-21 | O8 A1–A3 | D23–D25 |
| 2026-12-21 | O8a Q1–Q5 | plan-o8a.md §6 |
| 2026-12-22 | O8a review (`b85bcba`) | APPROVE_WITH_CHANGES; fixed in `ba81375` (plan-o8a.md §0a) |
| 2026-12-22 | Workflow | Autonomous milestone execution with decision gates (development-plan.md §7) |
| 2026-12-22 | Autonomous MVP run | All READY tasks done up to `eab1056` (O8d without key storage, O8c, O8e–O8h-1, O8b2 code, P1–P3, O8a follow-ups). Open owner decision: DG-KEY. |
| 2026-12-22 | DG-KEY | Option (B): a PEM file on the Hub named by `FLEET_GITHUB_APP_KEY_FILE`; 0600, owned by the Hub service user, protected directory; fail closed; the Hub never creates a key; the plaintext never reaches API/MCP/events/logs/errors/prompts/Git; runbook for rotation, backup and recovery; canary-key security tests. DG-G2RO, DG-B2 and DG-G2 stay separate gates. |
| 2026-12-22 | Run after DG-KEY | O8D-2b + O8D-10b `5354b4a`, O8H-2 `680bf1b`, T-4 `e657089`. MVP code complete on the fake GitHub. Remaining: owner gates DG-G2RO → DG-B2 → DG-G2 (and DG-P4, DG-O9 outside the MVP). |
| 2026-12-22 | DG-G2RO preparation | Owner: keep code and contracts as they are; prepare G2-ro as its own plan; do not execute. Done as docs/plan-g2ro.md. The review found two readiness gaps that need decisions: R-2 (no read-only probe, so D23 and API shapes would go unconfirmed) and R-3 (the Docker image has no SSH client or key injection). |
| 2026-12-22 | G2-ro run | Done on `ncd/aifleet-test` (public), Mac host node, read-only. T1–T9, T11, T15 and T16 pass; T10b, T12, T13 and T14 skipped (optional). Findings: G2RO-F1, the real token format (fixed `f50282d`); G2RO-F2, `bypass_actors` hidden from read-only tokens (new gate DG-D23B, blocks G2). |
| 2026-12-22 | G2-ro repo visibility | GitHub does not enforce rulesets on private repos under the current plan. The owner chose to make the test repo `ncd/aifleet-test` **public** (README only), which relaxes the earlier "private test repo only" limit for G2-ro. Other limits unchanged. Note for G2/v0.1: D23 means private repos cannot be published to without a plan that enforces rulesets. |
| 2026-12-22 | DG-G2RO approved | R-2 probe approved and built; R-3: Mac host node, no Docker; C4: Orca generates the ed25519 deploy key, private half never shown. Real GitHub contact and credential install only after the owner confirms this machine may hold the keys. Limits: private test repo only; the six read permissions; no PAT, OAuth, webhook, AI, push, branch, PR or any write API; TLS verification and host fingerprints always on; fail closed. Run T1–T16 with evidence, stop on the plan's abort criteria. No DG-B2 or DG-G2. |
| 2026-12-22 | O8b close-out | (1) A-8 approved: `git` in the node-agent image, Docker nodes stay read-only, no push/write path. (2) Docker e2e and full regression after the rebuild, including a check that a Docker node has no way to push (done in O8B-8). (3) Commit messages keep the task id; no title in `SessionSpec`. (4) `baseRef` in `SessionGit` deferred; fetch by SHA is enough for GitHub now. (5) The stale `fleet-g1-docker` container is removed; no G1 or dry-run restart. Then continue with O8D-1 without asking. |
