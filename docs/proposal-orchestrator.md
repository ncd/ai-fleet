# 15. Proposal — CLI-based AI Orchestrator, capability-based execution, Mode B out of scope

Date: 2026-12-21. Status: **revision 3 — approved; O0–O7 implemented and approved on `feat/interaction-prototype` (see 15.8 and 15.11–15.15). G1 is prepared and validated by a dry run; **the real run waits for owner approval.**
Branch: `feat/interaction-prototype` (head `b8277a9`). Nothing is merged to `main`, and nothing will be.

## 15.00 Owner decisions on revision 2 (approved with changes)

| # | Decision | Effect on the design |
|---|---|---|
| 1 | The Job is the first authorization scope for orchestration. Tenant isolation stays independent of it. No Project entity yet | Every job/task/artifact query filters by `tenant_id` **and** by job. Neither check replaces the other |
| 2 | One built-in `local` account per tenant: no provider credentials, no AI quota, execution tasks only, **never** eligible for reasoning tasks. Negative scheduler tests | 15.10 I5 lists the enforcement points. The provider `local` is reserved, so `account_register` refuses it |
| 3 | Artifacts are transferred only from Hub storage: 256 KB per file, 4 MB and 100 files per task. Authorization is checked again when inputs are resolved **and** when a download is served. **An artifact ID is never a bearer credential** | 15.6 and 15.10 I4 |
| 4 | Add `npm run test:ext` as a **separate CI job**. The default suite covers only Mode A and current features; extension tests stay simulated (no real API credits) | Mode B tests move to `test/ext/`; the default glob is `test/*.test.ts`. O0 adds the CI job |

## 15.0 Review decisions (revision 1 → 2)

| # | Owner decision | Where it is addressed |
|---|---|---|
| 1 | `FLEET_EXT_HUB_API`, default false. Disable Mode B safely, keep its code, gate its tests | 15.3, O0 |
| 2 | Logical work goes in a separate **`tasks`** entity. `sessions` stay execution attempts. A task can have several sessions. `blocked` is a task status. JSON dependencies are fine | 15.5 |
| 3 | Milestones O0, O1, O2a, O2b | 15.8 |
| 4 | Strict artifact transfer: tenant/project authorization, workspace confinement, size limits, SHA-256 at source and destination | 15.6 |
| 5 | Orchestrator tokens are job-scoped and least-privilege. Owner tokens and provider credentials never reach an AI session | 15.7 |
| 6 | Keep V3 behaviour and tests. Validate with real non-AI processes. No real Claude CLI, quota or API billing | 15.8 |

## 15.1 Direction
- **Mode B is out of scope.** No Hub-owned API keys, gateway or API credits. The code stays, dormant.
- **Mode A only.** Each AI CLI logs in locally on its node with the owner's subscription.
- **The AI Orchestrator is an existing AI CLI.** The MVP uses Claude Code with the owner's subscription; Codex can follow later. AI Fleet ships no LLM and no planner.
- **AI Fleet provides** the Hub, a headless Native Agent and the Fleet MCP Server.
- **Execution is capability-based.** Nodes without AI still run scripts, builds, tests, Docker, database and deploy work.

## 15.2 What can be reused
This is unchanged from revision 1. In short:
- **Hub:** registry, enrollment and heartbeat; the scheduler (eligibility, capacity, pin, reject-and-reschedule); the session lifecycle; events and long-poll; artifacts, already SHA-256 checked when the Hub receives them; instructions; node history; quota per account; login verification.
- **Agent:** V3 durability, the Claude Code driver (mode A), the script-runner driver, node MCP.
- **Other:** the Docker node, the live PWA, 96 tests and the Docker end-to-end tests.

The new work sits **on top of** sessions: a task creates sessions, and every placement, pause and recovery rule from V3/R is reused as is.

## 15.3 Mode B is disabled, not deleted (O0)

| Behaviour when `FLEET_EXT_HUB_API` is not `1` | Mechanism |
|---|---|
| `account_register {mode:'hub_api'}` is rejected with `extension_disabled` | check in `registerAccount` |
| `/gateway/*` returns 404 and is never routed. Gateway tokens are never minted or accepted | check in the router and in `startSession` |
| Existing `hub_api` accounts or sessions in a database are not scheduled. They wait with the reason `hub_api extension disabled` | filter in `eligibleNodes`/`explainWait` |
| The agent advertises `modes: ['node_subscription']` only, unless the agent config opts in | agent config |
| The LIVE PWA hides API-account and budget UI | `/app/config.json` gets `extensions: []` |
| Mode B tests live in `test/ext/` and run only with `npm run test:ext`, which sets `FLEET_EXT_HUB_API=1`. The default suite (`test/*.test.ts`) never includes them, and `Fleet.create({mode:'hub_api'})` throws unless the flag is set. Because they are simulated, they cost nothing | file layout + harness guard |

Nothing is deleted: `secrets.ts`, the gateway, budgets/prices, the fake-claude Docker target and the docs all stay. CI runs the default suite in one job and `npm run test:ext` in a **separate job** (approved). Both are simulated, so they use no API credits.

## 15.4 Capability registry (O1)

### Node → Hub: `hello.capabilities`
The existing fields are kept, so old agents still work. These fields are new:
```ts
interface NodeCapabilities {
  agents: string[]; modes: ExecutionMode[]; localAccounts: {...}[]; maxConcurrency: number; // existing
  tools?: { name: string; version: string | null }[];   // probed: `<cmd> --version`, argv only, 3 s timeout
  resources?: { os: string; arch: string; cpus: number; memMb: number; labels: Record<string, string> };
  permissions?: { commands: string[]; workspaceRoots: number; network: 'unrestricted' | 'none' | 'unknown' };
}
```
- **Tools:** the agent probes only the commands that its local policy already allows for script-runner. It never probes arbitrary binaries. Results are re-probed every 10 minutes, together with the login probe. Each version string is capped at 64 characters.
- **Labels:** come from agent config, for example `{ "docker": "true", "env": "lab" }`. At most 20 labels, each `[a-z0-9_.-]{1,32}`.
- **Path privacy:** `permissions.workspaceRoots` is a count only. Paths are never sent.
- **Hub side:** `sanitizeCaps` validates and caps every field. The capabilities are stored in the existing `nodes.capabilities` JSON column. **No schema change.**

