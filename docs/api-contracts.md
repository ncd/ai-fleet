# 4. API Contracts

Conventions (all surfaces):
- JSON, camelCase. IDs are UUIDv7 strings. Timestamps are RFC 3339 UTC.
- Errors use RFC 9457 `application/problem+json`, with a stable `code` field
  (e.g. `worker_offline`, `policy_denied`, `account_scope_violation`).
- `Idempotency-Key` header on every creating `POST`; replays within 24 h return
  the original response.
- Cursor pagination: `?limit=50&cursor=…` returns `{ items, nextCursor }`.
- The tenant comes from the path: `/api/v1/t/{tenantSlug}/…`. Global routes
  (`/me`, `/tenants`) live outside it.
- Schemas are defined once in `packages/contracts` (zod), and OpenAPI is
  generated from them.

## 1. Browser ↔ control plane (REST + SSE)

### Auth & identity
| Method | Path | Notes |
|--------|------|-------|
| GET | `/auth/google/start` | OIDC auth-code + PKCE; `state` and `nonce` stored server-side |
| GET | `/auth/google/callback` | Verify the ID token (`iss`, `aud`, `nonce`, `email_verified`), upsert the User by `google_sub`, create the session |
| POST | `/auth/logout` | |
| GET | `/api/v1/me` | `{ user, memberships: [{tenant, role}] }` |
| GET/POST | `/api/v1/tenants` | Create a tenant (the creator becomes owner) |
| GET/POST/PATCH/DELETE | `/api/v1/t/{t}/members`, `/invites` | owner/admin |

MVP sign-up is invite-only. An env allowlist (`ALLOWED_EMAILS`) bootstraps the
first owner.

### Workers
| Method | Path | Body / Response |
|--------|------|-----------------|
| POST | `/t/{t}/enrollment-codes` | → `{ code, expiresAt, command }` (the code is shown once) |
| GET | `/t/{t}/workers` | `?status=&label=` → `Worker[]` with `connectionState`, `capabilities`, `runningRuns` |
| GET | `/t/{t}/workers/{id}` | Worker plus capabilities, bindings, recent runs, metrics |
| PATCH | `/t/{t}/workers/{id}` | `{ name?, labels?, maxConcurrency?, status?: "active"|"draining" }` |
| POST | `/t/{t}/workers/{id}/approve` | For `pending_approval` |
| POST | `/t/{t}/workers/{id}/revoke` | Terminal. Closes the socket and marks running runs `lost` |
| POST | `/t/{t}/workers/{id}/commands` | `{ type: "probe"|"update_fleetd"|"drain"|"restart_executor"|"orca.status" }` → `Command` (runs as a Task of kind `system.command`) |

### Provider accounts
| Method | Path | Notes |
|--------|------|-------|
| GET | `/t/{t}/provider-accounts` | Includes bindings and health. Never secrets |
| POST | `/t/{t}/provider-accounts` | `{ provider, kind, custody, scope, label }`. `custody=vault` also accepts `{ secret }` (Phase 2, write-only) |
| POST | `/t/{t}/provider-accounts/{id}/bindings` | `{ workerId, executor, localRef }`. Usually created automatically from worker discovery |
| POST | `/t/{t}/provider-accounts/{id}/verify` | Asks the bound workers to probe (`orca account list`, CLI auth status) |
| POST | `/t/{t}/provider-accounts/{id}/rotate` | Phase 2, vault only |
| DELETE | `/t/{t}/provider-accounts/{id}` | Removes metadata. A device-custody login is **not** touched; the UI tells the user to log out on the device |

Device discovery is the normal path: a worker probe reports, for example, "Orca
on `desktop` has claude accounts `a1 (me@…)`, `system`". The UI offers "Track
this account", which creates the ProviderAccount and the AccountBinding.

### Tasks & runs
| Method | Path | Notes |
|--------|------|-------|
| POST | `/t/{t}/tasks` | Body `TaskSpec` (domain-model §2.5) → `{ task, run }`. Server policy may return the run in status `pending_approval` |
| POST | `/t/{t}/task-groups` | `{ title, strategy, failureMode, spec, targets: { workerIds? , selector? , items? } }` (M5) |
| GET | `/t/{t}/tasks` | Filters: `status`, `workerId`, `createdBy`, `groupId`, `q` |
| GET | `/t/{t}/tasks/{id}` | Task plus runs plus pending approvals |
| POST | `/t/{t}/tasks/{id}/cancel` | Cancels the active run (best effort on the worker) |
| POST | `/t/{t}/tasks/{id}/retry` | Creates a new Run (`attempt+1`), optionally with new placement |
| POST | `/t/{t}/runs/{id}/messages` | `{ text }`, a follow-up to a running `agent.session` (maps to `orca agent send`) |
| GET | `/t/{t}/runs/{id}/events` | `?afterSeq=` for backfill; `RunEvent[]` |
| GET | `/t/{t}/runs/{id}/artifacts` | Signed download URLs |

### Approvals, notifications, audit, admin
| Method | Path | Notes |
|--------|------|-------|
| GET | `/t/{t}/approvals` | `?status=pending` |
| POST | `/t/{t}/approvals/{id}/decision` | `{ decision: "approve"|"deny", comment?, assertion? }` (`assertion` = WebAuthn, Phase 3) |
| POST/DELETE | `/api/v1/push-subscriptions` | Web Push subscription from the service worker |
| GET/PATCH | `/api/v1/notification-preferences` | |
| GET | `/t/{t}/audit-events` | `?actor=&action=&target=&from=&to=`; owner/admin |
| GET | `/api/v1/admin/overview` | platform_admin: tenants, worker counts, versions, error rates — metadata only |
| POST | `/api/v1/admin/break-glass` | `{ tenantId, reason, durationMin }` (Phase 3) |

