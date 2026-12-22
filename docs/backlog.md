# 7. MVP-first Implementation Backlog

> **Superseded as a plan** (2026-12-22): the current roadmap is [development-plan.md](development-plan.md) and the task backlog is [implement-backlog.md](implement-backlog.md). This file is kept as the original product intent.

Each milestone ends in something **usable**, and each is about 1–2 weeks of
part-time work for one developer. Stories are sized S/M/L. "DoD" = definition
of done.

## Milestone map

```
M0 Foundations ─► M1 See my fleet ─► M2 Run one task via Orca ─► M3 Accounts ─► M4 PWA+approvals+push
                                                                                   │   ══ MVP ══
           M5 Multi-worker dispatch ◄──────────────────────────────────────────────┘
           M6 Multi-user & admin ─► M7 Vault + CliExecutor ─► M8 Hardening
```

---

## M0 — Foundations
Goal: a skeleton you can log into, with tenancy and audit built in.

| ID | Story | Size |
|----|-------|------|
| M0-1 | pnpm monorepo: `apps/{server,web,fleetd}`, `packages/{contracts,executor-sdk,policy}`; lint, typecheck and test in CI | S |
| M0-2 | Postgres + Drizzle; base tables (users, tenants, memberships, audit_events); **RLS enabled**; app role vs migration role | M |
| M0-3 | Google OIDC login (PKCE, `openid email profile`), session cookie, CSRF, `ALLOWED_EMAILS` bootstrap; first user becomes owner of a personal tenant | M |
| M0-4 | Audit writer (hash-chained) + middleware that audits every mutating route | S |
| M0-5 | Tenancy test harness (cross-tenant ID probing helper) | S |
| M0-6 | Deploy pipeline to staging (Fly or VM), HTTPS, health checks | S |

DoD: log in with Google on staging, see `/me`, and an audit row exists for the login.

## M1 — See my fleet
Goal: every machine I own shows up with live status and capabilities.

| ID | Story | Size |
|----|-------|------|
| M1-1 | Enrollment codes API + UI ("Add machine" with a copyable command) | S |
| M1-2 | fleetd: `enroll` (Ed25519 key, keychain/0600), `run` (WSS connect, challenge auth, heartbeat, reconnect with backoff) | L |
| M1-3 | Worker gateway: auth, presence, `hello`/`heartbeat`/`capabilities` handling, `last_seen_at` | M |
| M1-4 | fleetd probe: OS/CPU/mem, installed agent CLIs, `orca status`/`agent installed`/`account list` (metadata only) | M |
| M1-5 | fleetd **local policy file** load + digest reporting + `fleetd pause` | M |
| M1-6 | Service install helpers: launchd (macOS), systemd (Linux) | M |
| M1-7 | Web: Fleet list and Worker detail (online/offline, labels, capabilities, policy summary); revoke; rename/labels | M |

DoD: 2+ real machines enrolled; unplugging one shows it offline within 45 s; a revoke kicks it off.

## M2 — Run one task on one worker via Orca
Goal: prompt → chosen machine → Orca agent in a fresh worktree → result.

| ID | Story | Size |
|----|-------|------|
| M2-1 | `contracts`: TaskSpec, Run, RunEvent, WS run messages | S |
| M2-2 | Tasks/Runs tables + `POST /tasks` (pinned `workerId` only), run state machine as pure functions with tests | M |
| M2-3 | Scheduler v0: offer to the pinned worker, lease, accept/reject, lease expiry → `queued`/`lost` | M |
| M2-4 | `executor-sdk`: port + conformance suite + `FakeExecutor` | M |
| M2-5 | `OrcaExecutor`: plan/start (`worktree create … --surface chat`), events (poll `agent read/show`), cancel, attach | L |
| M2-6 | fleetd: local policy check on offer, scrubbed env, run supervision, event seq + disk buffer, redaction v1 | L |
| M2-7 | Event persistence + SSE stream; Run detail page with live output, cancel, final diff artifact | M |
| M2-8 | Orca drift test (schema fixture check in CI) | S |

DoD: from the browser, ask the desktop to "add a README section" in an allowlisted repo; watch it live; see the diff; cancel works; killing fleetd mid-run and restarting re-attaches.

## M3 — Provider accounts (device custody)
Goal: I know which accounts exist on which machine and can choose one per task.

