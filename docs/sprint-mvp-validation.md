# 12. Sprint — MVP Validation (proposal)

Date: 2026-12-21. Status: **approved 2026-12-21** (V0–V5). V6 (real CLI run) needs separate
approval. Nothing in this sprint consumes real subscription quota until V6 is approved.

Approved decisions:
1. V1 may add `typescript` + `@types/node` as pinned devDependencies; `package-lock.json` is committed.
2. V1 adds a GitHub Actions CI workflow; it cannot run until the repository is pushed to a remote.
3. Work happens on `feat/mvp-validation`: V0 baseline, then one stacked commit per item. No merge to `main` without review.
4. V4 uses opt-in interactive sessions; instructions are delivered with `--resume <native session id>`.
5. Process: one commit per item; tests run and results reported before starting the next item.

## 12.1 Current state (inspected)

| Area | State |
|---|---|
| Repo | No commits yet; no remote; no CI. All work is untracked. |
| Code | ~3.8k lines TS, zero dependencies (Node 26 type stripping, `node:sqlite`, `node:test`). |
| Tests | 40/40 passing (units, security/tenancy, 9 A/B scenarios × 2 modes). |
| Typecheck | None (no `typescript` dependency yet). |
| Agent state | **In memory only**: sessions, native session ids, outbox, handled command ids. A node *process* restart loses unsent events and the Hub marks its sessions `lost`. |
| Follow-up instructions | Not supported: no `session_send`, no `message` command, no `awaiting_input` state. |
| Human interface | Hub MCP only (any MCP client, e.g. Claude Code via `claude mcp add`). No CLI, no PWA. |

### Real CLI spike #1 — already executed (approved via "go spike")

3 sessions, `haiku`, personal Max login, scratch repo, ~2k output tokens. All passed:
complete + node-MCP progress (S1), pause → `--resume` with context intact (S2), cancel in ~1 s (S3).
Findings from the raw stream-json:

| # | Finding | Impact |
|---|---|---|
| F1 | The CLI emits **`rate_limit_event`** with per-window `utilization` and `resetsAt` (`five_hour`, `seven_day`) and `status` | Mode A can have **proactive** quota visibility (weakens risk R17). Format is undocumented → treat as best-effort. |
| F2 | `init.apiKeySource = "none"` | Verifiable proof that a session used the subscription login, not an API key → can be enforced. |
| F3 | User-level config leaks into fleet sessions: 14 plugins, 45 skills, `SessionStart` hooks; ~15 s from spawn to `init` | Non-determinism + side effects + slow start. `--bare` is **not** usable (skips keychain → no OAuth). Candidate: `--setting-sources project,local` (needs spike verification). |
| F4 | `result.usage.input_tokens` excludes `cache_*_input_tokens` | Usage under-reported (6 input tokens per run). |
| F5 | Interrupt produces `result` with `subtype=error_during_execution`, `terminal_reason=aborted_streaming` | Must be classified as "interrupted", not "failed" (today correct only because the stop flag is checked first). |
| F6 | `--max-budget-usd` exists but is documented for API calls | Unclear for subscriptions; don't rely on it as a quota guard. |
| F7 | `claude` in this shell is a profile wrapper; login is selected by `CLAUDE_CONFIG_DIR` | Already handled: `localRef` → non-secret profile env (credential vars refused). |

## 12.2 Backlog (one reviewable commit each, stacked on branch `feat/mvp-validation`)

Order is by dependency: typecheck first so every later commit is checked; the gated spike run
last so **one** approved run validates durability and follow-ups on the real CLI.

### V0 — Baseline commit (chore) · S
Commit the existing prototype unchanged (docs, `src/`, `test/`, scripts).
- **AC:** `npm test` 40/40 on the commit; no secrets or `.fleet/` / `*.db` files tracked.

### V1 — TypeScript typecheck + CI (task 3) · S
- devDependencies **`typescript`** and **`@types/node`** (pinned; first dependencies of the
  project → `package-lock.json`). `npm run typecheck` = `tsc --noEmit` with the existing
  `tsconfig.json` (`erasableSyntaxOnly`, `verbatimModuleSyntax`, `strict`). Fix reported errors
  without behaviour changes.
