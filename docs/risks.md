# 6. Architectural Risks

Severity = impact × likelihood (H/M/L). Ordered by severity.

| # | Risk | Sev | Why it is real | Mitigation (where) |
|---|------|-----|----------------|--------------------|
| R1 | **Provider subscription ToS violation** (account bans, loss of access) | **H** | Consumer plans are single-person licences. Pooling, sharing, rotating to dodge limits, or powering a "product" with a subscription login are the typical prohibited patterns | Device custody only; `scope=personal`; no cross-user use; no auto-failover across subscriptions; low concurrency caps; `ProviderPolicy` enforced by the scheduler; API keys for shared or automated workloads; legal review of the current terms before inviting other users (security.md §3.3) |
| R2 | **Control plane becomes an RCE-as-a-service** for every enrolled machine | **H** | Central dispatch to machines holding source code and logins | Declarative task kinds; no default shell; **worker local policy** the server cannot change; outbound-only; signed envelopes and passkey approvals for high-risk work (Phase 3); local `fleetd pause` |
| R3 | **Prompt-injected agent** exfiltrates credentials or code | **H** | Agents read untrusted repo, issue and web content and have shell tools | Worktree isolation; scrubbed env; fleetd key outside the agent's reach; dedicated OS user or container on servers; keep agent permission prompts (never set "skip permissions" globally); egress allowlist later |
| R4 | **Credential leakage via logs or events** | M-H | Agent output streams can echo env vars or keys | Two-pass redaction (worker plus server); payload size caps; no secrets in `TaskSpec`; vault secrets only in memory |
| R5 | **Cross-tenant data leak** | M (H once multi-user) | One missing filter is enough | RLS from M0 under a non-owner DB role; tenancy test suite (every endpoint called with a foreign tenant's IDs must return 404); gateway binds the socket to the tenant |
| R6 | **Orca coupling / API drift** | M | The CLI evolves quickly (1.4.x); host-global account selection; headless macOS caveat; no cost data | Executor port plus conformance tests; schema drift CI; `CliExecutor` fallback; store only external refs; open questions O1–O4 raised with Orca |
| R7 | **Duplicate or lost execution** after network partitions or laptop sleep | M | Workers are not always on; agent runs are not idempotent | Leases; no auto-retry after `running`; re-attach on `hello`; on-disk event buffer; idempotent `worktree create --retry-request` |
| R8 | **Cost / quota runaway** (fan-out × expensive models) | M | Fan-out multiplies spend; subscription limits get exhausted | Per-tenant, worker and account concurrency; timeouts; daily caps for API-key accounts; confirm dialog showing a run-count estimate on fan-out; global kill switch |
| R9 | **Worker heterogeneity** (macOS/Linux/Windows/WSL, sleep, service managers) | M | Three OSes × service models × Orca modes | MVP: macOS and Linux only; Windows in a later phase; capabilities reported, never assumed |
| R10 | **Approval fatigue** → users rubber-stamp | M | Too many prompts destroy the control | Policy rules by risk (repo write vs read-only); batch approvals for groups; "trust this repo on this worker for N hours" grants |
| R11 | **PWA limits** (iOS push needs an installed PWA; background limits) | L-M | Notifications are core to the value | Install prompt; email fallback later; in-app inbox as the source of truth |
| R12 | **Scope creep / second-system effect** | M | The vision is wide (fleet + vault + orchestration + governance) | Strict milestone gates (backlog.md); each milestone usable on its own |
| R13 | **Event / log volume** in Postgres | L-M | Agents are chatty | Chunk output events; move large payloads to object storage; retention jobs; partition `run_events` by month later |
| R14 | **Single point of failure** (one VM) | L | It's personal infra | Workers keep running while it is down and buffer events; daily DB backups; documented restore procedure |

## Decisions to make before M1 (owner input needed)

1. **Hosting target**: Fly.io + Neon/Supabase Postgres vs a self-managed VM.
   (Recommendation: Fly + Neon for speed.)
2. **Worker OS scope for the MVP**: macOS + Linux (recommended), and Windows
   later.
3. **Will AI Fleet ever be offered to people outside your household or team?**
   If yes, subscription-backed execution has to stay a self-hosted, per-user
   feature and the hosted offering must use API keys (R1).
4. **Approval default**: `require_approval` for any task that writes
   (recommended) vs approve-nothing for a single user.

## Update 2026-12-21 — findings from the A/B prototype

Measured in [ab-evaluation.md](ab-evaluation.md); terms in [provider-terms.md](provider-terms.md); limits in [technical-limitations.md](technical-limitations.md).

| # | Risk | Sev | Evidence / status | Mitigation |
|---|------|-----|-------------------|------------|
| R1 (update) | Subscription ToS | **H** | Now enforced in code: Hub refuses subscription secrets; `scope=personal`; ≤3 concurrent per subscription; no account switching (tested: second personal account received 0 calls) | Keep Mode A personal-only; shared/hosted use → Mode B |
| R15 | **Hub on the data path (Mode B)** | **H** for B | Hub outage / partition stalled B sessions completely (0 steps) vs A continuing (10/10) | Mode A default; for B: supervised restart, later standby |
| R16 | **Hub becomes a credential vault (Mode B)** | **H** for B | Key encrypted (AES-GCM, account-bound AAD); nodes only hold revocable session tokens (401 after session end, tested) | Master key outside the DB (KMS/keychain); per-account budgets; audit |
| R17 | **Reactive, fragile quota signals (Mode A)** — *reduced by V2: proactive `rate_limit_event` windows* | M → L-M | Hub only learns of exhaustion after a 429 (3 vs 1 provider 429s in test); real CLIs expose limits only as text | Low concurrency caps; fallback cool-down; harden parsers with captured real output |
| R18 | **Orchestrator token = fleet-wide power** | **H** once orchestrator exists | Not built yet; current user tokens are tenant-wide | Scoped, expiring orchestrator tokens before enabling the orchestrator (gap G3) |
| R19 | **Node process restart loses in-flight state** — *resolved by V3 (durable state, tested with SIGKILL)* | M → L | Outbox and native session ids are in memory; sessions end up `lost` | Persist locally; resume via native session id |
| R20 | **Zombie / duplicate work after long partitions** | M → L | Mitigated and tested: Hub declares `lost`, cancels zombies on reconnect, accepts late *completed* results, never auto-retries | Keep "no auto-retry after running" |
