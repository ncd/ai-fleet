# 16a. O8a — Git contracts, schema and scope checks (implementation plan, as built)

Status: **revision 3 — implemented; review fixes applied** (review of `b85bcba`: APPROVE_WITH_CHANGES, fixes in §0a).
Based on the approved O8 plan (`c607683`, [plan-o8-git-workspaces.md](plan-o8-git-workspaces.md)) and on O8.0 (`eef5ac5`).
No GitHub App, PAT or deploy key is created, GitHub is not contacted, G2 is not run, and nothing is pushed or merged.
Roadmap context: [development-plan.md](development-plan.md) · tasks: [implement-backlog.md](implement-backlog.md) · decisions: [decision-log.md](decision-log.md).

## 0. Owner decisions (approval with changes, revision 2)

| # | Decision | Implemented as |
|---|---|---|
| O8a-1 | Every Git task needs an explicit `job.allowedRepos`; owner-created jobs too (`job_create.allowedRepos`). Scope = node ∩ installation ∩ job grant; any missing or empty scope fails closed. | `repoScopeGap` (src/shared/git.ts), checked at `task_create` and again before every attempt. Job tokens: job grant ∩ the token's own `allowedRepos`. Supersedes Q3. |
| O8a-2 | Branch built by the Hub as `fleet/<full-job-uuid>/<task-id>`; neither caller nor node may choose it. | `taskBranch`; `git.branch`/unknown keys refused at `task_create`; claims must carry exactly the Hub-built shape and the workspace's own branch; the node re-validates the shape (`policy:branch`). Supersedes Q2. |
| O8a-3 | Full transition guard. Nodes may only claim `workspace_ready`, `local_committed`, `publish_claimed`; every verified state is set only by the Hub / later verifier. | `src/hub/git-guard.ts` + `Hub.applyGitClaimFor` (§2a). |
| O8a-4 | `github_integration` is schema only: no credential, no key, no active integration. | Table without any key column; no API writes it (tests insert fixture rows). |
| O8a-5 | `base_sha` nullable, but no dispatch without a valid SHA. | Dispatch gate in `startAttempt` (`isSha`), wait reason `GIT_BASE_WAIT`. |
| O8a-6 | Accept SHA-1 and SHA-256. | `isSha`: 40 or 64 lowercase hex; one algorithm per chain (§2a). |

## 0a. Review fixes (revision 3)

| Finding | Fix |
|---|---|
| MAJOR-1 refused claims stored as events | A Git claim is evaluated **before** it is stored. Refused → audited (`git.claim_refused` / `git.event_rejected`), not stored, not in `session_events`/PWA/orchestrator, not counted in `accepted`. Duplicates `(session, seq)` are dropped silently. The claim `branch` must be a valid fleet branch (`isValidFleetBranch`); `stage`/`reason` are machine codes (`^[a-z][a-z0-9_:.-]*$`), free text is dropped. |
| MAJOR-2 no fencing per attempt | `git_workspaces.session_id` is bound by the Hub when it creates an attempt (`bindGitWorkspace`, compare-and-set). Binding resets node-claimed state to `pending` with `head_sha = NULL` and audits `git.workspace_reset`. Claims must come from the bound session (`not_the_workspace_attempt`) that is also the task's current, live attempt on the claiming node. A workspace in a Hub-set state (`remote_published`, `publish_unverified`, `reviewed`, `merged`, `failed`, `abandoned`) is never reset automatically: the task waits ("needs an owner decision (O8d/O8f)"). |
| MINOR-4 no CAS, mixed SHA algorithms | Claim writes are `UPDATE … WHERE id AND session_id AND state AND head_sha IS ? AND (node_id IS NULL OR node_id = ?)`; a lost race is refused as `concurrent_update`. Every SHA in a claim must use the base's algorithm (`sha_algorithm_mismatch`). |
| MINOR-5 capabilities leak repos | `fleet_capabilities` for a job token lists only repos in job grant ∩ token grant (none without a grant). The owner sees all. |
| MINOR-6 lax `baseRef` | Refused: `HEAD`/`*_HEAD`/`@`, `refs/…`, `fleet`/`fleet/…` (any case), and hex-only names of ≥ 7 characters that are not a valid lowercase full SHA (uppercase or abbreviated SHAs). |
| MINOR-8 doc drift | This revision: AC and file table match the code. |

