# 5. Orca Adapter

Orca is a strong executor: it already manages agent CLIs, per-host **managed
agent accounts**, git worktrees, chat and terminal agent sessions, transcripts,
and its own lightweight orchestration. AI Fleet should *use* these, not
duplicate or depend on them structurally.

> Verified against the local Orca CLI **1.4.314** (`orca agent-context --json`,
> command schema v1, 441 commands). Re-verify on each Orca upgrade. The
> adapter's contract tests check the schema (see "Drift control").

## 5.1 Integration principle

```
AI Fleet (canonical Task/Run state)
   └─ fleetd ── OrcaExecutor ── spawns `orca … --json` on the SAME host ──► local Orca runtime
```

- **Local CLI only.** fleetd calls the `orca` CLI on its own machine. AI Fleet
  does **not** use Orca's remote pairing (`orca serve` + `environment add`) as
  its control channel. That channel grants paired clients terminal access, has
  its own trust model and would couple AI Fleet's security to Orca's. Orca
  remote pairing stays something a user may choose independently.
- **AI Fleet owns state.** Orca IDs (worktree id, `orca_session_id`, terminal
  handle) go into `Run.externalRefs.orca` and are used only to attach, read,
  send and cancel.
- **No Orca orchestration Runs as the source of truth.** Orca's
  `orchestration run-*`/`task-*`/`dispatch` are for agents coordinating
  agents *inside* one Orca host. AI Fleet can optionally mirror a task into
  them later (for in-Orca visibility), but it never reads state back from them.

## 5.2 Mapping

| Executor port | Orca CLI (all with `--json`) | Notes |
|---------------|------------------------------|-------|
| `probe()` | `orca status`, `orca agent installed`, `orca account list`, `orca repo list` | Gives Orca runtime readiness, available agent ids, accounts (`system` = provider's own login) and known repos |
| account selection | `orca account select --agent <a> --account <id>` | ⚠️ **Host-global**: it affects every later launch on that host. Serialize "select + launch" under a per-agent lock in fleetd, and restore the previous selection afterwards. Ask Orca for a per-launch `--account` flag (open item) |
| `start()` with isolation `worktree` | `orca worktree create --name fleet-<runId> --repo <sel> --base-branch <ref> --agent <a> --model <m> --effort <e> --prompt <text> --surface chat` | `--surface chat` gives a readable conversation plus `agent send`. Use `--retry-request <runId>` for idempotent creation |
| `start()` in an existing workspace | `orca agent launch --agent <a> --worktree path:<p> --prompt … --surface chat` | Only when local policy allows `in_place` |
| `events()` | Poll `orca agent read <sessionId> --limit N` (diff by entry) and `orca agent show <sessionId>` for state | Start with polling (2–5 s). Later: Orca agent lifecycle hooks (`orca agent hooks`) to push instead of poll |
| `send()` | `orca agent send <sessionId> <text>` then `orca agent wait <requestId> --timeout 600` | `wait` exit codes: 0 done, 2 timed_out, 1 other |
| `cancel()` | `orca terminal close --worktree <sel> --all` (or a single terminal handle) | Then optionally `orca worktree rm` per the retention policy |
| `attach()` | `orca agent show <sessionId>` | Works across fleetd restarts; Orca persists the sessions |
| result / artifacts | `git diff` in the worktree, plus the last assistant message from `agent read` | The summary becomes `Run.summary`; the diff becomes an `Artifact(kind=diff)` |

Usage and cost: Orca does not expose per-run token cost through these commands.
Record `usage.source = "unknown"` for Orca runs at first, and treat cost
tracking as best effort.

## 5.3 Headless hosts

- On Linux servers and VMs: run `orca serve` under systemd
  (`--bind 127.0.0.1`, `--no-pairing`, or `--refuse-public`). fleetd talks
  to it through the local CLI.
- On macOS without a desktop login, Orca serve needs
  `ORCA_SERVE_RUNTIME=orcad`. fleetd's probe should detect this and report
  `executor.orca.runtime = "needs_desktop_login"`.
- Account login (`orca account add`) is **interactive and per-host by
  design**. AI Fleet can prompt the user ("run `orca account add --agent
  codex` on *vm-1*"; Codex device auth works from another browser) but never
  automates it with captured credentials.

## 5.4 Avoiding lock-in

1. The `Executor` port plus a conformance suite (api-contracts.md §4).
2. `CliExecutor` is implemented by M7 at the latest (`claude -p …
   --output-format stream-json`, `codex exec --json`), so every task kind runs
   without Orca.
3. `TaskSpec` contains no Orca concepts. Orca-only options go under
   `spec.executorHints.orca` and are ignored by other executors.
4. Agent and model ids are AI Fleet's own registry, mapped per executor
   (Orca's `agent models` output feeds the mapping).

## 5.5 Drift control

- Pin a supported Orca version range in fleetd. The probe reports the version,
  and out-of-range versions show a warning.
- A CI job runs `orca agent-context --json` (from a fixture or a live install)
  and asserts the commands and flags the adapter uses still exist.
- All Orca output parsing goes through zod schemas. An unknown shape produces
  `executor_error(orca_schema)`, never a silent misread.

## 5.6 Open questions for Orca

| # | Question | Why it matters |
|---|----------|----------------|
| O1 | Per-launch account selection instead of the host-global `account select`? | Concurrency safety across agents and runs |
| O2 | A push channel for agent turn and state changes (hooks → webhook or stdout stream)? | Replaces polling |
| O3 | Usage and cost per session via the CLI? | Cost reporting |
| O4 | Stable machine-readable approval / permission-request events from agents? | Mid-run approvals in the PWA |