### AI availability
AI availability is **computed by the Hub, not stored**. For each node it is the set of `(driver, account)` pairs where all of these hold:
- the node advertises the driver;
- the account is bound to the node;
- `login.eligible` is true;
- the account is not quota-blocked.

### MCP: `fleet_capabilities {nodeId?}`
```jsonc
[{ "nodeId": "...", "name": "mac", "online": true, "load": 1, "maxConcurrency": 2,
   "drivers": ["claude-code", "script-runner"],
   "tools": [{ "name": "python3", "version": "3.12.16" }],
   "resources": { "os": "darwin", "arch": "arm64", "cpus": 12, "memMb": 16384, "labels": {} },
   "permissions": { "commands": ["python3", "npm"], "network": "unknown" },
   "ai": [{ "driver": "claude-code", "accountId": "...", "provider": "anthropic",
            "available": true, "quota": { "five_hour": 0.42 } }] }]
```
The response never contains local refs, profile paths, emails, tokens or secrets. The LIVE PWA node page shows the same data.

## 15.5 Task model (O2a + O2b)

### Entities
```
jobs   1 ── * tasks   1 ── * sessions (attempts)   1 ── * events / artifacts / instructions
```
- **Job:** the authorization boundary. It groups the tasks of one orchestration, and later it will also hold the orchestrator session and its token. Revision 1 used "project"; this design treats a job as the project scope. A real projects entity can come later. **Decision needed, see 15.9.**
- **Task:** one logical unit of work. It holds requirements, dependencies, inputs and status.
- **Session:** unchanged. It is one execution attempt on one node, and it gets one new nullable column, `task_id`. Sessions created directly through `session_create` keep `task_id = NULL` and behave exactly as today.

### Schema (additive only: two new tables and one new column)
```sql
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open','closed','cancelled')),
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS jobs_tenant ON jobs (tenant_id, status);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id),
  key TEXT,                                   -- optional orchestrator-chosen name, unique in the job
  title TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('execution','reasoning')),
  spec TEXT NOT NULL,                         -- JSON: { agent, prompt, workspace?, interactive? }
  requires TEXT NOT NULL DEFAULT '{}',        -- JSON: TaskRequires
  depends_on TEXT NOT NULL DEFAULT '[]',      -- JSON: task ids (resolved from ids or keys at create time)
  inputs TEXT NOT NULL DEFAULT '[]',          -- JSON: TaskInput[]
  node_id TEXT, account_id TEXT,              -- optional pin / AI account choice
  status TEXT NOT NULL CHECK (status IN ('blocked','queued','running','completed','failed','cancelled')),
  wait_reason TEXT,                           -- why queued/blocked, e.g. "no AI-capable node"
  current_session_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 1,
  summary TEXT, error TEXT,
  created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER,
  UNIQUE (job_id, key));
CREATE INDEX IF NOT EXISTS tasks_job ON tasks (job_id, status);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks (tenant_id, status);

-- migrate(): ensureColumn('sessions', 'task_id', 'TEXT') + index sessions_task ON sessions (task_id)
```
- Both tables are created with `CREATE TABLE IF NOT EXISTS`, and the column is added with the existing `ensureColumn`. No table rebuilds and no destructive migration.
- The `CHECK` constraint for the `job` token kind (15.7) is the only rebuild. It belongs to O3, not to this milestone.

### Types
```ts
interface TaskRequires {
  drivers?: string[];                   // default: execution → ['script-runner'], reasoning → ['claude-code']
  tools?: string[];                     // "python3", "python3>=3.10" (dotted numeric compare)
  labels?: Record<string, string>;      // exact match
  os?: string; arch?: string;
}
interface TaskInput {
  fromTask: string;                     // task id or key in the SAME job; must also be in dependsOn
  paths?: string[];                     // exact relative paths or "dir/" prefixes; default: all artifacts
  as?: string;                          // destination dir, default "inputs/<key or id>"
}
```

### Task status (separate from session state)
```
blocked ──deps completed──▶ queued ──session running──▶ running ──▶ completed
   │                          │                           │
   └──dep failed/cancelled────┴──▶ cancelled              └──▶ failed (attempts exhausted) / cancelled
```
- **`blocked`:** at least one dependency has not completed. Sessions never become `blocked`.
- **`queued`:** dependencies are met and the current session is queued or assigned. `wait_reason` explains why it is not placed yet, for example `no online node with python3>=3.10` or `no AI-capable node`.
- **`running`:** the current session is running, paused, resuming, disconnected or awaiting_input. The session state stays visible in `task_get`.
- **Terminal states:**
  - a completed session sets the task to `completed`, with its summary and artifacts;
  - a failed or lost session sets the task to `failed`, unless `attempts < max_attempts`, in which case a new session is created. The default `max_attempts` is 1, which keeps today's rule of no automatic retry after running;
  - `task_retry` creates another attempt explicitly.

### Dispatch (reuses the session scheduler)
1. When a task becomes `queued`, the Hub creates **one session**:
   - `task_id`, `pin_node_id = task.node_id`, and a spec that carries `requires` and the resolved inputs;
   - `account_id` comes from the task kind:
     - `reasoning`: the task's `accountId`, or else the first tenant account whose provider fits the driver and that has at least one AI-available node;
     - `execution`: the tenant's built-in **`local` execution account**, created once per tenant with provider `local`. It never needs a binding or a login. This replaces the `addLocalRunnerAccount` test helper.
