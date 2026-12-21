# 13. UI/UX Prototype — clickable PWA with mock data

Date: 2026-12-21. Branch: `feat/ui-prototype` (stacked on `feat/mvp-validation`, not merged).
Run: `npm run ui` → http://127.0.0.1:5173 (`UI_HOST=<tailscale-ip>` to open it on a phone).

Goal: evaluate the product before more backend work. Everything is mock data driven by a
client-side simulator. There is no backend call, and the existing backend is untouched.

## 13.1 Product structure

The Native Agent stays **headless**. People only see the Hub PWA. Node-side actions are done
through the CLI, and the UI shows the exact commands.

| Screen | Route | Answers | Key interactions |
|---|---|---|---|
| Fleet Dashboard | `#/` | "Is everything OK, and what needs me?" | Attention queue (approvals, quota, offline nodes), live sessions, node health, quota headroom, activity feed |
| Sessions | `#/sessions` | "What is running where?" | Filter by state/node/account/project; open a session; dispatch a new session |
| Session Detail | `#/sessions/:id` | "What is this task doing right now, and where?" | Live log, progress + interim reports, **send instruction**, pause/resume/cancel/close, **orchestrator card** (node, health, checkpoint, hand off), **participants by node** (sessions, subagents, background commands, ETA), inline requests |
| Inbox | `#/approvals` | "What is waiting for me?" | Permission requests (approve / deny / **reply instead**), questions with choices (single/multi-select, Other), blocking vs non-blocking, history |
| Nodes | `#/nodes`, `#/nodes/:id` | "Are my machines healthy and what may they run?" | CPU/memory/disk with thresholds, sessions per node, local logins, **read-only local policy**, drain/revoke, add node (CLI enrollment) |
| Projects & Reports | `#/projects`, `#/projects/:id`, `#/reports/:id` | "What got done, and at what cost?" | Busy time per day by subscription, weekday×hour heatmap, model share, efficiency tiles, final/interim reports |
| Accounts & Quota | `#/accounts`, `#/accounts/:id` | "How much quota do I have and what are the rules?" | Per-account windows (5h / 7d from the CLI's `rate_limit_event`, request/budget windows for hub_api), reset countdowns, policy editor, register account (mode A without a secret, mode B with a write-only key) |
| CLI | `#/cli` | "How do I operate a node?" | `fleet-agent` and `fleet` command reference |

Global: ⌘K command palette, "New task" dispatch (**orchestrator decides** by default; pin manually as an option), theme (system/light/dark), a demo control
panel to trigger events (quota exhaustion, node disconnect, approval request, simulation speed).

## 13.2 Domain mapping (reuses the backend vocabulary)

| UI concept | Backend concept |
|---|---|
| Session state pill | `SessionState` (`queued`, `assigned`, `running`, `paused`, `resuming`, `disconnected`, `completed`, `failed`, `cancelled`, `lost`), plus the planned V4 `awaiting_input` and the planned approval wait |
| "Paused · quota" vs "Paused · you" | `pauseReason` (`quota` auto-resumes at reset; `user` never does) |
| Mode badge **A** / **B** | `ExecutionMode` `node_subscription` / `hub_api` |
| Quota meters | `QuotaPolicy.windows` + per-account state; the 5h/7d utilization mirrors the CLI `rate_limit_event` (spike #1, F1) |
| Node policy panel | `LocalPolicy` (read-only in the UI: it can only be changed on the machine) |
| Child sessions | Orchestrator → worker sessions on other nodes |
| Interim reports | `progress` events (including `session_report_progress` via node MCP) |

Guardrails visible in the UI: personal subscriptions are never shared or auto-switched; an
exhausted account disables dispatch with an explanation instead of picking another account;
mode A accounts have no secret field.

## 13.3 Design system

- **Tone:** calm operations console, light-first, warm neutral page plane, white cards, one
  terracotta accent for selection and primary actions. Density is comfortable on desktop and
  compact on mobile.
- **Tokens:** CSS custom properties in `ui/css/tokens.css`, with light and dark selected per mode
  (not inverted). The theme toggle wins over the OS setting.
- **Type:** system UI sans everywhere; `tabular-nums` only for aligned columns and meters;
  monospace for logs and commands.
- **Status color is reserved** (good / warning / serious / critical, from the dataviz reference
  palette) and always paired with an icon or label, never color alone. Running = blue.
- **Data viz:** categorical slots 1–3 (blue, orange, aqua) for subscriptions and models (the
  validated all-pairs set), a sequential blue ramp for the heatmap, thin bars with rounded data
  ends, 2px gaps, a hover tooltip on every mark, and a "view as table" toggle per chart.
- **Components:** app shell (sidebar ≥ 1024px, icon rail 768–1023px, bottom tab bar < 768px),
  card, stat tile, meter with threshold label, status pill, mode badge, segmented control, list
  rows that become cards on mobile, log console, timeline, modal, sheet, toast, command palette.

## 13.4 Implementation approach

- **Zero dependencies, no build step:** static `index.html` + ES modules + CSS in `ui/`, served
  by `scripts/serve-ui.ts` (`node:http`). This matches the backend's no-dependency posture and
  keeps the prototype disposable.
- **State:** one in-memory store (`ui/js/store.js`) seeded by `mock.js`; `sim.js` advances the
  world every ~1.2 s (logs, progress, tokens, CPU/memory, quota usage, resets, approvals). Actions
  follow the backend lifecycle (pause → paused, resume → resuming → running, …).
- **Rendering:** each view returns a static skeleton plus named live regions. Regions re-render
  only when their HTML changes, so inputs (the instruction composer) and log scroll positions
  survive the live updates. Events use document-level delegation (`data-action`).
- **PWA:** manifest + network-first service worker (offline shell, installable).
- **Security note for the real integration:** views build HTML strings, and every dynamic value
  goes through `esc()` (including log text, which will come from agents and is untrusted). Keep
  that rule when the mock data is replaced, or switch the log console to `textContent`.
- **Verified (2026-12-21, revision 2):** 26 click-through checks incl. questions, reply-instead, orchestrator-led tasks, participants, manual and automatic orchestrator handoff. Revision 1: 20 click-through interaction checks in headless Chrome (pause/resume,
  instructions, approvals incl. high-risk confirmation, dispatch to an exhausted account → queued,
  quota exhaustion/reset, node disconnect, cancel, drain/revoke, policy save, palette, theme, all
  routes), 2 consecutive runs, no JS errors. No horizontal overflow at 390 px (device emulation)
  on 7 screens. Light and dark visually checked.
- **Out of scope:** real data, auth, persistence. A later step is to swap `mock.js`/`sim.js`
  for the Hub MCP/REST + SSE while keeping the views.
