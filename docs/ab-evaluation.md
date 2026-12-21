# 9. A/B Evaluation — Node-owned subscriptions vs Hub-owned API

Date: 2026-12-21. Reproduce with `npm run ab-eval -- 3` (scenarios: `src/sim/scenarios.ts`).

## 9.1 The two modes

| | **A — `node_subscription`** | **B — `hub_api`** |
|---|---|---|
| Who holds the provider credential | The node, through the owner's own CLI login | The Hub, AES-256-GCM encrypted, bound to the account id |
| What the node gets | `localRef` naming its local login | A session-scoped gateway token, revoked when the session leaves `running` |
| Model traffic | Node → provider directly | Node → Hub gateway → provider |
| Quota knowledge at the Hub | Reactive: signals reported by nodes | Proactive: the Hub sees every call (windows, budget, exact usage) |
| Account scope | `personal` (only the owner's sessions) | `tenant` (shared/team automation) |
| Concurrency guardrail | ≤ 3 per account (ToS posture) | Configurable |

Both modes share **the same Native Agent, drivers, MCP tools, protocol and session
lifecycle**. On the node the only difference is `resolveAccess()` in
`src/agent/agent.ts`, about 20 lines.

## 9.2 Method

- Each scenario runs the real Hub, real agents and the real MCP over HTTP on localhost, against a
  **simulated provider** (`src/sim/fake-provider.ts`). Quota there is tracked per provider
  *account*, so two nodes logged into the same subscription share it, as in real life.
- Test timings are compressed: node timeout 400 ms, lost grace 1.5 s, quota windows 0.7–1.2 s.
- 9 scenarios × 2 modes × 3 repetitions = 54 runs: **54/54 passed**. The `npm test` suite (40
  tests, which include the same scenarios) passed 4 of 4 full runs.

## 9.3 Results (medians of 3 runs)

| Scenario | Metric | A: node_subscription | B: hub_api |
|---|---|---|---|
| **concurrent_sessions** (6 sessions, 2 nodes) | completed / account cap respected | 6 / max 2 active | 6 / max 2 active |
| | duration | 407 ms | 444 ms |
| | human setup steps for 2 nodes | **8** | **4** |
| **quota_exhaustion** (2 sessions, 3 req/0.7 s) | completed, steps redone | 2, 0 | 2, 0 |
| | quota pauses | 3 | 3 |
| | 429s actually hitting the provider | 3 | **1** |
| | resume delay after reset | 25 ms | 14 ms |
| | signal sources | node/retry_after | gateway/hub_window, gateway/retry_after, node/* |
| | account switches / second personal account used | **0 / 0 calls** | 0 / n/a |
| **pause_resume** (user) | pause / resume latency | 87 / 21 ms | 74 / 25 ms |
| | auto-resume of user pause, steps redone | none, 0 | none, 0 |
| **live_progress** | first IN_PROGRESS report | 20 ms | 22 ms |
| | interim events before completion; node-MCP report delivered | 6; yes | 6; yes |
| **node_disconnect** (0.9 s partition) | detected as `disconnected` | 435 ms | 441 ms |
| | **steps done during partition** | **10** | **0** (stalled) |
| | recovery after heal; event gaps/duplicates | 19 ms; 0 | 18 ms; 0 |
| **node_lost** (partition > grace) | declared `lost`; zombie stopped after heal | 1990 ms; yes | 2009 ms; yes |
| **hub_restart** (0.8 s outage) | **steps done during outage** | **10** | **0** (stalled) |
| | completion after restart; event gaps/duplicates | **21 ms**; 0 | **665 ms**; 0 |
| **hub_restart_during_quota_wait** | quota state persisted, resumed by the new Hub process | yes | yes |
| **credential_exposure** | Hub stores a provider credential | **no** | yes (encrypted) |
| | Node holds a provider credential | yes (owner login) | **no** |
| | plaintext credential in Hub DB / in events or API | no / no | no / no |
| | gateway token after session end | n/a | 401 |

## 9.4 Comparison

| Dimension | A — node_subscription | B — hub_api | Edge |
|---|---|---|---|
| **Setup complexity** | 2 + 3N human steps (each node: install, interactive login, bind) | 2 + N (store key once, install nodes) | **B** |
| **Reliability** | The Hub is *not* on the data path: work continued through a Hub outage and a node↔Hub partition (10/10 steps) | The Hub *is* on the data path: work stalled during both (0 steps) | **A** |
| **Recovery** | Same mechanisms (leases, seq/idempotent events, reconcile on hello, zombie cancel, persisted quota). After a restart: 21 ms | Same mechanisms; 665 ms, because the driver was in retry backoff | **A** (slightly) |
| **Quota control** | Reactive. In real CLIs the signal comes from parsing CLI output (fragile, see limitations) | Proactive windows and budgets; standard headers; 3× fewer provider 429s in the test | **B** |
| **Cost** | Flat existing subscriptions; no per-token bill. Usage visible only as far as the CLI reports it | Pay per token; exact metering and budgets per account (`spentUsd`) | A for a personal fleet; **B** for team accountability |
| **Security** | No central secret; blast radius = one node; nothing to steal at the Hub | Central encrypted key plus a live proxy: a Hub compromise is a key compromise. Nodes hold no key | **A** for a personal fleet |
| **Terms of service** | Allowed only as one person on their own machines (see provider-terms.md) | The sanctioned route for automation and sharing | **B** for anything shared |

## 9.5 Recommendation

**Make Mode A (`node_subscription`) the default for the MVP.** Keep Mode B available per
account for shared or team automation.

Why, based on the test results:
1. **Availability.** In Mode A, losing the Hub or the network path to it costs *nothing*
   while a session runs. In Mode B the same events stalled all work. For a personal fleet of
   laptops and home machines with one lightweight Hub, this is the dominant failure mode.
2. **Security.** In Mode A there is no provider credential at the Hub at all (verified
   against the DB file), so the most valuable target does not exist.
3. **Cost and fit.** The intended users already pay for subscriptions. Mode B adds a
   per-token bill for the same work.
4. **The correctness properties are identical** in both modes: concurrency caps, pause/resume
   without redoing steps, no event loss or duplication across disconnects and restarts, quota
   state that survives a Hub restart, and no automatic account switching. Choosing A gives up
   nothing structurally.

What Mode A costs, and how to contain it:
- **Weaker quota visibility.** Keep the per-account concurrency cap low, use the configured
  fallback cool-down, and harden the CLI signal parsers with real captured output (next task).
- **Heavier setup.** That's 3 steps per node. Acceptable for a handful of machines; Mode B
  wins as N grows.

When Mode B should be the default instead:
- several people share the fleet or its output (ToS: subscriptions are single-person);
- spend must be capped or attributed exactly;
- unattended, scheduled automation that a subscription's terms may not cover.

In those cases, first make the Hub supervised and restartable, ideally with a standby
(gap G7), because Mode B makes it part of the critical path.

## 9.6 What this evaluation does *not* prove

- The provider is simulated. Real quota behaviour and real CLI output may differ, especially
  for subscriptions, where there is no documented API for the remaining quota.
- The real Claude Code driver has unit tests only (stream-json parsing, env scrubbing); it has
  not been run end to end. There is no Codex driver.
- Timings are compressed. Relative results (stalls versus progress, 1 vs 3 provider 429s) are
  meaningful; absolute milliseconds are not.