2. `eligibleNodes` gets one more filter, `satisfies(node.capabilities, task.requires)`. Pin, capacity, local-policy rejection with reschedule, login eligibility and quota are all unchanged.
3. **No-AI rule:** a `reasoning` task with no AI-available node stays `queued` with `no AI-capable node`. Execution tasks don't depend on AI accounts, so they keep running. This works at O2a without any extra code path.

### Dependencies and failure propagation (O2b)
- `dependsOn` may only reference tasks that already exist in the same job, so the graph is acyclic by construction.
- Limits:
  - 20 dependencies per task;
  - 200 tasks per job;
  - inputs must be listed in `dependsOn`.
- When a task completes, its dependents are re-evaluated. A dependent becomes `queued` once **all** of its dependencies have completed.
- When a task ends `failed` or `cancelled`, every dependent, transitively, becomes `cancelled` with `error = "dependency <key|id> failed"` and one audit entry. A dependent that is already running is cancelled through the existing session cancel path.
- Retrying a failed task does not bring back dependents that were already cancelled. The orchestrator creates new tasks instead. This keeps the rules simple and deterministic.

## 15.6 Cross-node artifact transfer (O2b)

**Flow:**
1. Task A completes on node X. Its artifacts are already in the Hub, and the content was checked against its SHA-256 when it arrived.
2. Task B becomes `queued`. The Hub resolves B's inputs into a fixed list of `{ artifactId, path, size, sha256 }` and stores it in the session spec (`spec.inputs`).
3. Node Y receives `start` and stages the inputs **before** starting the driver:
   - it fetches each file with `GET /node/v1/artifacts/:id?sessionId=…`;
   - it writes the file into the workspace;
   - then it starts the driver.

**Validation:**

| Check | Where |
|---|---|
| **Tenant/job authorization:** the request uses a node token; the session is assigned to *this* node and is active; the artifact id is in *that session's* resolved `spec.inputs`; the artifact's task belongs to the same tenant and job as the requesting task. Any mismatch returns 404, which reveals nothing | Hub `GET /node/v1/artifacts/:id` |
| **Source SHA-256:** the producing node hashes the file; the Hub re-hashes the content on ingest (existing) and **again before serving it**. On a mismatch the Hub serves nothing and audits `artifact.corrupt` | node + Hub |
| **Destination SHA-256:** the node hashes the downloaded bytes before writing, and re-hashes the written file. On a mismatch it deletes the file and the session fails with `input_integrity` | agent |
| **Workspace confinement:** the destination is `<workspace>/<as>/<path>`. `as` and `path` are relative, contain no `..`, no NUL and no leading `/`, and are under 512 characters. The resolved real path must stay inside the workspace. Every existing path component is `lstat`-checked so there are **no symlinks**. Files are written with `O_EXCL` (`wx`) and mode 0600 | agent |
| **Idempotent recovery:** if the target exists with the same SHA-256 it is skipped. If it exists with a different hash it is an error, never an overwrite. The V3 checkpoint records that staging is done | agent |
| **Size limits:** each file must be at most 256 KB, the current limit for content stored in the Hub. Each task may receive at most 4 MB and 100 files in total. Artifacts that were reported as metadata only, because they were too large, **cannot be transferred**; `task_create` or dispatch fails with `input_not_transferable` | Hub at resolve time + agent |
| **Audit:** `artifact.transfer` is written with the task, artifact, source node and destination node | Hub |

Large and streaming transfers, node-to-node copies, and an object store are out of scope. They need a separate design.

## 15.7 Fleet MCP API and job-scoped tokens

### Tools added in O1 and O2
In O1/O2 these tools are callable with the owner token. In O3 the same tools also accept a job token.

| Tool | Args → Result |
|---|---|
| `fleet_capabilities` | `{nodeId?}` → list as in 15.4 |
| `job_create` | `{title}` → `{jobId}` |
| `job_get` / `job_list` | `{jobId}` / `{status?}` → job with task counts by status |
| `job_cancel` | `{jobId}` → cancels every non-terminal task in the job |
| `task_create` | `{jobId, key?, title, kind, spec:{agent?, prompt, workspace?, interactive?}, requires?, dependsOn?, inputs?, nodeId?, accountId?, maxAttempts?}` → `{taskId, status}` |
| `task_get` | `{taskId}` → task + current session state + attempts + wait_reason |
| `task_list` | `{jobId, status?}` → tasks |
| `task_wait` | `{taskIds, mode:'any'\|'all', timeoutMs ≤ 30 000}` → `{done:[…], pending:[…]}`. This is a long-poll on task changes, using the same mechanism as `session_events` |
| `task_result` | `{taskId}` → `{status, summary, error, attempts, artifacts:[{id, path, size, sha256}]}`. Content is not included; use `session_artifacts` |
| `task_send` | `{taskId, text}` → forwards to the current session (`session_send`) |
| `task_cancel` | `{taskId}` → cancels the session and propagates to dependents |
| `task_retry` | `{taskId}` → new attempt if the task is `failed`, its dependencies are still completed and its job is open |

**Rules for every tool:**
- each tool filters by `tenant_id` and checks job membership;
- errors use the existing `ToolError` codes: `not_found`, `invalid_spec`, `forbidden`, `limit_exceeded`, `input_not_transferable`, `extension_disabled`;
- the existing `session_*` tools stay unchanged for the owner and the PWA.

### Node API added in O2b
- `GET /node/v1/artifacts/:id?sessionId=` returns raw bytes with `x-fleet-sha256` and `content-length`. Validation is described in 15.6.

### Job-scoped orchestrator tokens (built in O3)

