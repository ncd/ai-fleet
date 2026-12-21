# 16a. O8a — Git contracts, schema and scope checks (implementation plan)

Status: **revision 2 — APPROVED_WITH_CHANGES and implemented** (decisions in §0). Based on the approved O8 plan (`c607683`, `docs/plan-o8-git-workspaces.md`) and on O8.0 being done (`eef5ac5`).
No GitHub App, PAT or deploy key is created, GitHub is not contacted, G2 is not run, and nothing is pushed or merged.

## 0. Owner decisions (approval with changes)

| # | Decision | Implemented as |
|---|---|---|
| O8a-1 | Every Git task needs an explicit `job.allowedRepos`; owner-created jobs too (`job_create.allowedRepos`). Scope = node ∩ installation ∩ job grant; any missing or empty scope fails closed. | `repoScopeGap` (src/shared/git.ts), checked at `task_create` and again before every attempt. Job tokens: job grant ∩ the token's own `allowedRepos`. Supersedes Q3. |
| O8a-2 | Branch built by the Hub as `fleet/<full-job-uuid>/<task-id>`; neither caller nor node may choose it. | `taskBranch`; `git.branch`/unknown keys refused at `task_create`; the guard refuses claims naming another branch; the node re-validates the shape (`policy:branch`). Supersedes Q2. |
| O8a-3 | Full transition guard. Nodes may only claim `workspace_ready`, `local_committed`, `publish_claimed`; every verified state is set only by the Hub / later verifier. | `src/hub/git-guard.ts` (§2a). |
| O8a-4 | `github_integration` is schema only: no credential, no key, no active integration. | Table without any key column; no API writes it (tests insert fixture rows). |
| O8a-5 | `base_sha` nullable, but no dispatch without a valid SHA. | Dispatch gate in `startAttempt` (`isSha`), wait reason `GIT_BASE_WAIT`. |
| O8a-6 | Accept SHA-1 and SHA-256. | `isSha`: 40 or 64 lowercase hex. |

## 2a. Transition guard (specification)

Node claims (`type: 'git'` events) are sanitized to a fixed set of fields (kind, repo, branch, base/head/parent SHA, counts, stage, reason); anything else is dropped. Then:

| Kind | Allowed from | Condition | Result |
|---|---|---|---|
| `workspace` | `pending` | `baseSha` = the Hub's `base_sha` | `workspace_ready` |
| `commit` | `workspace_ready`, `local_committed`, `publish_claimed` | `parentSha` = current head (or base); `headSha` ≠ parent | `local_committed`, head = `headSha` |
| `push` | `local_committed` | `headSha` = current head | `publish_claimed` |
| `sync`, `completion`, `failed` | any | — | recorded, no transition |

Always refused (audited `git.claim_refused` / `git.event_rejected`): unknown kinds (including any verified-state name), another repo or branch, malformed SHAs, claims from a session that is not the task's current attempt, not live, not on the claiming node, or of another tenant. Replays are refused by the chain (stale parent/head) and by `(session, seq)` deduplication. `remote_published`, `publish_unverified`, `reviewed`, `merged`, `failed`, `abandoned` are never reachable from a node event.

## 1. Goal and scope

**Goal:** lay down the Git contracts the later milestones build on, and make every repo/branch decision **fail closed**, before any node runs Git.

In scope (O8 plan 16.11 and 16.13, row O8a):
1. The **task `git` spec**: `{ repo, baseRef, publish: 'none' | 'branch' }`, validated, with the branch computed by the Hub.
2. The **`git_workspaces` table** with every field from D14 (`base_sha`, `head_sha`, `remote_head_sha`, `diff_base_sha`) and the state machine from 16.4. The Hub stores it; only allowed transitions are applied.
3. **`capabilities.git`** reported by nodes, from local policy only: repo and access level, no secrets. Sanitized by the Hub.
4. **Git events** (`type: 'git'`): the contract, plus Hub ingestion with a **transition guard**. Node claims can only reach `workspace_ready`, `local_committed` or `publish_claimed`, never a verified state.
5. **The node's repo allowlist** in local policy, enforced in `checkAssignment`: repo, access and branch.
6. **Hub scope checks**: repo ∈ node allowlist ∩ installation repos ∩ job grant; the branch name `fleet/<job>/<task>` validated on both sides.
7. **The dispatch gate**: a Git task never gets a session without a Hub-resolved `base_sha`. Resolving it is O8d, so **in O8a Git tasks never dispatch**. They wait with an explicit reason.

**Out of scope:** everything that runs Git or talks to GitHub (see §7).

## 2. Changes by file (planned)