Documented, not implemented in O8a (tracked in [implement-backlog.md](implement-backlog.md)):
- **MINOR-2 (TOCTOU) → O8d (`O8D-6`):** scope is checked when an attempt is created; placement re-checks only the node allowlist. Once grants or the installation can change (O8d), the Hub must re-validate job grant ∩ installation at placement, and define what happens to a running attempt whose grant or installation is revoked (recommended: cancel it and refuse its later claims; the node refuses `publish` through a fresh assignment check).
- **MINOR-3:** a job token's grant is always a subset of the job grant (the orchestrator's token is minted from it, and `task_create` intersects both). Before every attempt the Hub re-checks the **job** grant (the authority); the token grant is checked at `task_create`.
- **MINOR-1 (follow-up `O8A-F1`):** at `task_create` the node scope is the union over the tenant's nodes (any node, online or not, ignoring pins and `allowedNodeIds`). Placement is still fail closed; only the error is less precise.
- **MINOR-7 (follow-up `O8A-F2`):** no test opens a database created before O8a (the migration is additive `CREATE TABLE IF NOT EXISTS`). The agent refuses to start with an invalid `policy.git.repos` (intended, fail closed).

## 1. Goal and scope

**Goal:** lay down the Git contracts the later milestones build on, and make every repo/branch decision **fail closed**, before any node runs Git.

In scope:
1. The **task `git` spec**: `{ repo, baseRef, publish: 'none' | 'branch' }`, validated, with the branch computed by the Hub.
2. The **`git_workspaces` table** with every field from D14 (`base_sha`, `head_sha`, `remote_head_sha`, `diff_base_sha`), the attempt binding (`session_id`) and the state machine from 16.4.
3. **`capabilities.git`** reported by nodes, from local policy only: repo and access level, no secrets. Sanitized by the Hub.
4. **Git events** (`type: 'git'`): the contract plus Hub ingestion through the transition guard.
5. **The node's repo allowlist** in local policy, enforced in `checkAssignment`: repo, access, branch, base SHA.
6. **Hub scope checks**: repo ∈ node allowlist ∩ installation repos ∩ job grant.
7. **The dispatch gate**: a Git task never gets a session without a Hub-resolved `base_sha`. Nothing resolves it before O8d, so **in O8a Git tasks never dispatch**; they wait with an explicit reason.

**Out of scope:** everything that runs Git or talks to GitHub (§7).

## 2a. Transition guard (specification)

Node claims (`type: 'git'` events) are sanitized to a fixed set of fields: kind, repo (canonical), branch (exact fleet shape), base/head/parent SHA, file/insertion/deletion counts, stage and reason codes. Anything else is dropped. Then, in order:

1. The session must be the task's current attempt, the workspace must be bound to it, it must be live, and it must run on the claiming node (foreign nodes and tenants are refused earlier, `event.rejected_foreign_session`).
2. Repo and branch must equal the workspace's; every SHA must use the base's algorithm.
3. The kind decides:

| Kind | Allowed from | Condition | Result |
|---|---|---|---|
| `workspace` | `pending` | `baseSha` = the Hub's `base_sha` | `workspace_ready` |
| `commit` | `workspace_ready`, `local_committed`, `publish_claimed` | `parentSha` = current head (or base); `headSha` ≠ parent | `local_committed`, head = `headSha` |
| `push` | `local_committed` | `headSha` = current head | `publish_claimed` |
| `sync`, `completion`, `failed` | any | — | stored, no transition |

4. The write is compare-and-set against the row the guard read.

Only accepted claims are stored as session events. Refused claims are audited and invisible to the PWA and the orchestrator. Replays are refused by the chain (stale parent/head), by `(session, seq)` deduplication and by the attempt binding. `remote_published`, `publish_unverified`, `reviewed`, `merged`, `failed`, `abandoned` are never reachable from a node event.

**Attempt lifecycle:** each attempt starts its own chain. When the Hub creates an attempt for a Git task, it binds the workspace to the new session and resets `workspace_ready`/`local_committed`/`publish_claimed` to `pending` with no head (audited with the previous state and head). What happens to a branch that a previous attempt may already have pushed is decided in O8c/O8d (push with lease against the verified remote head).

## 2. Changes by file (as built)

| File | Change |
|---|---|
| `src/shared/git.ts` (new) | Pure validators shared by Hub and agent: `normalizeRepo`, `taskBranch(jobId, taskId)` (both UUIDs), `isValidFleetBranch` (`fleet/<uuid>/<uuid>` + ref rules), `isSafeRefName`, `isSha`, `sameShaAlgorithm`, `isValidBaseRef`, `repoScopeGap`. |
| `src/shared/types.ts` | `TaskGitSpec`, Hub-set `SessionSpec.git`, `NodeCapabilities.git`, `AgentEventType` `'git'`, `JobGrant.allowedRepos`. |
| `src/hub/store.ts` | Additive: `git_workspaces` (unique per task) and `github_integration` (schema only, no key column). |
| `src/hub/git-guard.ts` (new) | `sanitizeGitClaim`, `applyGitClaim`, `NODE_CLAIMABLE`, `ATTEMPT_RESETTABLE`. |
| `src/hub/hub.ts` | `job_create`/`orchestrate` `allowedRepos`; `createTask` validates `git`, checks scope, inserts the workspace; `startAttempt` gate (base SHA, resettable state, scope) and `bindGitWorkspace`; `eligibleNodes`/`pickAiAccount` filter by node allowlist; `applyNodeEvent` evaluates Git claims before storing them (`applyGitClaimFor`); `git` in `task_get`/`task_result`; `fleet_capabilities` shows `git` filtered by the caller's grant; `sanitizeRegistry` sanitizes `caps.git`. |
| `src/hub/tools.ts` | Schema additions: `job_create.allowedRepos`, `task_create.git`, `orchestrate.allowedRepos`. No new tools. |
| `src/agent/policy.ts` | `LocalPolicy.git.repos`; `checkAssignment` refuses `policy:repo`, `policy:repo_access`, `policy:branch`, `policy:base_sha`; `gitRepos` validates the allowlist. |
| `src/agent/agent.ts`, `main.ts` | `capabilities.git` from policy plus `git --version`; invalid allowlist → refuse to start; an allowed Git assignment fails with `git_engine_unavailable`. |
| `test/git-contracts.test.ts` (new) | See §4. |

