# 3. Security Boundaries

## 3.1 Trust zones

| Zone | Trusted for | Not trusted for |
|------|-------------|-----------------|
| **Z1 Browser / PWA** | Presenting an authenticated user's intent | Anything else (XSS, a stolen phone) |
| **Z2 Control plane** (API, scheduler, gateway) | Coordination, authorization *decisions*, storing metadata | Holding subscription credentials; being the *only* gate before code runs on a machine |
| **Z3 Postgres / object storage** | Durable state | Confidentiality on its own. Secrets are wrapped by KMS, and backups are assumed leakable |
| **Z4 KMS** (Phase 2) | Unwrapping data keys for the vault | — |
| **Z5 fleetd** (on the worker) | Enforcing local policy; holding the device identity key; redaction | — |
| **Z6 Agent process** (claude, codex… via Orca/CLI) | Doing the task | **Anything.** Treat it as semi-trusted code driven by untrusted input (repo content, web pages, issues = prompt injection) |
| **Z7 Provider APIs** | Model inference | — |

The boundaries that matter most:
- **Z2 → Z5**: a compromised control plane must not get arbitrary code
  execution on every worker.
- **Z6 → Z5 and the host**: a prompt-injected agent must not read other
  credentials, the fleetd identity key or `~/.ssh`.
- **Tenant A → Tenant B**: data, workers and accounts.

## 3.2 Threat model (top threats, STRIDE-lite)

| # | Threat | Impact | Primary controls |
|---|--------|--------|------------------|
| T1 | Control plane compromise sends malicious tasks | RCE on all machines | Declarative task kinds; **worker local policy** (repo/path/executor allowlists); signed job envelopes plus passkey-signed approvals (Phase 3); per-worker kill switch that also works locally (`fleetd pause`) |
| T2 | Stolen worker identity key | Impersonating the worker, reading its tasks | Key stored 0600 or in the OS keychain; per-connection challenge; revoke from the dashboard; key rotation command |
| T3 | Prompt injection makes an agent exfiltrate secrets | Credential and code leak | Agent runs as a dedicated OS user or container where possible; worktree isolation; no vault secrets on disk; output redaction; agent CLI permission modes left on (no blanket "skip permissions" from AI Fleet) |
| T4 | Session hijack or CSRF on the PWA | Attacker submits tasks | HttpOnly + Secure + SameSite=Lax cookie; CSRF token on mutating requests; strict CSP; short idle timeout; re-auth for high-risk actions |
| T5 | Cross-tenant leak via a missed `WHERE tenant_id` | Data breach | Postgres RLS as a backstop; `SET app.tenant_id` per transaction; tenancy integration tests; the gateway checks `worker.tenant_id` on every message |
| T6 | Secrets in logs or run events | Credential leak | Worker-side redaction (exact match on known secret values plus regex for key formats); server-side second pass; no env dumps; event payload size limits |
| T7 | Malicious enrollment | Rogue worker receives tasks containing private code | Single-use, short-TTL codes; optional `pending_approval` state for new workers; enrollment notification to the owner |
| T8 | Replay or duplicate dispatch | Double execution, double spend | Lease plus run-scoped nonce; `(run_id, seq)` idempotency; no auto-retry after `running` |
| T9 | Cost or quota runaway | Bills, account lockout | Per-tenant and per-worker concurrency; run timeouts; daily spend caps for API-key accounts; global kill switch |
| T10 | Repudiation ("I didn't approve that") | Governance failure | Hash-chained audit; approvals record the user, session, IP and (Phase 3) passkey assertion |

## 3.3 Credential isolation and provider subscription restrictions

### Two custody models

| | **Device custody** (MVP) | **Vault custody** (Phase 2) |
|---|---|---|
| Credential types | Subscription logins (`claude login`, `codex login`, Orca managed accounts), cloud CLI logins | API keys, cloud service-account credentials |
| Where the secret lives | In the CLI's or Orca's own store **on that worker only** | Encrypted in Postgres; data key wrapped by KMS |
| What AI Fleet stores | Label, provider, masked identity, `AccountBinding(worker, local_ref)`, health | Ciphertext plus metadata |
| How a run uses it | `fleetd` tells the executor which local account to select (e.g. `orca account select --account <id>`) | Per run, the server seals the key to the worker's X25519 key; fleetd decrypts it in memory and injects it into the child process env only; it is never written to disk |
| Who can read the secret | Nobody via AI Fleet | KMS-authorised server path, logged as `secret.read` in the audit |
| Blast radius if the server is breached | Metadata only | Bounded by KMS access; rotate keys |

Phase 3 option: an **egress gateway**. For API-key accounts, the agent talks to
a per-run proxy URL with a short-lived token, so the real key never reaches the
worker at all.

### Provider subscription rules → design constraints

> ⚠️ **Verify current terms before launch and record the reviewed URL in
> `ProviderPolicy.notes_url`.** As far as I know (not legal advice): consumer
> subscription plans (Claude Pro/Max, ChatGPT Plus/Pro, Gemini consumer
> plans) are licensed to *one individual*. Credential sharing is prohibited,
> usage limits apply per account, and providers restrict using
> subscription/OAuth logins to power *third-party products or services*.
> Anthropic's Agent SDK documentation, for example, says products built on it
> should authenticate with API keys rather than a claude.ai login. API keys
> and cloud IAM are the sanctioned route for automated, multi-user or
> productised workloads.