As built:
- Tokens use kind `job` and the prefix `fjb_`. Only the hash is stored.
- The `tokens` table is rebuilt once to allow the new kind. The rebuild is idempotent and copies every row.
- `Hub.issueJobToken(jobId, { maxTasks, allowedNodeIds, allowedAccountIds, ttlMs })` is internal: no MCP tool mints a token. The default TTL is 12 h and the maximum is 7 d.
- The toolset is `JOB_TOKEN_TOOLS`: `fleet_capabilities`, `job_get`, `task_create/get/list/wait/result/artifact/send/cancel/retry`. Every other tool is invisible to a job token and cannot be called.
- The job scope is enforced where jobs and tasks are looked up (`jobFor` and `taskFor`). Any other job returns `not_found`.
- The grant travels with each task as Hub-set `requires.nodeIds` and `requires.accountIds`, so placement enforces it. A caller cannot set these fields.
- A job token cannot force a retry.
- Actions are audited as `job:<id>`.
- New owner tools: `job_close` (closes the job and revokes its tokens) and `task_artifact`.

The original design follows.
- **Token:** a new token kind `job`. `subject_id` is the job id; `scope` is a JSON grant `{ tools, maxTasks, allowedNodeIds?, allowedAccountIds?, expiresAt }`. It expires when the job closes or is cancelled. Adding the kind requires a `tokens` table rebuild migration because of the `CHECK` constraint; this needs approval in O3.
- **Allowed tools:** `fleet_capabilities`, `task_*` within its job, `approval_request/wait` and `report_publish` (O5), and `orchestrator_checkpoint` (O6). It can never reach account, enrollment, node-admin or `session_*` tools, other jobs, or other tenants.
- **Delivery:** the Hub mints the token when it starts the orchestrator session. It is delivered only inside that session's `--mcp-config`, a file with mode 0600 in the session's state directory that is deleted when the session ends. The token is never written to events, logs, checkpoints or prompts, and it is redacted by the existing redactor.
- **No credential exposure:** owner tokens and node tokens never enter an AI session. Provider credentials (subscription login, API keys) never leave the node's CLI profile. The Hub does not have them in mode A, and mode B stays disabled.
- **Revocation:** handover (O6) revokes the old orchestrator's token before minting one for the new orchestrator.

## 15.8 Backlog and acceptance criteria

| ID | Milestone | Status |
|---|---|---|
| **O0** | Disable Mode B (flag, gated tests) | done |
| **O1** | Capability registry | done |
| **O2a** | Jobs/tasks, capability-based dispatch, no-AI rule | done |
| **O2b** | Dependencies, failure propagation, cross-node artifact transfer | done |
| **O3** | Job tokens (migration) + Fleet MCP for the orchestrator | done |
| **O4** | Orchestrator bootstrap, validated with a fake orchestrator CLI | done |
| **O5** | Approvals + reports | done |
| **O6** | Handover + reasoning pause | done |
| **O7** | LIVE PWA task tree | done (the real-AI demo is G1) |
| G1 | Real Claude orchestration run | **done — attempt 2 PASS 13/13 (accepted)** |
| O8 | Git workspaces + Orchestrate in the PWA — **plan only**, see `docs/plan-o8-git-workspaces.md` | after review |

Each milestone gets one commit (or a few small ones). For every milestone:
- typecheck and the full default suite stay green;
- the V3 durability tests are unchanged and pass;
- validation uses real non-AI processes: python3 through script-runner, and the Docker node when `npm run test:docker` is opted in;
- **no real Claude CLI, no quota, no API billing.**

**O0 — Mode B disabled**
1. With the flag off:
   - `account_register` for `hub_api` returns `extension_disabled`;
   - `/gateway/*` returns 404;
   - an existing `hub_api` session waits with the reason `hub_api extension disabled`;
   - no gateway token is minted.
2. With `FLEET_EXT_HUB_API=1`, the gated Mode B tests pass unchanged (`npm run test:ext`).
3. The default suite contains no Mode B tests. No source file of the reusable code is deleted.

**O1 — Capability registry**
1. A real agent reports `tools` (python3 with its version, only allowed commands), `resources` and `permissions`, and the Hub sanitizes them. An agent that sends the old capability shape still works.
2. `fleet_capabilities` returns drivers, tools, resources, permissions, load and computed `ai[]`. A node without AI accounts shows `ai: []` and is still listed.
3. No local refs, paths, emails or tokens appear in the output (tested).
4. The LIVE PWA node page shows tools, labels and AI availability.

**O2a — Tasks and capability-based dispatch**
1. `job_create` and `task_create` create a task. Its session has `task_id` set, and task status follows the session: queued → running → completed, with summary and artifacts available through `task_result`.
2. A task requiring `python3>=3.10` is placed only on a matching node. A task requiring a missing tool or label stays `queued` with a clear `wait_reason`, and is placed as soon as a matching node comes online.
3. The pin (`nodeId`), capacity and local-policy rejection behave exactly as they do for plain sessions.
4. Execution tasks need no account binding or login (built-in `local` account).
5. With no AI-available node, a `reasoning` task stays `queued` (`no AI-capable node`) while independent `execution` tasks complete.
6. `task_wait` (any/all) returns within the timeout and wakes up on change. `task_cancel` and `task_retry` work. `max_attempts` is respected, and there is no implicit retry.
7. A session failing on a crash/SIGKILL recovers through V3 within the same attempt; it does not count as a new attempt.
8. Tenant isolation: another tenant's owner gets `not_found` for every job and task tool.

**O2b — Dependencies and cross-node artifacts**
1. B (`dependsOn: [A]`) is `blocked` until A completes, then it runs.
2. If A fails, B and its transitive dependents become `cancelled` with `dependency A failed`. Already-completed tasks are untouched.
3. A runs on the Docker node and writes `out/data.json`. B runs on the Mac node and reads `inputs/A/out/data.json`. The bytes are identical, with the SHA-256 checked by the Hub when serving and by the node after download and after writing.
4. **Negative tests**, each rejected and audited:
   - an artifact from another job or tenant;
   - a fetch by a node that does not own the session;
   - an artifact id outside `spec.inputs`;
   - tampered Hub content (served nothing);
   - a destination `as`/`path` containing `..` or an absolute path;
   - a symlinked destination directory planted in the workspace;
   - an existing file with a different hash;
   - an input above the per-file or per-task size limit;
   - a metadata-only (non-inline) artifact (`input_not_transferable`).
