# 2. Domain Model

## 2.1 Bounded contexts

| Context | Aggregates | Owns |
|---------|-----------|------|
| **Identity & Tenancy** | User, Tenant, Membership, Invite, Session | Who you are, which tenant, what role |
| **Fleet** | Worker, EnrollmentCode, WorkerCapabilities, Heartbeat | Machines and their health |
| **Provider Accounts** | ProviderAccount, AccountBinding, ProviderPolicy, Secret (Phase 2) | Which AI accounts exist, where they can be used, under which rules |
| **Work** | TaskGroup, Task, Run, RunEvent, Artifact | What to run, where, and what happened |
| **Governance** | Policy, Approval, AuditEvent | Who may do what; the record of what was done |
| **Notification** | PushSubscription, NotificationPreference, Notification | Telling humans |

## 2.2 Entity diagram

```
Tenant 1─* Membership *─1 User
Tenant 1─* Worker 1─* AccountBinding *─1 ProviderAccount *─1 Tenant
                │                               │
                │                               └─ ownerUserId (personal scope)
Worker 1─1 WorkerCapabilities (latest snapshot)
Tenant 1─* TaskGroup 1─* Task 1─* Run 1─* RunEvent
                               Run *─1 Worker
                               Run *─0..1 ProviderAccount
                               Run 1─* Artifact
Run/Task 1─* Approval
Tenant 1─* AuditEvent
User 1─* PushSubscription
```

## 2.3 Entities (MVP fields)

Every table has `id (uuidv7)`, `tenant_id`, `created_at`, `updated_at` unless noted.

### Identity & Tenancy
- **User** *(global, no tenant_id)*: `email`, `google_sub` (unique), `name`,
  `avatar_url`, `platform_role` (`none` | `platform_admin`), `status`.
- **Tenant**: `name`, `slug`, `plan`, `settings` (jsonb: default approval mode,
  enrollment auto-approve, data retention days).
- **Membership**: `user_id`, `role` (`owner` | `admin` | `operator` | `viewer`).
- **Invite**: `email`, `role`, `token_hash`, `expires_at`, `accepted_at`.

### Fleet
- **Worker**: `name`, `status` (`pending_approval` | `active` | `draining` |
  `revoked`), `public_key` (Ed25519), `enc_public_key` (X25519, Phase 2),
  `labels` (jsonb, e.g. `{os: "linux", gpu: "none", location: "home"}`),
  `max_concurrency`, `last_seen_at`, `connection_state` (`online` |
  `offline`, derived from presence), `fleetd_version`, `owner_user_id`
  (who enrolled it).
- **EnrollmentCode**: `code_hash`, `expires_at`, `used_at`, `created_by`.
- **WorkerCapabilities** (snapshot, replaced on each probe): `os`, `arch`,
  `cpu`, `mem_gb`, `executors` (e.g. `[{type:"orca", version:"1.4.314",
  runtime:"ready"}, {type:"cli", agents:["claude","codex"]}]`), `agents`
  (installed agent CLIs and versions), `local_policy_digest` (hash of the local
  policy, so the dashboard can show which policy is in force without seeing
  secrets).
- **Heartbeat** — not stored per beat. Keep `last_seen_at` plus a rolling
  metrics table (`worker_metrics_1m`: load, mem, running runs), with a
  retention of 7 days.

### Provider Accounts
- **ProviderAccount**: `provider` (`anthropic` | `openai` | `google` | …),
  `kind` (`subscription_cli` | `api_key` | `cloud_iam`), `custody` (`device`
  | `vault`), `scope` (`personal` | `tenant`), `owner_user_id`, `label`,
  `identity_hint` (masked email or key suffix, never the secret), `status`
  (`healthy` | `needs_login` | `rate_limited` | `disabled`), `policy_id`.