- `.github/workflows/ci.yml`: Node 26 → `npm ci` → `npm run typecheck` → `npm test`, on push
  and pull requests.
- **AC:** typecheck 0 errors; tests unchanged and green; runtime dependencies still zero;
  workflow lints locally (it can only *run* once a GitHub remote exists).

### V2 — Spike #1 findings, no quota needed (task 1, part a) · M — **done**
- Parse `rate_limit_event` → agent `quota` event `{kind:'status', windows:[{name, utilization,
  resetsAt, status}]}`. Hub stores per-account window utilization; scheduler holds new
  starts/resumes when any window is `status != allowed` or `utilization ≥ threshold`
  (`QuotaPolicy.pauseAtUtilization`, default 0.95, configurable — no hardcoded windows).
- Mode A guard: `apiKeySource` must be `none`, otherwise fail the session (`api_key_in_use`)
  → no accidental API billing on a "subscription" session.
- Usage includes cache tokens; interrupted results classified as `interrupted`.
- Sanitized fixtures from spike #1 in `test/fixtures/claude-stream/` (ids, paths, usage-scope
  keys replaced).
- **AC:** fixture-driven parser tests; Hub test: utilization 0.96 → new session stays queued and
  `accounts_list` shows windows; status `allowed` again → it starts; all existing tests green.
- **Result:** all AC met; 52/52 tests (3 consecutive runs), typecheck clean. Additions beyond the AC:
  a fake-CLI harness runs the real `ClaudeCodeDriver` against the fixtures without quota; a
  rejected window pauses running sessions until its reset time; a node can never clear an
  exhaustion by reporting "allowed"; additive DB migration for existing hubs. Found and fixed:
  a window with `utilization: null` was read as 0% (would have unblocked an account).
  Also observed: `--resume` keeps the same native session id (fixture `pause-resume`).

### V3 — Durable Native Agent state (task 2) · L — **done**
- `stateDir` (0700) with a local SQLite file (0600): `sessions` (assignment **without** gateway
  token, state, seq, checkpoint incl. native session id, pause reason), `outbox` (deleted only
  after Hub ack), `handled_commands`.
- Restart recovery: sessions that were `running` when the process died are reported in `hello`
  as `paused` with reason **`recovery`** + checkpoint; Hub treats `recovery` like quota
  (auto-resume when `desired = running`), user pauses stay paused. Mode B gets a fresh gateway
  token on resume (tokens are never written to disk).
- `agent.crash()` test hook (drop memory, kill drivers, no flush) + one **real process kill**
  test (agent in a child process, `SIGKILL`, restart).
- **AC (both modes; revised at approval):**
  1. Every event is persisted locally **before** it is sent to the Hub.
  2. Unacknowledged events are replayed after an agent restart and after a reconnect.
  3. The Hub deduplicates by `(sessionId, seq)` → effectively-once processing of every event.
  4. No event is lost and no side effect is duplicated (no duplicate model steps beyond the one
     in-flight step at crash time, no duplicate state transitions, quota signals or usage rows).
  5. Session state is restored exactly, including user pauses (a user-paused session stays paused).
  6. No credentials or tokens are persisted (gateway tokens, node token, provider credentials);
     verified by scanning the state directory.
- **Result:** all 6 AC met in both modes, plus a real `SIGKILL` of the agent process; 63/63 tests,
  4 consecutive runs, typecheck clean. Crash → at most the in-flight step is redone; graceful
  stop → nothing redone. The node token stays in its own file (`tokenFile`), outside the state dir.
  V3 exposed two real Hub races in resume handling, both fixed: a replayed (stale) pause event
  revoked the gateway token just issued for the resume, and a reconnect during a pending resume
  issued a second resume that revoked the first one's token. Limit: recovery works within the Hub's
  lost-session grace period; after that the Hub has declared the session lost and cancels it.

