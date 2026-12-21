# 14. Orchestration resilience & human input — design notes

Date: 2026-12-21. Status: design + clickable prototype (`feat/ui-prototype`); backend not built yet.
Sources: Claude Code docs (agent SDK user-input, hooks "defer", CLI reference, MCP time limits) as
researched on 2026-12-21; local `claude --help` (2.1.353). **Codex: not verified** (not installed here).

## 14.1 Task dispatch: the orchestrator decides

| Who | Decides |
|---|---|
| **You** | Goal, project, constraints: which accounts may be used, max parallel sessions, "ask before using the API key", interactive or not |
| **Hub** (deterministic, no AI) | Where the *orchestrator itself* runs: an online, non-draining node with a free slot and an allowed account with headroom. Subscriptions are preferred over the paid API key, then the most headroom, then the least load |
| **Orchestrator** (AI, via Hub MCP) | Plan, decomposition, and node + model for every sub-task, each with a stated reason in the log |
| **Hub guardrails** (always) | Account scope, local node policy, quota, concurrency caps, approvals, no account switching for running sessions |

Choosing an allowed account for a *new* sub-task is fine. Moving a *running* session to another
personal account is never automatic. "Pin manually" stays as an advanced option.

## 14.2 Participants

A task can span nodes, and a node can run many agents at once. The session view groups every
agent of the task tree by node, with the orchestrator's node first:
- **orchestrator / session**: AI Fleet sessions (Hub state);
- **subagent**: Claude Code `Task`/agent tool calls inside a session, derived from stream-json
  messages that carry `parent_tool_use_id` (field observed in spike #1);
- **background**: background shell commands started by the agent.

Each row shows its state, current activity, elapsed time and an ETA (elapsed × (1 − p) / p).
Node session slots (local policy) count sessions; subagents run inside their session's slot.

## 14.3 Orchestrator failure handling

Principles: child sessions are independent Hub sessions on their own nodes. The orchestrator
checkpoints its plan and decisions to the Hub, and the Hub (not the orchestrator's machine) is
the source of truth.

| Failure | What happens |
|---|---|
| Orchestrator node unreachable (network) | Children keep running (orphan policy `continue`; `pause` is optional). Their events and reports accumulate in the Hub. If the node returns within the grace period, the orchestrator reads the backlog by cursor and continues |
| Unreachable past the grace period (prod e.g. 10 min) | **Automatic handoff only to the same account on another node** (no account change). A new orchestrator starts from a **handoff brief** built from Hub state: goal, constraints, plan, children and their states, pending requests, last checkpoint. Children are re-attached. If no same-account node exists, the user is asked |
| Handoff to a different personal account | User decision only (guardrail: no automatic account switching) |
| Old orchestrator comes back after a handoff | The Hub cancels the stale copy, so there is never duplicate orchestration (same as the zombie rule for sessions) |
| Orchestrator node process restarts | Durable agent state (V3) → `paused (recovery)` → `--resume <native id>` on the same node |
| Orchestrator's account out of quota | It pauses and resumes at reset; children on other accounts continue. Manual handoff to another account is possible |
| Orchestrator stuck or looping | To build: a Hub watchdog (no progress for N min, repeated identical tool calls, token/child/depth budgets) → pause + notify |
| Crash between "decide" and "spawn" | To build: `session_create` takes an idempotency key per plan step, so a resumed or handed-off orchestrator can't spawn duplicates |
| Hub down | Children continue in mode A (they don't need the Hub); the orchestrator's MCP calls retry |

Why a brief and not a transcript copy: a brief is portable across nodes, accounts and agents
(Claude, Codex) and has no dependence on another machine's local session files. Copying a
Claude Code transcript to another machine is unverified and not planned.

## 14.4 Human input: approvals, replies and questions

Two request types, one inbox:

| Type | UI | Claude Code mechanism (documented) |
|---|---|---|
| **Permission** (run a command, push, spend API budget…) | Approve · Deny · **Send reply** (a single free-text response instead of approve/deny) | Deny + `message`: "Claude sees this message and may adjust its approach" (documented for `canUseTool`). Allow may carry `updatedInput` |
| **Question with choices** (`AskUserQuestion`) | 1–4 questions, 2–4 options each, single or multi-select, "Other" free text, optional note | Return `updatedInput: { questions, answers }`; `answers[questionText]` = label, multi-select joined with ", " (or an array). Optional free-form `response`. "Other" is added by the app |

Blocking vs non-blocking, both shown in the UI:
- **Session waiting** — a deferred tool call. Recommended mechanism: a `PreToolUse` hook returns
  `permissionDecision: "defer"`; the run ends with `stop_reason: "tool_deferred"`; after the human
  answers, resume the session (no prompt) and the hook returns `allow` + `updatedInput`. No process
  is kept waiting and there is no timeout; this fits our `--resume` model (validated in spike #1).
- **Agent keeps working** — the orchestrator asks through the Hub MCP (e.g. before using the API
  key for one sub-task) and keeps coordinating everything else.

Alternatives and caveats:
- `canUseTool` (Agent SDK) and `--permission-prompt-tool` (CLI, MCP tool) block while waiting.
  The input schema of the prompt tool is not documented; HTTP MCP calls hit an idle timeout of
  ~5 min by default (`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`), so they are unsuitable for human waits.
- In `-p` mode `AskUserQuestion` exists only when a permission host is configured;
  `--permission-prompts none` removes it. It is not available inside subagents.
- **Verify in spike #2 (V6, needs approval):** the defer → resume → `updatedInput.answers` round
  trip with AskUserQuestion, and the deny-message feedback via the CLI.
- **Codex:** unverified. Until verified, its approval prompts map to the permission type, and a
  question is answered as a free-text reply.