### Real-time: SSE
`GET /api/v1/t/{t}/stream?topics=workers,runs:{id},approvals` with
`Last-Event-ID` resume.

```
event: run.event
id: 01JF…:42
data: {"runId":"…","seq":42,"type":"output","payload":{"text":"…"}}

event: worker.presence
data: {"workerId":"…","connectionState":"offline","lastSeenAt":"…"}

event: approval.created
data: {"approvalId":"…","subject":{"type":"task","id":"…"},"reason":"policy:repo-write"}
```

## 2. Worker ↔ control plane (fleetd protocol v1)

### Enrollment (HTTPS, one-time)
```
POST /worker/v1/enroll
{ "code": "XXXX-XXXX", "publicKey": "ed25519:…", "encPublicKey": "x25519:…",
  "host": { "hostname": "desktop", "os": "darwin", "arch": "arm64", "fleetdVersion": "0.1.0" } }
→ 201 { "workerId": "…", "tenantId": "…", "status": "active|pending_approval",
        "gatewayUrl": "wss://fleet.example/worker/v1/connect" }
```

### Connection & auth (WSS)
```
C→S  (connect)  wss://…/worker/v1/connect   header: X-Worker-Id
S→C  { "t":"auth.challenge", "nonce":"b64", "serverTime":"…" }
C→S  { "t":"auth.response",  "sig":"b64(ed25519(nonce||workerId||serverTime))", "fleetdVersion":"…" }
S→C  { "t":"auth.ok", "sessionTtlSec":900, "protocol":1 }
```

### Envelope
```jsonc
{ "t": "run.event",          // message type
  "id": "msg-uuid",          // for ack / dedupe
  "ts": "2026-12-21T10:00:00Z",
  "body": { … } }
```
Delivery is at-least-once with `ack {id}`. Both sides dedupe by `id` (worker
side) and by `(runId, seq)` (server side).

### Message types
| Dir | Type | Body (key fields) |
|-----|------|-------------------|
| C→S | `hello` | `{ capabilities, policyDigest, runningRuns:[runId…] }` (sent after every reconnect so the server can reconcile) |
| C→S | `heartbeat` | `{ load, memFree, slotsFree, leases:[runId…] }` every 15 s; renews the leases |
| C→S | `capabilities` | Full probe result (executors, agents, accounts discovered) |
| S→C | `run.offer` | `{ runId, spec, providerAccountRef?, leaseTtlSec, sealedSecrets? }` |
| C→S | `run.accept` / `run.reject` | `{ runId }` / `{ runId, reason }` |
| C→S | `run.event` | `{ runId, seq, type, payload }` |
| C→S | `run.result` | `{ runId, status, exit, summary, usage?, artifacts?[], externalRefs }` |
| S→C | `run.cancel` | `{ runId, reason }` |
| S→C | `run.message` | `{ runId, text }` (follow-up into a session) |
| C→S | `approval.request` | `{ runId, stepId, reason, details }` (the agent wants permission) |
| S→C | `approval.decision` | `{ runId, stepId, decision, approverId, signature? }` |
| S→C | `command` | `{ commandId, type }` for system commands (also policy-checked) |
| S→C | `worker.revoked` | Close; fleetd wipes its session and stops |

Reconnect: exponential backoff (1 s → 60 s, jitter). Runs keep running locally
while disconnected, and events are buffered on disk (bounded, 50 MB) and
replayed by `seq`. If the server sees that a lease expired during the
disconnect, it marks the run `lost`. On `hello`, a run the worker reports as
still running is **re-attached** (`lost → running`) rather than duplicated.

## 3. Versioning
- REST: `/api/v1`. Additive changes only within v1.
- Worker protocol: `protocol` integer in `auth.ok`. The server supports N and
  N-1. A fleetd that is too old gets `upgrade_required`, and a
  `system.command:update_fleetd` is offered.

## 4. Executor port (inside fleetd)

```ts
// packages/executor-sdk
export interface Executor {
  readonly type: "orca" | "cli" | "api" | string;

  /** Cheap, side-effect-free discovery. Called at startup and on `probe`. */
  probe(): Promise<ExecutorProbe>; // { available, version, agents[], accounts[], health }

  /** Validate spec against what this executor can do on this host. No side effects. */
  plan(spec: TaskSpec, ctx: RunContext): Promise<ExecutionPlan | Rejection>;

  /** Start work. Must be resumable: returns refs persisted by fleetd. */
  start(plan: ExecutionPlan, ctx: RunContext): Promise<ExecutionHandle>; // { externalRefs }

  /** Re-attach after fleetd restart using persisted externalRefs. */
  attach(refs: ExternalRefs, ctx: RunContext): Promise<ExecutionHandle>;

  /** Normalized event stream (status/output/tool/approval_request/usage). */
  events(h: ExecutionHandle): AsyncIterable<ExecutorEvent>;

  send(h: ExecutionHandle, text: string): Promise<void>;         // optional capability
  resolveApproval(h: ExecutionHandle, stepId: string, ok: boolean): Promise<void>; // optional
  cancel(h: ExecutionHandle, reason: string): Promise<void>;
}

export interface RunContext {
  runId: string;
  workspaceRoot: string;        // resolved + allowlisted by fleetd, not by executor
  env: Record<string, string>;  // scrubbed; may include in-memory vault secrets
  account?: { localRef: string };
  signal: AbortSignal;
  log: (e: ExecutorEvent) => void;
}
```

The `executor-sdk` package ships a **conformance test suite** (start → events
→ result, cancel, attach after restart, reject on unsupported agent). Every
executor, including `FakeExecutor`, must pass it. This keeps "no vendor
lock-in" a tested property instead of a promise.