- **AccountBinding**: `provider_account_id`, `worker_id`, `executor`
  (`orca` | `cli`), `local_ref` (for example the Orca account id, or `system`
  for the CLI's own login), `last_verified_at`. *Means: "on this worker, this
  account can be selected through this executor."*
- **ProviderPolicy** (seeded per provider and kind, editable only by the
  platform admin): `allowed_scopes` (personal/tenant), `allow_headless`,
  `allow_cross_user`, `allow_auto_failover`, `max_concurrent_runs`, `notes_url`
  (link to the provider terms reviewed). See security.md §3.3.
- **Secret** (Phase 2, vault custody): `provider_account_id`, `ciphertext`,
  `wrapped_dek`, `kms_key_ref`, `version`, `rotated_at`. Never returned by any
  read API.

### Work
- **TaskGroup**: `title`, `strategy` (`per_worker` | `per_item`),
  `failure_mode` (`fail_fast` | `best_effort`), `status` (aggregated).
- **Task**: `group_id?`, `title`, `kind` (`agent.prompt` | `agent.session` |
  `system.command`), `spec` (jsonb `TaskSpec`, immutable after creation),
  `created_by`, `status` (mirrors the latest run), `idempotency_key`.
- **Run** (one attempt of a Task on one worker): `task_id`, `worker_id?`,
  `provider_account_id?`, `executor`, `status`, `lease_expires_at`,
  `attempt`, `external_refs` (jsonb, e.g. `{orca: {worktreeId,
  sessionId}}`), `started_at`, `finished_at`, `exit` (`{code, reason}`),
  `usage` (`{inputTokens, outputTokens, costUsd?, source:"executor"|"estimate"}`),
  `summary`.
- **RunEvent**: `run_id`, `seq` (monotonic per run, set by the worker), `type`
  (`status` | `output` | `tool` | `approval_request` | `metric` | `error`),
  `payload` (jsonb, ≤ 64 KB; larger payloads go to object storage), `ts`.
  Unique `(run_id, seq)` makes it idempotent.
- **Artifact**: `run_id`, `kind` (`diff` | `file` | `report` | `link`), `uri`,
  `size`, `sha256`.

### Governance
- **Policy** (tenant-level, server-side, advisory to the worker):
  `rules` (jsonb list of `{match, effect: allow|deny|require_approval}`).
- **Approval**: `subject_type` (`task` | `run_step` | `worker_enrollment` |
  `command`), `subject_id`, `reason`, `requested_by` (user or `worker:<id>`),
  `status` (`pending` | `approved` | `denied` | `expired`), `decided_by`,
  `decided_at`, `expires_at`, `signature?` (Phase 3 passkey assertion).
- **AuditEvent** *(append-only; no UPDATE/DELETE grants)*: `actor_type`
  (`user` | `worker` | `system`), `actor_id`, `action` (e.g. `task.create`,
  `worker.revoke`, `secret.read`), `target_type`, `target_id`, `ip`,
  `user_agent`, `data` (jsonb, redacted), `prev_hash`, `hash`.

### Notification
- **PushSubscription**: `user_id`, `endpoint`, `keys`, `device_label`.
- **NotificationPreference**: `user_id`, `event_type`, `channel`, `enabled`.

## 2.4 State machines

### Run
```
               ┌──────────────── cancel ────────────────┐
               │                                         ▼
 pending_approval ──approve──► queued ──offer──► offered ──accept──► running ──► succeeded
        │                        ▲               │ reject/lease-expire  │  │
      deny                       └───────────────┘                      │  ├──► failed
        ▼                                                               │  ├──► timed_out
     denied                                         awaiting_input ◄────┘  └──► cancelled
                                                    (approval/question)  ──► lost (lease expired
                                                                              while running)
```
Rules:
- `offered → queued` on reject or lease expiry **before** accept (safe to place
  again).
- `running → lost` if the lease expires. **No automatic retry**: agent work has
  side effects (git changes, API spend). A user can retry, which creates a new
  Run with `attempt+1`.
- Terminal states: `succeeded`, `failed`, `timed_out`, `cancelled`, `denied`,
  `lost`.
- `Task.status` is derived from its latest Run.

### Worker
`pending_approval → active ⇄ draining → revoked` (revoked is terminal: the key
is rejected and the worker must re-enroll). Online/offline is presence, kept
separate from lifecycle status.

### ProviderAccount
`healthy ⇄ rate_limited`, `healthy ⇄ needs_login`, `* → disabled`. Changes are
reported by worker probes; AI Fleet never "logs in" on a device's behalf.

## 2.5 TaskSpec (canonical, executor-neutral)

```jsonc
{
  "kind": "agent.prompt",               // agent.prompt | agent.session | system.command
  "title": "Fix flaky test in payments",
  "prompt": "…",
  "agent": { "id": "claude", "model": "claude-opus-5-5", "effort": "high" },
  "executor": "auto",                   // auto | orca | cli
  "workspace": {
    "repo": "github.com/me/payments",   // must match the worker's local allowlist
    "baseRef": "main",
    "isolation": "worktree"             // worktree | in_place (in_place needs policy allow)
  },
  "placement": {
    "workerId": null,                   // pin, or…
    "selector": { "labels": { "os": "linux" } },
    "providerAccountId": null           // null = worker default for the agent
  },
  "limits": { "timeoutSec": 3600, "maxTurns": null },
  "approval": "policy",                 // policy | always | never (never only if policy allows)
  "notify": ["finished", "needs_input"]
}
```

`system.command` is a **closed enum** of maintenance operations (`probe`,
`update_fleetd`, `drain`, `restart_executor`, `orca.status`). It is not a free
shell. A free-form `shell.exec` kind exists only behind a tenant flag plus a
local policy flag, and always requires approval.