5. If the agent is killed during staging, it recovers without duplicate or partial files (V3 checkpoint).
6. Demo extension (`npm run demo:live`): a two-task job across the Docker and Mac nodes, visible through the live API.

## 15.9 Decisions (resolved in revision 3, see 15.00)
1. The Job is the authorization scope, and tenant isolation is checked independently.
2. There is one built-in `local` account per tenant, used only for execution tasks.
3. Only artifacts stored in the Hub are transferred: 256 KB per file, 4 MB and 100 files per task. Authorization is checked again when inputs are resolved and when a download is served.
4. `test:ext` runs as a separate CI job, and the default suite holds no extension tests.

## 15.10 Invariants checked before implementation

Each invariant below lists the mechanism that enforces it and the test that proves it.

**I1. Task and session status stay consistent.**
- *Mechanism:*
  - A task's status is never set directly by tools. Only `syncTask(taskId)` writes it, and it computes the status from the task's dependencies and its **current** session.
  - `syncTask` is called in the same SQLite transaction whenever a session with `task_id` changes. That happens in one place: `updateSession`/`markTerminal`. So a task can never disagree with the attempt it points at.
- *Mapping:*

  | Current session | Task status |
  |---|---|
  | `queued`, `assigned` | `queued` |
  | `running`, `paused`, `resuming`, `disconnected`, `awaiting_input` | `running` |
  | `completed` | `completed` |
  | `failed`, `lost` | `failed`, or a new attempt if the policy allows it (I2) |
  | `cancelled` | `cancelled` |

- *Terminal tasks are final.* After the task is terminal, a late `completed` on a `lost` attempt is recorded on the session but **does not revive the task**, because its dependents may already have been cancelled.
- *Test:* after every scenario, an invariant check walks all tasks and asserts that `status == derive(current session, deps)`.

**I2. The same task never runs twice at the same time.**
- *Database guarantee:* a partial unique index allows **at most one non-terminal session per task**:
  `CREATE UNIQUE INDEX sessions_task_active ON sessions (task_id) WHERE task_id IS NOT NULL AND state NOT IN ('completed','failed','cancelled','lost')`.
  A second attempt can be created only after the previous one is terminal.
- *Partitioned nodes:* `lost` is only the Hub's inference, so the node may still be running the attempt.
  - Automatic retries (`attempts < max_attempts`) are therefore taken **only after `failed`** (the node reported that the process ended), **never after `lost`**.
  - A manual `task_retry` after a `lost` attempt is refused with `previous_attempt_unconfirmed` until the old node has reconnected and the Hub has confirmed the attempt is no longer held. Confirmation comes either from hello reconciliation (the node no longer reports the session) or from a cancelled/failed state event for that attempt.
  - The owner can override this with `force: true`, and the override is audited.
- *Tests:*
  - inserting a second active session for the same task is rejected by the index;
  - retrying a lost attempt is refused until confirmation;
  - auto-retry happens after `failed` and never after `lost`.

**I3. Failures propagate correctly.**
- *Mechanism:* when a task becomes `failed` or `cancelled`, the dependent closure (computed iteratively over `depends_on`) is cancelled in the same transaction:
  - `blocked` and `queued` dependents become `cancelled` immediately;
  - `running` dependents are cancelled through the normal session cancel. A dependent can only be running if its dependencies completed, so in practice this only happens after a `task_retry`.
  - Dependents that already completed are never touched.
- `task_retry` is allowed only when every dependency is still `completed`. It does not revive cancelled dependents.
- *Tests:* a chain A→B→C plus a sibling D (independent): A fails, so B and C are cancelled with `dependency <A> failed`, while D completes. A diamond A→{B,C}→D, where B fails: D is cancelled and C completes.

**I4. Artifacts are isolated across tenants and jobs; an artifact ID is never a bearer credential.**
- *Resolve time (Hub, when a task is queued):*
  - each input must reference a task in the **same tenant and the same job** that is also listed in `dependsOn` and has `completed`;
  - artifacts are taken only from that task's **completed attempt**;
  - limits are checked;
  - the result is a fixed list `[{artifactId, path, size, sha256}]` stored in the session spec.
- *Serve time (`GET /node/v1/artifacts/:id?sessionId=`):* the Hub checks all of the following **again**:
  - node token → node;
  - the session's tenant equals the node's tenant, the session is assigned to this node and is in a live state;
  - the artifact id is in that session's resolved `spec.inputs`;
  - the artifact row's tenant equals the session's tenant;
  - the artifact's session belongs to a task in the same job that is in the requesting task's `depends_on`;
  - the stored content still hashes to the recorded sha256.

  Knowing an artifact id grants nothing. Every failure returns the same 404 and is audited.
- *Node side:* the agent verifies the SHA-256 after download and again after writing the file, and confines writes to the workspace (no symlinks, `wx`, 0600).
- *Tests:*
  - another tenant's node and another job's task are refused;
  - a wrong session, an id outside the session's inputs, a terminal session, and a tampered blob are each refused;
  - a node of the *same* tenant that is not assigned the session is refused.

**I5. Reasoning tasks can never run on the `local` account.**
- *Enforcement points (defense in depth):*
  1. `task_create`: `kind:'reasoning'` with the local account, or with an execution-only driver, is rejected with `invalid_spec`.
  2. Dispatch: the account picker for reasoning tasks never returns a `local` account.
  3. Scheduler (`eligibleNodes`): a session on the local account is placeable only when its driver is in the Hub's `EXECUTION_DRIVERS` allowlist (`script-runner`), **and** never when its task is a reasoning task.
  4. `session_create`: using the local account directly needs the owner role and an execution driver.
  5. Agent: a `local` provider assignment is refused (`local_account_ai_driver`) unless the driver declares `kind: 'execution'`. The agent gives such sessions no model access at all: no env, no headers, no base URL.
  6. Quota and usage events reported for local-account sessions are ignored, so the local account never has quota.