| File | Change |
|---|---|
| `src/shared/git.ts` (new) | Pure validators, shared by the Hub and the agent: `normalizeRepo` (canonical `github.com/<owner>/<name>`, lowercase owner/name match, no scheme, credentials, `.git`, port, path traversal or lookalike hosts); `taskBranch(jobId, taskKeyOrId)`; `isValidFleetBranch` (git `check-ref-format` rules plus the `fleet/<uuid>/<key>` shape); `isSha` (40-hex SHA-1, and 64-hex SHA-256 per decision Q4); `scopeRepos(nodeRepos, installationRepos, grantRepos)`. |
| `src/shared/types.ts` | `TaskGitSpec { repo; baseRef; publish }`. Hub-set `SessionSpec.git?: { repo; branch; baseSha; publish }` (like `inputs` and `role`, never accepted from tool input). `NodeCapabilities.git?: { version: string \| null; repos: { repo; access: 'read' \| 'push-fleet' }[] }`. `AgentEventType` gains `'git'`. `JobGrant.allowedRepos?: string[]`. |
| `src/hub/store.ts` | Additive migration: a `git_workspaces` table (16.3; `base_sha` nullable until resolved, see Q5) with a unique index per task. A `github_integration` table, **schema only** (see Q1): `tenant_id, app_id, installation_id, repos, created_at, updated_at`. No private-key column in O8a (added in O8d). No data migration. |
| `src/hub/hub.ts` | `createTask` accepts `git`: validate and normalize the repo, check scope (Q3 for owner jobs), compute the branch, insert a `git_workspaces` row (`pending`), audit. `startAttempt` gate: no `base_sha` → `queued` with `wait_reason = "git: base commit not resolved — GitHub Read Integration (O8d) not configured"`, no session. `eligibleNodes` filter: the node must advertise the repo with sufficient access (`read` for `publish: none`, `push-fleet` for `branch`), as a preparation (not reachable in O8a). `sanitizeCapabilities` adds `git` (allowlisted fields only). `applyNodeEvent` handles `git` events with the transition guard plus audit of refused claims. `taskView` and `task_result` include `git` (state and SHAs, read-only). `orchestrate` accepts `allowedRepos` into the job grant. `capabilities()` (`fleet_capabilities`) shows the node's Git repos and access. |
| `src/hub/tools.ts` | Schema additions: `task_create.git`, `orchestrate.allowedRepos`. No new tools. |
| `src/agent/policy.ts` | `LocalPolicy.git?: { repos: { repo, access }[] }`. `checkAssignment` refuses `policy:repo` (not allowlisted), `policy:repo_access` (publish without `push-fleet`) and `policy:branch` (invalid branch). |
| `src/agent/agent.ts` | `hello` reports `capabilities.git` from policy (normalized) plus a `git --version` probe (argv only, as in O1) when Git repos are configured. An allowed Git assignment fails with `git_engine_unavailable`: O8a has no engine, and this is unreachable in practice because of the Hub gate. |
| `src/agent/main.ts` | Config docs for `policy.git.repos`. No credential field exists or is accepted. |
| `test/git-contracts.test.ts` (new) | See §4. |
| `docs/plan-o8-git-workspaces.md` | Status note for O8a, and the documented deviation (Q5). |

Unchanged: the PWA, the session lifecycle, existing tools and behaviour for non-Git tasks, Docker configs (no repos configured, so no Git capability), mode B.

## 3. Dependencies and prerequisites

- **Done:** O0–O7, G1, O8.0. The approved O8 plan with D1–D25.
- **No external dependency:** no GitHub, no credentials, no network. The `git` binary is only probed for its version, and only on nodes with configured repos.
- **Needed from the owner:** decisions Q1–Q5 (§6). The recommended defaults are used if approved as-is.

## 4. Acceptance criteria and tests

**Acceptance criteria (O8 plan 16.13, row O8a, made concrete):**
1. `task_create` with `git` validates the repo (canonical form), `baseRef` and `publish`. Bad input → `invalid_spec`. The branch is **computed by the Hub** as `fleet/<jobId>/<taskKey|taskId>`; callers cannot set it.
2. Repo outside node allowlist ∩ installation repos ∩ job grant → refused (`repo_not_allowed`, naming which set excluded it). With no integration configured, every Git task is refused (`git_unavailable`), which is fail closed.
3. A Git task **never gets a session without `base_sha`**. In O8a it waits with the explicit reason; I1/I2/I5 invariants still hold.
4. `capabilities.git` contains only `version` and `{repo, access}`. Any extra field (token, path, URL with credentials) is dropped. `fleet_capabilities` shows it.
5. Git events: node claims move a workspace only along `pending → workspace_ready → local_committed → publish_claimed`. Claims of `remote_published`, `reviewed` or `merged`, out-of-order or foreign-session claims, and malformed SHAs are refused and audited.
6. The node refuses an assignment whose repo is not in its allowlist, whose publish needs `push-fleet` it lacks, or whose branch is invalid, **before** anything else.
7. `SessionSpec.git` cannot be injected through `session_create` or `task_create` input (Hub-set only).
8. Tenant and job isolation for everything above. Job tokens are limited to `grant.allowedRepos`.
9. Regression: default suite, `test:ext`, Docker e2e, the 7-step demo and `live-orchestrate` all stay green; typecheck clean.

