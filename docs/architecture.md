# 1. Architecture

## 1.1 Context

```
            ┌──────────────────────── Users ────────────────────────┐
            │  PWA (phone / laptop browser)      Owner / Admin       │
            └───────────────┬───────────────────────────────────────┘
                            │ HTTPS (REST + SSE), session cookie
                            ▼
┌──────────────────────────────────────────────────────────────────────┐
│                       CONTROL PLANE (cloud)                           │
│                                                                      │
│  ┌──────────┐  ┌────────────┐  ┌────────────┐  ┌──────────────────┐  │
│  │ API/BFF  │  │ Scheduler  │  │ Worker GW  │  │ Notifier         │  │
│  │ (REST,   │  │ (placement,│  │ (WSS hub,  │  │ (Web Push, later │  │
│  │  SSE)    │  │  leases)   │  │  presence) │  │  email/Slack)    │  │
│  └────┬─────┘  └─────┬──────┘  └─────┬──────┘  └────────┬─────────┘  │
│       └──────────────┴───────┬───────┴──────────────────┘            │
│                              ▼                                       │
│   Postgres (RLS by tenant) · Audit log (append-only, hash-chained)    │
│   Object storage (artifacts, large logs)  · KMS (Phase 2 vault)      │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ WSS, opened OUTBOUND by the worker
          ┌────────────────────────┼────────────────────────┐
          ▼                        ▼                        ▼
┌──────────────────┐    ┌──────────────────┐    ┌──────────────────┐
│ Worker: desktop  │    │ Worker: laptop   │    │ Worker: cloud VM │
│ fleetd           │    │ fleetd           │    │ fleetd           │
│  ├ local policy  │    │  ├ local policy  │    │  ├ local policy  │
│  ├ OrcaExecutor ─┼─► orca CLI → Orca runtime → claude/codex/... │
│  └ CliExecutor  ─┼─► claude -p / codex exec (direct)            │
│ provider logins  │    │ (stay on device) │    │                  │
└──────────────────┘    └──────────────────┘    └──────────────────┘
                                   │
                                   ▼
                    Provider APIs (Anthropic, OpenAI, Google…)
                    called by the agent CLI, never by the control plane
```

## 1.2 Components