Unchanged: the PWA, Docker configs (no repos configured, so no Git capability), mode B, lifecycle of non-Git tasks.

## 4. Acceptance criteria and tests

1. `task_create` with `git` validates `repo` (canonical), `baseRef` and `publish`; bad input → `invalid_spec`; unknown keys (e.g. `branch`) refused. The branch is computed by the Hub as `fleet/<jobId>/<taskId>`. — *validators, "the Hub builds the branch"*
2. A repo outside node allowlist ∩ installation ∩ job grant → `repo_not_allowed`, naming the excluding scope (`job grant`, `GitHub installation`, `node allowlist`). No installation row → refused as `GitHub installation`. — *"every Git task needs an explicit job grant"*
3. A Git task never gets a session without a valid `base_sha`; it waits with `GIT_BASE_WAIT`; non-Git tasks are unaffected. — *"never gets a session without a valid … base SHA"*
4. `capabilities.git` contains only `version` and `{repo, access}`; extra fields and credentials are dropped (canary never stored). `fleet_capabilities` shows it, filtered by the caller's grant. — *"forged hello", "job tokens use the job grant ∩ their own grant"*
5. Claims move a workspace only along §2a; refused claims are audited, not stored, not visible, not counted. — *"accepts the claim chain; refused claims …"*, pure guard tests
6. Each attempt has its own chain: a retry X → Y resets to `pending`, stale X claims are refused, Y cannot continue X's chain and builds its own. Hub-set states are never reset automatically. Writes are compare-and-set. — *"a retry X → Y …", "not live; compare-and-set", "Hub-set state"*, and the dispatch test (`task_retry` resets the binding)
7. The node refuses repo, access, branch and base-SHA violations before anything else. — *"O8a node"*
8. `SessionSpec.git` cannot be injected through `session_create` or `task_create`. — *"callers cannot set it or inject SessionSpec.git"*
9. Tenant and job isolation: another tenant's node and installation, other nodes' claims, job tokens limited to their grant.
10. Regression: default suite, `test:ext`, Docker e2e, live demo stay green; typecheck clean.

## 5. Security risks and rollback

| Risk | Mitigation |
|---|---|
| Repo spoofing through lax parsing | One strict validator in `src/shared/git.ts` used by Hub and node; canonical form stored |
| Branch or ref injection | Hub-built branch from UUIDs; ref rules plus shape check on Hub, node and every claim |
| Node claims treated as truth | Transition guard and attempt fencing; refused claims never stored; verified states Hub-only (D15) |
| Secrets in capabilities or events | Allowlisted fields and codes only; canary tests; no credential field anywhere (D6) |
| Git task running before its base is verified | Dispatch gate; nothing resolves `base_sha` in O8a |

**Rollback:** revert the O8a commits. The tables are additive and unused by other paths; leaving them in a database is harmless.

## 6. Decisions (resolved)

Q1 `github_integration` schema in O8a: yes (O8a-4). Q2 branch form: superseded by O8a-2. Q3 owner-job scope: superseded by O8a-1. Q4 SHA-256: accepted (O8a-6). Q5 nullable `base_sha`: yes (O8a-5), a documented deviation from 16.3.

## 7. O8a does not cross into later milestones

| Not in O8a | Milestone |
|---|---|
| Git engine: bare cache, worktrees, clone/fetch, agent commit, secret scan, credential env scrub | O8b |
| macOS users `fleet-node` / `fleet-ai`, sudo launcher, UID self-check | O8b2 |
| Push, refspec guard execution, real push claims | O8c |
| GitHub App auth, any GitHub API call, `base_sha` resolution, verifier, ruleset check, placement-time scope re-check | O8d |
| Dependencies by `remote_head_sha`, orchestrator brief and tool behaviour for Git | O8e |
| Review, PR and merge flow | O8f |
| Any PWA change for Git state | O8g |
| Real GitHub runs | G2-ro / G2 |

O8a adds no GitHub client code, no credential handling and no Git command beyond `git --version` (plus `git check-ref-format` in a local test).