| ID | Story | Size |
|----|-------|------|
| M3-1 | ProviderAccount + AccountBinding + ProviderPolicy tables; seed policies per provider/kind | M |
| M3-2 | Discovery → "Track this account" flow; health from probes (`needs_login`, `rate_limited`) | M |
| M3-3 | TaskSpec `providerAccountId` → `localRef`; OrcaExecutor select-with-lock-and-restore | M |
| M3-4 | Scheduler enforces `scope=personal`, `allow_cross_user=false`, per-account concurrency | S |
| M3-5 | Accounts page: per-account workers, last used, recent runs, health; "how to log in on this host" hints | S |

DoD: two Claude accounts on one host; tasks choose between them; a rate-limited account moves its run to `awaiting_input` and never silently fails over.

## M4 — PWA, approvals, notifications  ══ MVP complete ══
| ID | Story | Size |
|----|-------|------|
| M4-1 | PWA manifest, service worker, install prompt, mobile layouts for Fleet/Tasks/Run/Approvals | M |
| M4-2 | Web Push (VAPID): subscribe, preferences, events `run.finished`, `run.needs_input`, `approval.created`, `worker.offline` | M |
| M4-3 | Server policy v1 (rules: by repo, worker, kind → allow/deny/require_approval) | M |
| M4-4 | Approvals: pre-dispatch flow, inbox, decision API, audit | M |
| M4-5 | Mid-run follow-up messages (`runs/{id}/messages` → `orca agent send`/`wait`) | S |
| M4-6 | Quick-task composer on mobile (recent repos/workers/agents as presets) | S |
| M4-7 | Audit log viewer (owner) | S |

DoD (= MVP statement in README): run, approve and get notified entirely from a phone.

---

## M5 — Multi-worker dispatch
| ID | Story | Size |
|----|-------|------|
| M5-1 | Selector-based placement (labels, capabilities, account availability, free slots) with a scoring function | M |
| M5-2 | Queue semantics: priority, per-tenant/per-worker concurrency, queue TTL, offline-worker handling | M |
| M5-3 | TaskGroups: `per_worker` / `per_item`, fail-fast/best-effort, aggregated view, cost/run-count confirmation | L |
| M5-4 | Fleet dashboard: utilisation, queue depth, failure rates | M |
| M5-5 | Drain mode + graceful fleetd upgrade (`update_fleetd` command, signed release artifacts) | M |

## M6 — Multi-user & owner/admin overview
| ID | Story | Size |
|----|-------|------|
| M6-1 | Invites, roles (owner/admin/operator/viewer), role-guarded routes + UI | M |
| M6-2 | Tenancy test suite across all endpoints and SSE/WS channels | M |
| M6-3 | Platform admin overview (metadata only) | M |
| M6-4 | Per-tenant retention jobs; data export | S |

## M7 — Vault custody + CliExecutor
| ID | Story | Size |
|----|-------|------|
| M7-1 | KMS envelope encryption; write-only secret API; rotate; `secret.read` audit | L |
| M7-2 | Sealed per-run delivery to worker (X25519), in-memory env injection | M |
| M7-3 | `CliExecutor` (claude headless stream-json, codex exec json) passing the conformance suite | L |
| M7-4 | Daily spend caps + usage capture for API-key runs | M |

## M8 — Hardening
| ID | Story | Size |
|----|-------|------|
| M8-1 | Passkey (WebAuthn) step-up for high-risk approvals; worker-verified signatures | L |
| M8-2 | Signed job envelopes for `high_risk` policies | M |
| M8-3 | Dedicated agent OS user / container-per-run on Linux workers; egress allowlist | L |
| M8-4 | Audit hash-chain verification job + export | S |
| M8-5 | Break-glass access flow | M |
| M8-6 | Windows (and WSL) worker support | L |
| M8-7 | Egress gateway for API-key accounts (keys never reach workers) | L |

---

## Spikes to run first (time-boxed, before or during M0)
1. **Orca headless (1 day):** on a Linux VM, `orca serve` under systemd, then
   `worktree create --agent claude --prompt … --json`, then `agent read`. Check
   the JSON shapes, how sessions behave when the CLI exits, and the cancel
   semantics.
2. **Account selection concurrency (½ day):** two launches with different
   `account select` close together. Confirm the lock-and-restore approach works.
3. **fleetd single binary (½ day):** `bun build --compile` on macOS arm64 +
   Linux x64. Check the size, keychain access and launchd/systemd behaviour.
4. **Provider terms review (½ day):** read the current consumer and API terms
   for Anthropic, OpenAI and Google. Fill in `ProviderPolicy.notes_url` and
   confirm R1 mitigations.