### V4 — Single-node vertical slice (task 4) · L
Register machine → dispatch task → live progress → send instruction → receive report.
- Lifecycle: `spec.interactive = true` → after a turn the session goes to **`awaiting_input`**
  (phase `WAITING`, report available) instead of `completed`; `session_close` completes it.
  Non-interactive sessions behave exactly as today (A/B suite unchanged).
- Hub MCP: `session_send` (text instruction; queued if mid-turn), `session_report` (final
  answer, interim progress, usage, workspace `git diff --stat`), `session_close`.
- Agent/driver: `message` command; drivers get `send` capability. Claude Code: deliver via
  `--resume <native id> -p "<instruction>"` (validated by spike #1); scripted driver: extra steps.
- Minimal `fleet` CLI (`src/cli/fleet.ts`, no deps): `enroll-code`, `nodes`, `run --node
  --workspace "<prompt>" [--follow]`, `send`, `report`, `events --follow`. Plus a quickstart
  for using Claude Code itself as the Hub MCP client.
- **AC:** automated E2E test (scripted driver, both modes) of the whole flow through the CLI
  functions; instruction sent mid-turn is applied after the turn, not lost; report contains
  final answer + ≥1 interim progress + usage; tenancy/least-privilege tests extended to the new tools.

### V4b — Private networking with Tailscale (added 2026-12-21) · S
- Docs: run the Hub bound to its Tailscale IP and behind `tailscale serve` for HTTPS on the
  tailnet (`https://<machine>.<tailnet>.ts.net`). The PWA needs HTTPS for install, service
  worker and Web Push; plain `http://100.x.y.z` won't do. Example ACL: users and `tag:node` →
  `tag:hub:<port>` only; nodes can't reach each other.
- `fleet-hub doctor`: warn when the Hub listens on a non-loopback, non-tailnet address; show
  the tailnet URL if `tailscale` is available. No new dependencies; transport stays HTTP
  long-poll (WSS only if scale requires it).
- **AC:** doctor flags `0.0.0.0` / a public bind in a unit test; quickstart verified manually on the tailnet.

### V5 — Spike #2 preparation (task 1, part b) · S — **no execution**
Harden `scripts/spike-claude.ts`:
- Hard gate: refuses to run without `--approved` **and** `FLEET_SPIKE_APPROVED=1`; `--dry-run`
  prints the plan and exact CLI invocations.
- Budget guard: max 6 sessions, `haiku`, abort if the first `rate_limit_event` shows
  `five_hour` utilization above a threshold (default 0.6).
- Scenarios: S4 send-instruction via resume, S5 agent `SIGKILL` + recovery (V3), S6 settings
  isolation (`--setting-sources project,local`: boot time, plugins/hooks loaded, OAuth still
  works), S7 capture `rate_limit_event` into the Hub.
- **AC:** unit test for the gate; dry-run output reviewed by you.

### V6 — Execute spike #2 · **requires your explicit approval**
Estimated: ≤ 6 short `haiku` sessions on the personal profile (similar to spike #1, ~2–4k
output tokens). Output: sanitized fixtures + findings appended to `ab-evaluation.md`.

## 12.3 Out of scope (per sprint constraints)
PWA, Google OAuth, billing, team features, new infrastructure (no Postgres, broker, or WSS),
Codex driver, orchestrator tokens.

## 12.4 Plan update (2026-12-21): Real Interaction Prototype + PWA UI

Goal: see the product working with **real processes** end to end (Hub, transport, two Native
Agents, persistence), driven from the PWA, before building the rest of V4. No AI quota is used:
execution is done by a deterministic, non-AI driver. Nothing is merged to `main`.

```
Main Mac                                        Docker Desktop (linux/arm64)
┌──────────────────────────────────┐            ┌──────────────────────────────────┐
│ Hub (SQLite) ── serves PWA (live)│◄── HTTP ───│ Native Agent "docker-1" (Node 2) │
│ Native Agent "mac-1" (Node 1)    │  long-poll │  non-root, read-only rootfs      │
│ PWA in browser: MOCK | LIVE      │            │  /work (workspace) /state (V3)   │
└──────────────────────────────────┘            │  /identity (node token, separate)│
                                                └──────────────────────────────────┘
```

### Tracks and milestones

**Track U — PWA UI**

| ID | Milestone | Acceptance criteria | Depends on |
|---|---|---|---|
| U1 | Task experience (mock mode) | Phase stepper (Submitted → Planning → Running → Waiting for you → Report ready → Closed); "what's happening now" line; Activity / Log tabs; instruction thread with delivery states (queued → delivered → acknowledged); pause reasons user / quota / **recovery**; report card (summary, outcomes, files, tokens/cost; open / follow up / close); optional plan review before execution; Tasks list = root tasks. Click-through checks pass; no horizontal overflow at 390 px | — (branch already has the base prototype) |
| U2 | Mock / live separation | One view layer, two data adapters (`mock`, `live`). A persistent **MOCK · demo data** or **LIVE · <hub>** badge on every screen. Live mode never imports or starts the simulator and never shows mock data; screens or features not supported live are hidden or marked "not in live yet". Switching mode requires a reload | U1 |

**Track R — Real Interaction Prototype**

| ID | Milestone | Acceptance criteria | Depends on |
|---|---|---|---|
| R1 | Script-runner driver (no AI) | Executes a small, explicit task DSL in the session workspace: `write <path>` blocks and `run <command>` lines; only commands allowed by the node's local policy (default `python3`); per-run timeout, output and file-size caps; captures stdout/stderr, exit code and generated files (path, size, sha256, text preview). Checkpoint after each action; interactive: every instruction is a new turn in the same workspace. Unit tests: happy path, disallowed command, path traversal (`../`, absolute paths, symlinks), timeout, oversized output | V3 |
| R2 | Hub/agent additions ("V4-lite") | Interactive sessions (`awaiting_input` after a turn); `session_send` with delivery states; artifacts (metadata + inline content ≤ 256 KB in the Hub DB); `session_close`; node history (`enrolled`, `online`, `offline`, `reconnected`, with reason); MCP tools `session_send`, `session_close`, `session_artifacts`, `node_history`. Tenancy and least-privilege tests extended to all new tools. Existing 63 tests stay green | R1 |
| R3 | PWA live mode | The Hub serves the PWA (same origin, no CORS). The browser uses the existing MCP endpoint with the owner token (kept in `sessionStorage`, never logged or sent elsewhere). Live updates via `session_events` long-poll plus periodic node refresh. Live screens: Dashboard (live subset), Nodes, Tasks / Session detail (events, logs, instruction, pause/resume/cancel, output and files), node / session / event history | U2, R2 |
| R4 | Docker Node | Image: Node runtime + `python3`, agent code only. Runs as a non-root uid; read-only root filesystem; `tmpfs /tmp`; named volumes only (`/work`, `/state`, `/identity`), **no host bind mounts**; `--cap-drop=ALL`, `no-new-privileges`, pids/memory/CPU limits; no host environment, no `ANTHROPIC_*`, no `~/.claude*`, no Claude CLI in the image. Local policy: drivers `script-runner` only, commands `python3` only, workspace `/work`. Enrolls with a one-time code on first start; token in `/identity` (outside `/state`, per V3 AC 6). Reaches the Hub via `host.docker.internal` (to verify on Docker Desktop; fallback documented). Checks: `docker inspect` (User, ReadonlyRootfs, CapDrop, Mounts) and a scan of the container env/filesystem for credentials and host paths | R1, V3 |
| R5 | End-to-end demo + automated e2e | `npm run demo:live` brings up the Hub, the Mac node and the Docker node. The 7 demo steps below pass with evidence (Hub records + screenshots). Opt-in automated test `FLEET_DOCKER_E2E=1 npm run test:docker` (skipped when Docker is not available) | R2, R3, R4 |
| R6 | Docs | Demo runbook, security notes for the Docker node, and the test matrix (below) | R5 |

### The 7 demo steps (R5 acceptance)

| # | Step | Evidence required (live mode, nothing simulated) |
|---|---|---|
| 1 | Register the Docker node; it shows online in the PWA | `node_history` has `enrolled` + `online` from the real container; the PWA Nodes screen shows it online with its capabilities |
| 2 | Dispatch "Hello World (Python)" from the PWA to the Docker node | The session is placed on `docker-1`; the Hub's `commands` row was delivered to that node |
| 3 | Real-time execution events and logs | Events arrive in the PWA while running (seq-ordered, from `node:docker-1`), incl. the `run python3 hello.py` step |
| 4 | Actual output and generated files | stdout `Hello, World!` and `hello.py` (+ any generated file) shown with size and sha256 from the container |
| 5 | Follow-up instruction in the interactive session | After `awaiting_input`, an instruction from the PWA runs as a new turn in the same `/work` (e.g. change the greeting, write `output.txt`); delivery states visible |
| 6 | Stop / restart the Docker node | `docker stop` → node offline, session `paused (recovery)`; `docker start` → reconnect, resume, and finish from the checkpoint; also `docker kill` (SIGKILL) → same recovery |
| 7 | History | The PWA shows node history (online/offline/reconnected), session state history and the full event log for the demo |

### Test matrix (what is real vs scripted)

| Test | Hub | Native Agent | Driver | Model provider | Real OS processes |
|---|---|---|---|---|---|
| `test/units.test.ts` | — | — | — | — | — |
| `test/security.test.ts`, `test/ab-scenarios.test.ts`, `test/quota-status.test.ts` | Real HTTP server (in test process) | Real code, in test process | Scripted | Simulated (FakeProvider over HTTP) | No |
| `test/durable-agent.test.ts` | Real | Real code; one test runs the agent in a **child process** killed with `SIGKILL` | Scripted | Simulated | Yes (agent process) |
| `test/claude-stream.test.ts` | — | — | **Real** `ClaudeCodeDriver` | Fake CLI replaying sanitized real Claude Code output | Yes (fake CLI process) |
| UI click-through checks (`/tmp/ui-qa`, to be moved into the repo in U2) | — (mock mode) | — | — | — | Headless Chrome |
| R1 script-runner tests (planned) | — | — | Script-runner | none (no AI) | Yes (`python3`) |
| R5 docker e2e (planned, opt-in) | Real | Real, **in a Docker container** + Mac node | Script-runner | none (no AI) | Yes (container, `python3`) |

### Relation to V4
R2 delivers part of V4 (interactive sessions, instructions, artifacts/report) for any driver.
Still in V4 afterwards: the `fleet` CLI, Claude Code interactive turns via `--resume` in a real
session, and node-MCP progress from a real AI session (needs V6 approval for quota).

### Proposed sequence ("walking skeleton": something real visible early)

| Step | Work | Demo checkpoint after the step |
|---|---|---|
| 1 | R1 script-runner driver | Unit tests run real `python3` locally |
| 2 | R4 Docker node | Container enrolls and shows **online** in the Hub (steps 1, partly 6) |
| 3 | U2 adapters + R3 minimal (Hub serves PWA, live Nodes screen) | Docker node visible **online in the PWA** (step 1) |
| 4 | R2 V4-lite in Hub/agent | Dispatch, events, output/files, follow-up via MCP (steps 2–5) |
| 5 | R3 full live Session detail + history | Steps 2–7 from the PWA |
| 6 | R5 demo script + opt-in docker e2e, R6 docs | All 7 steps reproducible with one command |
| ∥ | U1 task experience (mock) | Can run in parallel; it defines the target UX that R3 follows |

Each step: one commit, tests, report, stop for review.

### Status update (2026-12-21, owner decisions)
- **Mode B (Hub-owned API key) is paused.** Code already committed stays (gateway, fake-CLI Docker
  check `7ae76f6`), but no further mode B work and no Anthropic API key is requested. Its Docker test
  only runs with `FLEET_EXT_HUB_API=1` (mode B is a disabled extension, see doc 15).
- **Current focus:** mode A — Claude Code with the Claude Max/Pro subscription logged in on the node.
  The Hub only dispatches and receives status/events; it never takes or stores the credential.
  No real CLI run or quota use without explicit owner permission.
