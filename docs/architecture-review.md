# 8. Architecture Review — Hub & Distributed Agents (v0.2)

Date: 2026-12-21. Scope: review the v0.1 design (docs 1–7) against the new direction
(lightweight Hub, Native Node Agent, MCP, AI orchestrator, A/B execution modes) and record
what the prototype in `src/` keeps, changes and leaves open.

## 8.1 Starting point

The repository contained **design documents only, no code**. Nothing was rewritten. The v0.1
docs stay valid unless a decision below says otherwise, and the prototype is the first
implementation.

## 8.2 Target shape

```
            PWA (later) / AI orchestrator (any eligible node)
                         │  MCP (Streamable HTTP, user/orchestrator token)
                         ▼
┌──────────────────────── Hub (no AI reasoning) ────────────────────────┐
│ nodes · sessions · commands · events · approvals(later) · audit       │
│ quota per ACCOUNT (windows, signals, pause/resume) · scheduler         │
│ hub_api gateway (mode B only): injects API key, meters usage & cost   │
│ SQLite (WAL) — single lightweight process, bind to Tailscale IP       │
└───────────────▲───────────────────────────────▲───────────────────────┘
   outbound HTTPS│long-poll + event batches       │ (mode B model traffic)
┌───────────────┴────────────┐       ┌───────────┴──────────────┐
│ Native Node Agent (not AI) │  ...  │ Native Node Agent        │
│ local policy · drivers     │       │                          │
│ node MCP on 127.0.0.1      │       │                          │
│ claude / codex / scripted  │──────►│ provider (mode A: direct │
└────────────────────────────┘       │ with the owner's login)  │
```

## 8.3 Decisions: kept, changed, new

| v0.1 decision | Status | Notes |
|---|---|---|
| ADR-1 Workers dial out | **Kept** | Transport is HTTP long-poll + batched events instead of WSS: no dependencies, survives Hub restarts trivially, and is easy to replace. On a tailnet the Hub binds to its Tailscale IP. Nodes still need no inbound ports. |
| ADR-2 Postgres as state + queue | **Changed → SQLite (WAL)** | "Keep the Hub lightweight": one file, one process, runs on any node. `tenant_id` on every row, and every query filters by it (tested). Postgres + RLS comes back if the Hub becomes multi-tenant SaaS. |
| ADR-3 Device custody for subscriptions | **Kept = Mode A** | Enforced in code: the Hub refuses secrets for `node_subscription` accounts (DB `CHECK` + API). |
| Vault custody (Phase 2) / egress gateway (Phase 3) | **Pulled forward = Mode B** | Implemented directly in the gateway form. Workers only ever get a session-scoped, revocable Hub token, never the API key. |
| ADR-4 AI Fleet owns state; executors are adapters | **Kept** | The `Executor` port became the smaller `SessionDriver` port (`src/agent/driver.ts`). Orca becomes an *optional* driver (not built in this slice). |
| ADR-5 No arbitrary remote shell | **Kept** | Sessions name a driver plus a workspace; the node's local policy decides. |
| Local policy enforced on the worker | **Kept, implemented** | `src/agent/policy.ts`: modes, agents, workspace roots (traversal-safe), concurrency, pause. |
| Task → Run model | **Changed → Session first-class** | AI sessions are long-lived and pausable: `queued → assigned → running ⇄ paused(user\|quota) → resuming → completed/failed/cancelled`, plus `disconnected → lost`. `desired` state is kept apart from actual state, so user pauses never auto-resume while quota pauses do. |
| Quota | **New** | Per *account*, not per node. Configurable windows and fallback cool-down (nothing hardcoded). Signals come from provider headers, Retry-After, body text, Hub windows and budgets. |
| MCP | **New** | The Hub MCP server exposes fleet tools. Each node exposes a localhost MCP server with session-scoped tokens (progress reports). |
| AI Orchestrator | **New, not built** | It is just an AI session started with `--mcp-config` pointing at the Hub MCP. The Hub provides the infrastructure and the AI decides. Needs scoped orchestrator tokens first (gap G3). |

## 8.4 Reusable components (now in code)

| Component | File | Reused by |
|---|---|---|
| Contracts (modes, lifecycle, protocol) | `src/shared/types.ts` | Hub, agent, tests |
| Quota model + signal parsing | `src/shared/quota.ts` | Hub (gateway + node signals), drivers |
| Minimal MCP server/client | `src/shared/mcp.ts` | Hub MCP, node MCP, tests, future orchestrator |
| Hub (scheduler, reconciliation, gateway) | `src/hub/hub.ts` | — |
| Native Node Agent | `src/agent/agent.ts` | Both modes, all drivers |
| Drivers | `src/agent/drivers/{scripted,claude-code}.ts` | Both modes (only `ModelAccess` differs) |
| Simulation harness + A/B scenarios | `src/sim/*` | `test/`, `scripts/ab-eval.ts` |

## 8.5 Gaps (ordered by what blocks real use)

| # | Gap | Why it matters | Suggested fix |
|---|-----|----------------|---------------|
| G1 | The real Claude Code driver has not been run end to end; there is no Codex driver | All A/B evidence uses a simulated provider | Spike on one node with a real login (needs owner OK: it consumes subscription quota) |
| G2 | ~~Agent outbox and session table live in memory~~ (resolved in V3) | A node *process* restart loses unsent events and marks its sessions `lost` | Persist outbox + native session ids to a local SQLite/JSONL file; resume with `--resume` |
| G3 | No scoped orchestrator tokens | An orchestrator would hold full user power over the fleet | Token scopes: allowed nodes/accounts/workspaces, max sessions, expiry |
| G4 | No approvals yet | Required by the vision (approval inbox) | `approval_request` / `approval_wait` MCP tools; driver-side permission prompts |
| G5 | Auth is bootstrap tokens; no Google OIDC; node identity is a bearer token | Fine on a tailnet, not beyond it | Keep the v0.1 plan: OIDC for users, Ed25519 challenge for nodes |
| G6 | No PWA | Owner dashboard / interim reports | A thin PWA over the same MCP/REST operations + SSE from `session_events` |
| G7 | Hub is a single process; mode B puts it on the model data path | The measured outage impact (ab-evaluation.md) | Mode A default; for B: supervised restart, then an optional standby |