- *Tests:* each point is tested negatively: reasoning `task_create` with the local account; a session forced onto the local account with `claude-code`/`scripted` is never placed; the agent refuses a forged assignment; a direct `session_create` on the local account by a member is refused.

## 15.11 As built: O4 orchestrator bootstrap

- **`orchestrate { goal, agent?, model?, accountId?, nodeId?, maxTasks?, allowedNodeIds?, allowedAccountIds? }`** (owner only) creates:
  - a job, with its grant stored on `jobs.grant`;
  - an orchestrator task: a reasoning task with key `orchestrator`, whose spec has the Hub-set field `role: 'orchestrator'` and an operating brief (`src/hub/orchestrator.ts`) built from the goal.

  The orchestrator waits like any reasoning task ("no AI-capable node"). It does not count against `maxTasks`.
- **Token delivery.** On every turn (start, resume or follow-up), the agent calls `POST /node/v1/sessions/:id/fleet-token`, authenticated with its node token.
  - The Hub issues a token only for a live orchestrator session assigned to that node, whose job is open and whose task still points at this attempt.
  - Each request revokes the session's previous token and mints a fresh job token bound to the session (`grant.sessionId`).
  - When the session stops (paused, completed, failed, cancelled or lost), its tokens are revoked.
  - Refusals return 404 and are audited.
- **On the node,** the token stays in memory and is redacted from events. The Claude Code driver writes it into the per-turn MCP config: a 0600 file in a private temp directory, never argv, deleted after the turn.
  - The config declares two servers: `fleet-node` (progress) and `fleet` (the Hub `/mcp`).
  - It sets `--strict-mcp-config` and `--allowedTools` to the progress tool plus `mcp__fleet__<JOB_TOKEN_TOOLS>`.
- **Validated with `test/fixtures/fake-orchestrator.mjs`** running under the real `ClaudeCodeDriver`. The fake CLI reads the MCP config it was given and calls the Fleet MCP with the job token. Plans:
  - `pipeline`: dependent tasks with an input transfer;
  - `forbidden`: escalation attempts, all refused;
  - `hold`: keeps the session running for the token tests.
- **Open for G1 (real CLI, needs approval).** Confirm which of Claude Code's own local tools (Bash, Edit…) the orchestrator should keep. Today only the MCP tools are pre-approved; the CLI's other tools follow its own permission defaults in `-p` mode.

## 15.12 As built: O5 approvals and reports

- **Approvals.** `approval_request { jobId, question, options[≤10]{id,label,description?}, multiSelect, allowText, taskId?, expiresInMs }` creates a pending approval (at most 20 pending per job). It can be called with a job token or by the owner.
  - `approval_wait` long-polls the decision. `approval_list` lists approvals; a job token sees only its own job's.
  - **`approval_answer` is owner-only.** Job tokens cannot see it, and members are refused. The Hub validates choice ids, the single/multi rule, and whether free text is allowed.
  - Approvals expire (7 d by default) and are cancelled when their job is closed or cancelled. Waiters are woken in both cases.
- **Reports.** `report_publish { jobId, kind: interim|final, title, body ≤64 KB, taskId? }` (at most 200 per job) and `report_list` (scoped to the job, or the whole tenant for the owner).
- **The orchestrator brief** tells the CLI to ask instead of guessing on owner decisions, and to publish interim and final reports.
- **LIVE PWA `#/inbox`.** The nav shows the number of pending questions. Each question has single- or multi-choice inputs plus an optional note; reports are expandable; answered questions are listed as history. Checked in headless Chrome against a live Hub: the answer submitted through the form reached `approval_wait`.
- **Tables:** `approvals` and `reports`, both additive.

## 15.13 As built: O6 handover and the no-AI rule

- **Checkpoints.** `orchestrator_checkpoint { jobId, state ≤16000 }` stores the orchestrator's plan state on the job, together with `goal`, in the `jobs.checkpoint` and `jobs.checkpoint_at` columns (additive). The brief asks the CLI to checkpoint after each meaningful step.
- **Handover.** When an orchestrator attempt becomes **lost** (its node is unreachable past the grace period) and handovers remain (`orchestrate { maxHandovers }`, default 2), the Hub:
  1. builds a handoff brief from the goal, the last checkpoint, every task's status and summary, and the approvals;
  2. writes the brief into the orchestrator task's spec and clears its node pin, because the pinned node is the one that failed;
  3. starts the next attempt on another AI-capable node;
  4. publishes a Hub interim report and audits `orchestrator.handover`.
- **Fencing replaces I2 for orchestrators only.** A lost orchestrator may still be running on a partitioned node. Its job token is revoked when it becomes lost (it is kept while merely `disconnected`, because the same turn may continue). Its only side-effect channel is the Fleet MCP, so a stale orchestrator can no longer act once the handover starts. When its node returns, the zombie attempt is cancelled. The test checks that the stale CLI gets 401s after the handover.
- **Not retried:** an orchestrator that fails by itself (the CLI exits with an error) is not retried blindly; the owner decides. Non-orchestrator tasks keep the I2 rule: no automatic retry after `lost`.
- **No AI node left:** the handover attempt waits ("no AI-capable node"), while execution tasks keep running and complete. It starts automatically when an AI node joins.

## 15.14 As built: O7 LIVE PWA for orchestrated jobs