What that means for the design. These rules are enforced in code through
`ProviderPolicy`, not only documented:

1. **AI Fleet is a remote control for the official CLI, run by the account
   owner, on the owner's machine.** It never extracts, copies or proxies
   subscription tokens. A subscription credential lives on exactly one device
   (the one where the login happened).
2. `subscription_cli` accounts are always `scope=personal`. Only tasks created
   by `owner_user_id` may use them, even inside the same tenant. The scheduler
   rejects any other placement (`allow_cross_user=false`).
3. **No auto-failover or rotation across subscription accounts** when one is
   rate limited (`allow_auto_failover=false`). Rotating accounts to get around
   limits is the clearest ToS violation pattern and a ban risk. The run goes to
   `awaiting_input` or `failed(rate_limited)` and the user chooses what to do.
4. Concurrency per subscription account is capped low by default (1–2), so
   usage stays shaped like a single person's.
5. Multi-user or "team" usage must use `api_key` or `cloud_iam` accounts. The
   Phase 2 vault exists for exactly this.
6. If AI Fleet is ever offered to other people as a hosted service, assume
   subscription logins are **out of scope** for that offering unless a provider
   explicitly permits it. Each user's own workers and their own CLI logins
   remain a self-hosted pattern.

## 3.4 Remote worker security

### Transport and identity
- WSS (TLS 1.3) to a pinned hostname. Optional SPKI pin in the fleetd config.
- Device identity is Ed25519. Auth is challenge → signature → short-lived
  session (15 min, renewed on the open connection).
- Optional Phase 3: mTLS with a tenant CA, if a reverse proxy needs to
  terminate auth.

### Local policy (`/etc/fleetd/policy.yaml` or `~/.config/fleetd/policy.yaml`) — enforced by fleetd

```yaml
version: 1
paused: false                     # local kill switch; `fleetd pause` flips it
executors: [orca, cli]            # executors this machine may use
agents: [claude, codex]
repos:                            # only these repos/paths may be touched
  - match: "github.com/me/*"
    root: "~/Workspace"
isolation: worktree_only          # forbid in_place runs
system_commands: [probe, update_fleetd, drain]
shell_exec: false                 # free-form shell never allowed on this host
max_concurrency: 2
require_local_confirm: false      # true = desktop notification must be accepted on the machine
redact_patterns: ["sk-ant-[A-Za-z0-9_-]+", "sk-[A-Za-z0-9]{20,}"]
```

- The policy is root- or user-owned and **not writable through AI Fleet**.
  The server only sees its digest and a summary.
- Every offer is checked against it. A mismatch produces
  `run.reject{reason:"policy:<rule>"}`, which is audited server-side.

### Process isolation (progressive)
1. **MVP:** run agents as the logged-in user, inside a fresh git worktree,
   with a scrubbed environment (allowlist of env vars only). The fleetd identity
   key goes in the OS keychain or a 0600 file outside any worktree.
2. **Phase 2:** a dedicated `fleet-agent` OS user on Linux servers; only the
   worktree root and agent config dirs are readable.
3. **Phase 3:** a container or VM per run on servers (Orca VM recipes or
   plain containers); egress allowlist.

### Signed job envelopes (Phase 3)
- The tenant has an **offline signing key** (or each approver's passkey). The
  server can *propose* runs, but for policies marked `high_risk` the worker
  only executes if the envelope carries a valid approver signature over
  `{runId, specHash, workerId, expiresAt}`. A compromised server then cannot
  forge high-risk work.

## 3.5 Multi-tenancy

- **Model:** a tenant is a workspace (you, your household, your team). Users
  can belong to several tenants. A worker and a provider account belong to
  exactly one tenant.
- **Isolation:** row level. All tenant tables have `tenant_id NOT NULL` plus an
  RLS policy `tenant_id = current_setting('app.tenant_id')::uuid`. The app
  connects as a non-owner role, so RLS cannot be bypassed by accident.
  Migrations run as the owner role.
- **Request path:** auth middleware resolves the membership, then
  `SET LOCAL app.tenant_id` inside the transaction. SSE channels and the WS
  routing table are keyed by tenant.
- **Roles:**

| Action | owner | admin | operator | viewer |
|--------|:-:|:-:|:-:|:-:|
| Manage members, tenant settings | ✔ | ✔ | | |
| Enroll / revoke workers | ✔ | ✔ | | |
| Manage provider accounts (tenant scope) | ✔ | ✔ | | |
| Create tasks, cancel own | ✔ | ✔ | ✔ | |
| Approve tasks | ✔ | ✔ | per policy | |
| View runs, workers | ✔ | ✔ | ✔ | ✔ |
| View audit | ✔ | ✔ | | |

- **Platform admin ("owner/admin overview" across tenants):** sees
  **metadata only** (counts, health, versions, errors, usage). Viewing a
  tenant's prompts or outputs needs a *break-glass* grant that is
  time-boxed, reason-required, audited in both the platform and tenant audit
  logs, and visible to the tenant owner.
- **Noisy neighbour:** per-tenant concurrency and event-rate limits on the
  gateway.

## 3.6 Data protection

- PII held: email, name, avatar URL, IPs in the audit log. Prompts and outputs
  can contain anything, so treat them as confidential.
- Retention: run events have per-tenant retention (default 90 days). The
  audit log is kept for 1 year.
- Backups are encrypted. Restore drills happen from Phase 2 onwards.
- Logging: structured logs never include request bodies for `/tasks` or
  `/provider-accounts`.