| Component | Responsibility | Notes |
|-----------|----------------|-------|
| **Web PWA** | Fleet view, tasks and live runs, approvals inbox, accounts, audit, admin | Installable; Web Push; works offline for read-only cached views |
| **API/BFF** | REST API, Google OIDC login, sessions, authorization, SSE fan-out to browsers | Stateless; scale horizontally later |
| **Worker Gateway** | Terminates worker WSS, authenticates devices, tracks presence, routes messages to and from workers | In the MVP it runs in the API process; it is split out only when needed |
| **Scheduler** | Places queued runs on workers (selectors, capabilities, account availability, concurrency), issues leases, handles lease expiry | Postgres-backed (`SELECT … FOR UPDATE SKIP LOCKED`); no extra broker in the MVP |
| **Notifier** | Turns domain events into push notifications according to user preferences | Web Push (VAPID) first |
| **Audit** | Append-only record of every mutating, security-relevant action | Hash-chained rows give tamper evidence |
| **fleetd (worker daemon)** | Enrollment, identity key, heartbeat, capability probe, local policy enforcement, executor host, log redaction, streaming results | One binary, installed as a launchd, systemd or Windows service |
| **Executors** | Adapters that actually run AI work: `orca`, `cli`, later `api` | Behind the `Executor` port ([api-contracts.md §4](api-contracts.md#4-executor-port-inside-fleetd)) |

## 1.3 Recommended stack (optimised for one developer moving fast)

| Concern | Choice | Why |
|---------|--------|-----|
| Language | **TypeScript everywhere** (pnpm monorepo) | Contracts are shared by the server, the PWA and the worker; one toolchain |
| Contracts | `zod` schemas in `packages/contracts`, from which OpenAPI and WS message types are generated | One source of truth for the REST and worker protocols |
| Server | Node 22 + Hono (or Fastify) | Small, fast, good WS/SSE support |
| DB | Postgres 16 + Drizzle; RLS on | Queue, state, audit and RLS in one system |
| Web | React + Vite + `vite-plugin-pwa` + TanStack Query | Standard, low-friction PWA |
| Worker | Node/TS compiled to a single binary (`bun build --compile` or Node SEA) | Reuses the contracts. Revisit Go if footprint or service management gets painful |
| Hosting | One small VM or Fly.io app + managed Postgres + Cloudflare in front | Cheap; TLS and DDoS protection at the edge |
| Object storage | S3-compatible (Cloudflare R2) — Phase 2 | Artifacts and big logs |
| Secrets (Phase 2) | Envelope encryption: a data key per secret, wrapped by a KMS key (GCP KMS / AWS KMS) | The DB alone is not enough to decrypt anything |

Repo layout (proposed):

```
apps/
  server/        API, worker gateway, scheduler, notifier
  web/           PWA
  fleetd/        worker daemon + executors
packages/
  contracts/     zod schemas: REST DTOs, WS envelope, TaskSpec, RunEvent
  executor-sdk/  Executor port + conformance test suite
  policy/        policy evaluation shared by server (advisory) and fleetd (enforcing)
docs/
```

## 1.4 Key flows

### A. Worker enrollment
1. An admin clicks **Add machine** in the PWA. The server creates a single-use
   enrollment code (expires in 15 minutes, bound to the tenant) and shows a
   one-liner: `fleetd enroll --server https://fleet.example --code XXXX-XXXX`.
2. `fleetd` generates an **Ed25519 identity keypair** locally (private key kept
   with 0600 permissions, or in the OS keychain when available) and posts
   `{code, publicKey, hostFacts}`.
3. The server checks the code, creates the `Worker` (status `pending_approval`
   or `active` depending on tenant policy) and returns `workerId`.
4. From then on, every connection authenticates by signing a server nonce. No
   bearer secret is stored on the worker.

### B. Run a task (single worker)
1. The PWA calls `POST /tasks` with a `TaskSpec`.
2. The API validates the spec, evaluates **server policy** (does it need
   approval?), writes `Task` and `Run(status=queued|pending_approval)` and
   writes an audit entry.
3. The scheduler picks a worker that is online, matches the selector, has the
   executor and account bound, and has a free slot. It sends `run.offer` with a
   lease (TTL 60 s, renewed by the worker's heartbeats).
4. `fleetd` evaluates its **local policy**. On a pass it sends `run.accept`; on
   a fail it sends `run.reject{reason}`. The run then moves to `running`.
5. The executor starts the work (for example `orca worktree create … --agent
   claude --prompt …`). `fleetd` streams `run.event` (status, output chunks,
   approval requests), redacted and sequence-numbered.
6. The API persists the events and fans them out over SSE. The notifier pushes
   on `succeeded`, `failed` or `awaiting_approval`.
7. A terminal `run.result` carries a summary, exit status, usage if known, and
   artifact references.

### C. Approval
Approvals can be required **before dispatch** (server or tenant policy), or
**mid-run** when the executor or agent asks (for example "push to remote?").
Either way an `Approval` row is created and pushed to approvers. The decision
is sent to the worker as `approval.decision`. Phase 3 adds a passkey signature
on high-risk decisions, which the worker verifies itself (see security.md §3.4).

### D. Multi-worker fan-out (M5)
A `TaskGroup` expands into N `Task`s, either one per matched worker or one per
input item. Each task is scheduled independently. The group aggregates status
and can declare `failFast` or `bestEffort`.

## 1.5 Architectural decisions (ADR summary)

| ID | Decision | Alternatives rejected | Reason |
|----|----------|-----------------------|--------|
| ADR-1 | Outbound WSS from worker | Inbound SSH / Orca pairing / Tailscale required | Works behind NAT; one auth model; no listening attack surface on workers |
| ADR-2 | Postgres as queue | Redis/NATS/Temporal | Fewer moving parts; transactional with state; enough for <100 workers |
| ADR-3 | Device custody for subscription credentials | Central vault for everything | ToS compliance plus blast-radius reduction (see security.md §3) |
| ADR-4 | AI Fleet owns task state; executors are stateless adapters | Use Orca orchestration Runs as the source of truth | Avoids lock-in; one state machine across executors |
| ADR-5 | Declarative task kinds; no arbitrary remote shell by default | Remote shell as the base primitive | A remote shell turns any server bug into RCE everywhere |
| ADR-6 | SSE for browser real-time | WebSocket to the browser | Simpler, proxy-friendly, one-way is enough; commands go over REST |
| ADR-7 | Multi-tenant schema plus RLS from M0 | Add tenancy later | Retrofitting tenancy is the single most expensive migration |
| ADR-8 | Google OIDC with `openid email profile` scopes only | Requesting Drive or Gmail scopes | Avoids Google app verification; login is all we need |