- **Navigation:** Dashboard · **Jobs** · Sessions (renamed from Tasks, because these are execution attempts) · **Inbox (n)** · Nodes.
- **`#/jobs`** lists jobs with task counts and status. Its **Orchestrate** dialog asks for a goal and a task limit and calls `orchestrate`. It states that the orchestrator uses the node's subscription login and a job-scoped token, never the owner token.
- **`#/jobs/<id>`** shows:
  - the goal and the grant;
  - a notice when the orchestrator is waiting for an answer in the inbox;
  - **Participants:** tasks grouped by node, the orchestrator's node first, each with its kind (orchestrator, AI, no AI), status, wait reason, dependencies, attempts and a link to its session;
  - **Plan:** tasks in dependency order, indented by depth;
  - an **Orchestrator** card: node, attempt or handover count, wait reason ("execution tasks keep running meanwhile"), summary or error;
  - reports;
  - a **Cancel job** button.
- **Checked in headless Chrome** against a live Hub with in-process agents and the fake orchestrator. The orchestrator asked a question (the job page showed the notice), the owner answered, an execution task ran on the allowed node, and the final report appeared. No JS errors.
- **The demo where the Mac orchestrates Docker with a real AI is G1.** It uses the real Claude CLI and subscription quota, so it needs owner approval.

## 15.15 G1 preparation (owner conditions) — the real run has NOT happened

**1. Orchestrator permissions (lockdown).** `ORCHESTRATOR_LOCKDOWN_ARGS` in `src/agent/drivers/claude-code.ts` is applied to every orchestrator turn. Flags are taken from https://code.claude.com/docs/en/cli-reference and were not probed on the CLI.

| Flag | Effect |
|---|---|
| `--tools ""` | Removes **every built-in tool** from the model's context: Bash, Read, Write, Edit, Glob, Grep, WebFetch, WebSearch, Agent and others. `dontAsk` alone would still allow file reads and read-only Bash. |
| `--permission-mode dontAsk` | Anything not pre-approved is denied. |
| `--strict-mcp-config` + `--mcp-config <0600 file>` | Only our MCP servers load (`fleet`, `fleet-node`); none from the profile, project or plugins. |
| `--allowedTools` | Pre-approves exactly `mcp__fleet__<JOB_TOKEN_TOOLS>` plus `mcp__fleet-node__session_report_progress`. |
| `--disable-slash-commands` | Skills and commands are off. |
| `--setting-sources project,local` | The profile's user `settings.json` is not loaded at all: no hooks, plugins, output style, `env` or `apiKeyHelper` from it. The orchestrator's empty workspace has no project or local settings. |
| `--settings <0600 file>` = `ORCHESTRATOR_SETTINGS` | `disableAllHooks`, `autoMemoryEnabled: false`, `disableSkillShellExecution`. **Instruction files:** `pluginConfigs["cc-plugin-agents-md@builtin"].options.instructionFiles = "managed-only"` loads no user CLAUDE.md (`~/.claude/CLAUDE.md` or `$CLAUDE_CONFIG_DIR/CLAUDE.md`), no project or parent CLAUDE.md, no `CLAUDE.local.md`, no `.claude/rules`, no `AGENTS.md`. `claudeMdExcludes` matches the same files by pattern as a second layer. The docs say this key is read from a `--settings` **file**, so a file is used rather than inline JSON. |
| env `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` | Auto memory is neither loaded nor written (orchestrator turns only). |

- **No credentials in the session.** The AI session gets only a job token. Owner tokens and provider credentials are never in its MCP config, argv or environment (the env is scrubbed and no `ANTHROPIC_*` variables are passed). The subscription login stays in the CLI profile.
- **Evidence from the CLI itself.** The `init` event of every orchestrator turn lists the tools the model can actually use. The driver forwards these names in the per-turn `auth` progress event, and G1 checks that only AI Fleet tools appear. `EndConversation` is tolerated: the docs say `--tools ""` cannot remove it while MCP tools remain.
- **Ordinary AI sessions are unaffected:** reasoning tasks that are not the orchestrator keep their normal tools (tested).
- **Remaining for G1 to observe:**
  - **Instructions are only AI Fleet's.** The orchestrator's instructions are the AI Fleet brief (the `-p` prompt) plus Claude Code's own built-in system prompt. No user or project instruction file, output style or memory is loaded (see the table above). A managed CLAUDE.md would still load, but this personal profile has none.
  - **Canary checks:**
    - *Test:* canaries in the profile CLAUDE.md and in a CLAUDE.md above the orchestrator's working directory never reach the orchestrator. A control run shows an ordinary AI session still loads both and gets none of the orchestrator flags.
    - *G1:* check 13 puts a canary CLAUDE.md above the orchestrator's working directory on the Mac and verifies it appears nowhere in the orchestrator's output, events, tasks or report.
    - *Negative control:* removing `managed-only` makes the dry run fail exactly that check (12/13).
  - If the installed CLI does not support one of these flags, the turn fails, or the tool-list check fails, and the run stops. Nothing degrades silently.

**2. Handover fencing: what it does and does not guarantee.**
- *Guaranteed:*
  - Once an orchestrator attempt is declared **lost**, its job token is revoked and every Fleet MCP call it makes is refused. It can no longer create, cancel or retry tasks, answer or ask approvals, publish reports, or save checkpoints.
  - Its zombie session is cancelled when the node returns.
  - Normal execution tasks still never retry automatically after `lost` (I2).
- ***Not* guaranteed:**
  - MCP fencing only closes the AI Fleet channel. It does **not** stop arbitrary external side effects that a stale orchestrator could cause another way: local tools, network calls, or files on its own node.
  - The lockdown above removes those channels for a correctly configured CLI. Fencing is a second layer, not a sandbox.
  - Between the node going silent and the attempt becoming `lost` (the grace period), the old orchestrator still holds a valid token and could still act through the fleet.
  - An external side effect that a task has already started on a node (for example a deploy) is not undone by fencing.

