# 11. Technical Limitations

Kept apart from [provider-terms.md](provider-terms.md): this file lists what is *technically*
possible or reliable, not what is permitted.

## 11.1 Provider-side

| # | Limitation | Affects | Consequence / mitigation |
|---|-----------|---------|--------------------------|
| T1 | Subscriptions have **no documented API for the remaining quota**. Claude Code does emit an undocumented `rate_limit_event` in stream-json with per-window `utilization`, `resetsAt` and `status` (spike #1) | A | **V2:** parsed into proactive per-account windows; new work is held at `pauseAtUtilization` (default 95%), a `rejected` window pauses running sessions until its reset. Text parsing + configured cool-down remain the fallback. Undocumented → re-check on CLI upgrades (fixtures) |
| T2 | CLI output formats are not stable contracts (stream-json fields, limit messages) | A | Parsers are isolated in the driver with unit tests; capture real fixtures in the next spike; unknown shapes fall back to `policy_fallback` |
| T3 | Subscription limits combine several windows (e.g. a session window plus a weekly cap), and the exact sizes change | A | `QuotaPolicy.windows[]` is configuration; provider-stated resets always win over guesses (`applySignal`) |
| T4 | API rate limits are documented through response headers: `retry-after`, `anthropic-ratelimit-*-reset` (RFC 3339), OpenAI `x-ratelimit-reset-*` (durations) | B | Parsed in `parseRateLimit`. Windows enforced by the Hub reduce how often the provider returns 429 |
| T5 | Token-based limits (ITPM/OTPM) are not request-based | B | The prototype's Hub windows count requests only; add token windows using the metered usage |
| T6 | Streaming responses carry usage in SSE events (`message_start`, `message_delta`) | B | The gateway tees the stream and parses usage after completion (unit-tested); cost uses per-account configured prices |
| T7 | A headless CLI turn (`claude -p`) can't be paused mid-turn | A, B | Pause = interrupt + `--resume <native session id>`. The in-flight turn is lost and redone. The scripted driver pauses only at step boundaries |

## 11.2 Prototype-side (current implementation)

| # | Limitation | Planned fix |
|---|-----------|-------------|
| L1 | The provider is simulated; the real Claude Code driver is unit-tested only; there is no Codex driver | Real-CLI spike (needs owner approval: it uses subscription quota) |
| L2 | ~~Agent state in memory~~ **Resolved in V3**: outbox, sessions and checkpoints persist in `stateDir` (SQLite, 0700/0600); restart → `paused (recovery)` → auto-resume from the checkpoint. Recovery must happen within the Hub's lost grace period | — |
| L3 | Transport is HTTP long-poll with no TLS of its own | Bind to the Tailscale IP (WireGuard encryption) or use `tailscale serve` for HTTPS; WSS later if needed |
| L4 | Auth: bootstrap user tokens; nodes use bearer tokens (hashed at rest); no Google OIDC; no Ed25519 device keys | Per the v0.1 security design |
| L5 | SQLite single writer; one Hub process; no HA | Enough for tens of nodes. Postgres + standby only if Mode B must be highly available |
| L6 | Quota pauses for *other* sessions on an exhausted account take effect at their next step boundary, not instantly | Acceptable; real CLIs get an interrupt |
| L7 | `node_subscription` usage reporting depends on what the CLI emits | **V2:** cache tokens included (they dominate: e.g. 66,888 cache-read vs 6 uncached input tokens per run). No cost estimate for subscriptions |
| L8 | Approvals, scoped orchestrator tokens and the PWA are not implemented | Gaps G3, G4, G6 in architecture-review.md |
| L9 | ~~No typecheck~~ **Resolved in V1**: `npm run typecheck` (TypeScript 7.1.2, strict) runs locally and in GitHub Actions CI. CI only runs once the repository is pushed to a GitHub remote | — |
