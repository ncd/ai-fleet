# 17. Proposal — O9 Stats from verified sources only

Status: **proposal only.** Nothing is implemented. Owner decision D22 keeps Stats out of O8.
The Stats screen in the mock PWA uses invented numbers (`ui/js/mock.js`). This milestone replaces it with numbers that have a named, verified source.

## 17.1 Rules

1. **Every number names its source** and its verification level. The PWA shows both on hover.
2. **No personal transcripts are ever collected.**
   - No Claude Code transcript files are read: not from `~/.claude*/projects`, not from the AI sessions' own profiles.
   - No prompt or response text is aggregated into statistics.
   - Only counters that AI Fleet already receives for its own sessions are used.
3. **Only fleet work is counted:** sessions and tasks started through the Hub. The owner's own interactive Claude Code use is out of scope.
4. **Git numbers come from GitHub, never from the node.** They are read through the read-only Read Integration (O8d) at Hub-verified SHAs (`diff_base_sha…remote_head_sha`, `merge_sha`).
5. **Numbers are aggregated in the Hub.** Nodes send no statistics of their own beyond the events they already send.

## 17.2 Verification levels

| Level | Meaning | Example |
|---|---|---|
| **V1 Hub record** | Created by the Hub itself | Task created, attempts, approvals, instructions sent, pauses and cancels |
| **V2 CLI-reported** | Reported by the AI CLI through the node, in stream-json, for a session the Hub dispatched; not independently checked | Tokens per turn (input, output, cache), model per turn, quota windows |
| **V3 GitHub-verified** | Read by the Hub from GitHub at a verified SHA | Lines added and removed, files changed, commits, PR state, CI result, merged |

Numbers from transcripts, from node-computed git stats, or estimated by an AI are not allowed.

## 17.3 Metrics (proposal)

| Metric | Definition | Source | Level |
|---|---|---|---|
| Busy time per day | Sum of session time spent `running` | Hub session state history | V1 |
| Jobs and tasks | Created, completed, failed, cancelled; attempts per task; handovers | Hub tables | V1 |
| Tokens by model | Sum of per-turn usage, grouped by the model from the turn's `init` event | Session `usage` and `auth` events | V2 |
| Price-weighted model share | The same, weighted (output 5×, cache read 0.1×), labelled "estimate" | V2 data plus a published price table | V2 (estimate) |
| Quota use | Latest 5-hour and 7-day windows per account | CLI `rate_limit_event` | V2 |
| Lines, files, commits | From GitHub compare at `diff_base_sha…remote_head_sha` for published task branches, and at `merge_sha` once merged | GitHub (O8d) | V3 |
| Merge rate | Merged ÷ published task branches | GitHub PR and merge state | V3 |
| CI pass rate | Checks passing at the reviewed SHA | GitHub checks | V3 |
| Rework | Lines changed again by a later fleet commit in the same job, within N days (GitHub compare between verified SHAs) | GitHub | V3 |
| Owner interventions | Instructions sent, approvals answered, pauses and cancels, per job | Hub | V1 |
| Tokens per merged line | V2 tokens of a job ÷ V3 merged lines of that job | V2 ÷ V3 | Mixed, labelled as such |

### 17.3.1 The reference app's Stats screen, metric by metric

The reference app most likely computes these from Claude Code transcript files plus local git. AI Fleet gets equivalent numbers **without transcripts**:
- tool-call, turn and denial counts come from the CLI's live stream-json, which the driver already parses for fleet sessions;
- git numbers come from GitHub at verified SHAs.

| Reference card | AI Fleet definition (counts only, never content) | Source | Level |
|---|---|---|---|
| **Models** (share of tokens, weighted by price) | Per-turn usage grouped by the `init` model; price-weighted share labelled "estimate" | stream-json `usage` and `init` | V2 |
| **Lines written** (+added / −removed, commits, files) | GitHub compare at `diff_base_sha…remote_head_sha` per published task branch, and at `merge_sha` once merged | GitHub (O8d) | V3 |
| **Rework** (lines rewritten after the AI wrote them) | Lines from a fleet commit that a later fleet commit in the same job (or a merge within N days) changes again, via compare between verified SHAs | GitHub | V3 |
| **Feedback rate** (how often you had to correct it) | Turns that followed an **owner instruction** (`session_send`, `task_send`) ÷ all turns | Hub instructions and turns | V1 |
| **Stops** | Owner pauses and cancels of running sessions | Hub | V1 |
| **Denied** | Tool calls the CLI refused by permission rules, counted per turn: the `permission_denials` count in the `result` event, or tool results flagged as denied. Count only. *To verify in a real run: the sanitized fixtures do not keep this field.* | stream-json | V2 |
| **Work per message** (lines per message, tool calls per message) | V3 merged (or published) lines ÷ turns; and the `tool_use` block count ÷ turns (the driver counts tool-call blocks and keeps only the number) | V3 ÷ V1 and V2 | Mixed, labelled |
| **Tokens per line** | V2 tokens of the sessions that produced a published branch ÷ V3 lines on that branch | V2 ÷ V3 | Mixed, labelled |

What stays out (owner decision D22):
- the owner's **own** interactive Claude Code sessions, because counting them would need their transcript files;
- any metric that needs to read message text (for example, sorting messages into "corrections" by their content). The AI Fleet "feedback rate" is therefore defined by owner instructions, not by reading what was said.

New driver counters (O9a), sent in the existing per-turn `usage` event:
- `toolCalls`: the number of `tool_use` blocks;
- `permissionDenials`: a number;
- `numTurns`: from `result.num_turns`.

No tool names, inputs or outputs are added.

## 17.4 Privacy and security

- Statistics are stored as counters and aggregates in the Hub. No message text, file content or diff text is stored for Stats. Diffs stay on GitHub and are fetched on demand.
- Each tenant sees only its own statistics. A job token cannot read Stats.
- Retention: raw usage events follow the existing event retention; daily aggregates are kept for up to 13 months (configurable).

## 17.5 Plan

| ID | Scope |
|---|---|
| **O9a** | Driver counters (`toolCalls`, `permissionDenials`, `numTurns`; numbers only); aggregation tables (daily per tenant, account, model and job) from Hub events (V1, V2); backfill where events exist |
| **O9b** | GitHub-verified Git stats per task and job from O8d data (V3); refresh on verification and on merge |
| **O9c** | MCP `stats_get` (owner only), each value with its source and level |
| **O9d** | LIVE PWA Stats page replacing the mock: range filter; each card shows source and level; mixed metrics labelled |
| **Tests** | Fixtures for usage events and the fake GitHub; prove that no transcript path is read (the filesystem access is checked in tests); a number with no source cannot be rendered |

Depends on O8d (GitHub Read Integration) for every V3 metric. O9a and O9c could start earlier using only V1 and V2 data.