**3. G1 procedure** (`scripts/g1-orchestration.ts`, `npm run g1`)
- **Setup:**
  - a loopback Hub with the LIVE PWA;
  - **Mac node:** an agent process with only the `claude-code` driver, no execution commands, and the profile `~/.claude-personal`;
  - **Docker node:** python3 only, least privilege, label `docker=true`;
  - one AI account, `Claude Max (Mac)`, bound to the Mac;
  - `orchestrate` with `allowedNodeIds=[docker]`, `allowedAccountIds=[that account]`, `maxTasks=4`, `maxHandovers=0`, and the goal "sum of 1..4 as a Python execution task on the Docker node, then a final report".
- **Guards:**
  - the real run requires `FLEET_REAL_AI=1` **and** `--approved`;
  - the `~/.claude` profile is refused;
  - the run stops before orchestrating unless the Mac's `claude auth status` shows an eligible `claude.ai` subscription login. That probe uses no quota.
  - No API key is involved, and there is no account to switch to.
- **Checks (12):**
  1. verified subscription login;
  2. Docker node has python3 and no AI;
  3. the orchestrator ran on the Mac with the subscription account, in one attempt;
  4. every turn reports `apiKeySource=none`;
  5. the orchestrator saw only AI Fleet tools;
  6. real Python ran on Docker and printed 10;
  7. nothing ran outside the grant;
  8. the orchestrator completed with the result;
  9. a final report with the result exists;
  10. no account switching;
  11. job tokens were revoked and no token appears in any event;
  12. the LIVE PWA job page shows the Mac orchestrator, the Docker task and the final report.

  Evidence without secrets (JSON and a screenshot) goes to `.fleet-g1/evidence/`. Quota windows reported by the CLI are logged.
- **Check 13 (added):** no CLAUDE.md instructions reached the orchestrator.
- **Runtime tool guard (fail closed):** the driver stops an orchestrator turn at the CLI's `init` event if the tool list the CLI reports contains anything besides the job token's Fleet tools, the node progress tool and `EndConversation`. It also stops the turn if the CLI reports no tool list at all. The task fails with `orchestrator_tools_violation`; it is never retried and its permissions are never loosened. Tested with a fake CLI that ignores `--tools` and with one that sends no tool list: no Fleet call is made and the token is revoked. `npm run g1 -- --dry-run --simulate-cli leak-tools` shows the same in the full harness (8/13, the run stops, evidence is written, cleanup runs).
- **Evidence and cleanup are always written.** `g1.json` is written in a `finally` block, including partial evidence and the abort reason; it is withheld if it would contain a token. Cleanup is bounded: SIGTERM, then SIGKILL after 10 s, then the Docker node is removed and the script exits.
- **Dry run** (`npm run g1 -- --dry-run`): the same flow with the fake orchestrator CLI instead of `claude`. The fake honours instruction files like the real CLI, unless they are excluded. **Result: 13/13 checks pass** (the original 12 plus check 13). This validates the harness, the Docker dispatch, the report and the PWA path without any quota.
- **Observed latency (environment, not functional):** occasionally the CLI process takes 6–11 s to read its freshly written MCP config file in the temp directory; normally it takes about 1 s. Microsoft Defender endpoint protection runs on this Mac, which may explain it, but a standalone probe did not reproduce the stall. Results are unaffected; test and G1 timeouts are 20 s or more.
- **Real run (after approval):** `FLEET_REAL_AI=1 npm run g1 -- --approved [--model <model>]`. The cost is a few orchestrator turns on the Claude Max subscription. By default the CLI uses the profile's model.

## 15.16 G1 attempt 1 (real CLI) — stopped by the fail-closed tool guard; no model call

- **Run:** `FLEET_REAL_AI=1 npm run g1 -- --approved --keep`, with the owner's approval.
- **What the real CLI did:** it accepted every lockdown flag and setting.
  - `--tools ""` worked: no built-in tools at all, not even `EndConversation`.
  - `apiKeySource=none`; the login was a verified Claude Max subscription; the model was the profile default (`claude-opus-5-5`).
- **What the guard did:** the tool list the CLI reported included **`mcp__fleet-node__node_info`**. The node MCP server offers `node_info` as well as `session_report_progress`, and `--allowedTools` only pre-approves tools; it does not hide them. The runtime guard stopped the turn at `init`.
  - **Usage 0 tokens:** no model call, so no quota windows were reported.
  - No task was created, the token was revoked, and the orchestrator was not retried.
- **Why the dry run missed it:** the fake CLI reported only the allowed tools, but the recorded fixtures from the real CLI already listed `node_info`.
- **Fix (tightening only):**
  - orchestrator turns add `--disallowedTools mcp__fleet-node__node_info`; per the docs, a bare tool name removes it from the model's context;
  - the fake CLI now lists every tool its MCP servers really offer (`tools/list`) minus disallowed names, like the real CLI;
  - with the fix removed, the dry run reproduces the real failure exactly (`orchestrator_tools_violation: mcp__fleet-node__node_info`, 8/13); with it, 13/13.
- **Harness fixes:**
  - with `--keep`, evidence is now written before the script starts waiting;
  - a non-default `FLEET_G1_PORT` uses its own data directory and Docker node, so a dry run cannot clobber a kept real instance.

## 15.17 G1 accepted; next: O8 (plan)

- **G1 attempt 2 (real Claude Max) passed 13/13 and was accepted by the owner.** The orchestrator on the Mac (`apiKeySource=none`, only AI Fleet tools, no CLAUDE.md) created one execution task on the Docker node (`print(sum(range(1, 5)))`), which printed 10, and published the final report "Sum of 1..4 = 10".
  - Usage was about 1.6k output tokens (cache read about 48k).
  - Quota afterwards: 5-hour window 70%, 7-day window 61%.
- **Next:** O8 Git Workspaces and the PWA change from New task to Orchestrate. Plan, security model, threat model and test strategy are in `docs/plan-o8-git-workspaces.md`. Nothing is implemented, and no credential or GitHub App is created.