**Test plan (`test/git-contracts.test.ts`, no network):**
- **Validators (unit):**
  - repo normalization accepts `github.com/o/r` and case variants, and rejects `https://…`, `git@…`, `github.com.evil.com/o/r`, `github.com/o/r.git`, `github.com/o/../r`, credentials in the URL, unicode lookalikes and overly long names;
  - branch builder and validator against `check-ref-format` rules (`..`, `@{`, `.lock`, trailing `.`, control characters, `//`), the shape `fleet/<uuid>/<key>`, and the cross-check with `git check-ref-format` (real binary, local only);
  - SHA formats;
  - scope intersection, including empty sets.
- **Schema:** fresh DB and old-DB migration create both tables idempotently; existing rows untouched.
- **Hub:**
  - `task_create.git` validation;
  - refusals per scope set (node allowlist, installation fixture row, job grant via job token);
  - `git_unavailable` with no integration;
  - computed branch;
  - injection attempts (branch or `SessionSpec.git` in input);
  - the dispatch gate: no session row ever, the wait reason shown, other tasks unaffected.
- **Capabilities:** a real agent reports Git repos from policy; a forged `hello` with extra fields or credentials is sanitized (canary token never stored); non-Git nodes are unchanged.
- **Events:** allowed claim sequence; forged verified-state claims refused and audited; foreign-session and other-tenant claims refused; malformed SHAs refused.
- **Node:** forged assignments → `policy:repo`, `policy:repo_access`, `policy:branch`, in that order before any work.
- **Isolation:** another tenant and another job's token see nothing.

## 5. Security risks and rollback

| Risk | Mitigation in O8a |
|---|---|
| Repo spoofing through lax parsing (lookalike hosts, `.git`, case, credentials in a URL) | One strict validator in `src/shared/git.ts` used by both the Hub and the node; a canonical form stored; adversarial unit cases |
| Branch or ref injection | The branch is built by the Hub from validated ids; `check-ref-format` rules plus a shape check; re-validated on the node |
| Node claims treated as truth | Transition guard: nodes can never set `remote_published`, `reviewed` or `merged`; refusals audited (D15) |
| Secrets leaking through capabilities or events | Allowlisted fields only; canary tests; no credential field anywhere in the contract (D6) |
| A Git task running before its base is verified | The dispatch gate requires a Hub-resolved `base_sha`; nothing resolves it in O8a, so Git tasks cannot run |
| The schema later needs changes | The tables are additive and unused by existing paths |

**Rollback:** revert the O8a commit. The tables are additive and empty in practice (Git tasks are refused without an integration, and no API writes `github_integration`), so leaving them in an existing database is harmless. No data migration and no config change on the nodes, Docker or the Hub env.

## 6. Decisions still needed

| # | Question | Recommendation |
|---|---|---|
| Q1 | Create `github_integration` in O8a (schema only, no key, filled only by test fixtures), or wait for O8d? | **O8a, schema only.** It lets the installation part of the scope check be implemented and tested now; the key column comes in O8d. |
| Q2 | Exact branch form | **`fleet/<full job UUID>/<task key or task id>`.** Unique without collision handling, about 60 characters. |
| Q3 | Repo scope for jobs the owner creates directly (no job token, no grant) | **Node allowlist ∩ installation** (the owner is the authority). Job tokens are always limited to `grant.allowedRepos`, and an absent list means no Git for the token. |
| Q4 | Accept SHA-256 object IDs (64 hex) as well as SHA-1? | **Accept both in validators;** GitHub uses SHA-1 today. |
| Q5 | `git_workspaces.base_sha` NOT NULL (as in 16.3) or nullable until the Hub resolves it? | **Nullable,** with the dispatch gate requiring it. This is a documented deviation from 16.3; the row exists from task creation, so the PWA and API can show "waiting for base commit". |

## 7. O8a does not cross into later milestones

| Not in O8a | Milestone |
|---|---|
| Git engine: bare cache, worktrees, clone/fetch, agent commit, secret scan, credential env scrub | O8b |
| macOS users `fleet-node` / `fleet-ai`, sudo launcher, UID self-check | O8b2 |
| Push, refspec guard execution, real push claims | O8c |
| GitHub App auth, any GitHub API call, `base_sha` resolution, verifier, ruleset check (D23–D25) | O8d |
| Dependencies by `remote_head_sha`, orchestrator brief and tool behaviour for Git | O8e |
| Review, PR and merge flow | O8f |
| Any PWA change for Git state | O8g |
| Real GitHub runs | G2-ro / G2 |

O8a adds no GitHub client code, no credential handling and no Git command beyond `git --version` (plus `git check-ref-format` in a local test).
