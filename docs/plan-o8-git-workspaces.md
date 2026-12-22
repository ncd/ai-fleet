# 16. Plan — O8 Git Workspaces (plus Orchestrate in the PWA)

Status: **plan only, revision 3: all decisions taken (D1–D25).** Nothing is implemented. No GitHub App, PAT or deploy key has been created, G2 has not run, and nothing is pushed or merged.
Builds on O0–O7 and G1 (`docs/proposal-orchestrator.md`).

## 16.1 Owner decisions this plan follows

| # | Decision |
|---|---|
| D1 | GitHub is the shared source of code. |
| D2 | Every task gets its own **git worktree** on its node. |
| D3 | Task branches are named `fleet/<job>/<task>`. |
| D4 | In phase 1, Docker nodes use a **read-only deploy key**. |
| D5 | A **local commit** and a **remote publish** are different things. |
| D6 | The Hub stores **no Git credentials**. Nodes do Git with their own credentials. |
| D7 | Each node has its own **repo allowlist** (local policy). |
| D8 | **PRs, merges and pushes to `main` need owner approval.** |
| D9 | **Hub artifacts are never a Git transport.** Code moves only through GitHub. |
| D10 | Nodes send Git events (workspace, sync, commit, push, completion) to the Hub. |
| D11 | The Hub has a **GitHub Read Integration** to verify remote branches, commits, diffs, PRs and CI. **GitHub is the source of truth for remote state.** |
| D12 | A **read-only GitHub App**, installed only on allowlisted repos. Its private key lives only in the Hub, and it has no write permission. |
| D13 | Change states are `local_committed`, `remote_published`, `reviewed` and `merged`. |
| D14 | The Hub stores `base_sha`, `head_sha`, `remote_head_sha` and `diff_base_sha`. |
| D15 | A node's push event is not trusted until the Hub has verified it on GitHub. |
| D16 | The Hub can never push code, create PRs or merge. |
| D17 | The top-bar **New task** becomes **Orchestrate**. Manual sessions move to **Sessions → Advanced**. |
| D18 | **Phase 1: the owner creates, reviews and merges PRs in GitHub.** The Hub only verifies the resulting state. *(answers former Q1)* |
| D19 | **Before any write-enabled G2, the AI node runs AI processes as a separate macOS user.** Same-OS-user access to Git credentials is a threat (TG17). **The Keychain is not treated as isolation.** *(answers former Q2)* |
| D20 | **Mac write credential: a dedicated fine-grained PAT** for the test repo: exactly one repository; Contents read/write (plus the mandatory Metadata read); an expiration date; no Administration, Workflows or other permissions. It never goes into the Hub, MCP, prompts, events or logs. *(answers former Q3)* |
| D21 | Docker nodes keep a **read-only deploy key**. |
| D23 | **A1 = a: the Hub verifies the `main` ruleset itself** through the read-only App with *Administration: read*. Before G2 the ruleset must be **Active** and include **require PR**, **block force push** and **block deletion**, with **no bypass actors**. If the Hub cannot read it, or cannot verify every condition, it **fails closed and refuses G2**. The App gets no write permission. |
| D24 | **A2 = a: commit author and committer are `AI Fleet (<node>)` with a dedicated noreply email**, never the owner's identity, and commits are **unsigned in phase 1**. Author and committer serve audit only; they are not an authentication mechanism. |
| D25 | **A3 = a: verification schedule.** Push verification at 5 s, 15 s, 45 s, then every 2 min; still unverified after 10 min → `publish_unverified`. PR and CI polling every 2 min while the job is open, every 15 min when inactive. **A verified state changes only with evidence from GitHub.** |
| D22 | **Stats are not part of O8.** They become a separate milestone, **O9**, which uses only data with a verified source and never collects personal transcripts (see `docs/plan-o9-stats.md`). |

## 16.2 Architecture

```
                 GitHub (source of truth for remote state)
          ▲ push fleet/<job>/<task>      ▲ read-only (GitHub App, installation token)
          │ (node's own credential)      │ refs · commits · compare · pulls · checks
 ┌────────┴─────────┐   git events   ┌───┴──────────────────────────┐
 │ Native Agent     │ ─────────────▶ │ Hub                          │
 │  bare cache/repo │   (claims)     │  git_workspaces (state, SHAs)│
 │  worktree/task   │ ◀───────────── │  verifier (polls GitHub)     │
 │  git policy      │   commands     │  approvals (SHA-bound)       │
 └──────────────────┘                └──────────────────────────────┘
```

- **The node is the only Git actor.** It runs `git fetch`, `git worktree add`, `git commit` and `git push` with its own credential, under its local policy.
- **The Hub only reads GitHub.** It verifies node claims and tracks state. It has no Git credential and no GitHub write permission, so it cannot push, open PRs or merge (D16).
- **Writes to the remote are rare and controlled:**
  - publishing a task branch, `fleet/<job>/<task>`;
  - opening a PR, merging, or pushing to `main`, which happens only after owner approval and never by the Hub (see 16.6).

### 16.2.1 On the node: cache, worktrees, safe Git

- **One bare cache per repo:** `<stateDir>/git/<owner>__<repo>.git`, fetched with the node's credential and locked per repo.
- **One worktree per task:** `git worktree add <workspaceRoot>/jobs/<job>/<task> -b fleet/<job>/<task> <base_sha>`. Each task starts from an exact SHA, never from a moving branch name.
- **Safe configuration** for every Git command the agent runs. Repository content is treated as untrusted:
  - `core.hooksPath=/dev/null` (repo hooks never run);
  - `protocol.file.allow=never` and `protocol.ext.allow=never`;
  - no submodule recursion;
  - `core.fsmonitor=false`;
  - no `filter.*`, `diff.*.textconv` or `merge.*.driver` from the repo;
  - `safe.directory` limited to fleet paths;
  - `GIT_TERMINAL_PROMPT=0`;
  - `GIT_CONFIG_NOSYSTEM=1` and a fleet-only global config.
- **Credentials (D20, D21):**
  - **Mac:** the fine-grained PAT is read only by the agent's own Git subprocesses, through a fleet credential helper. It runs with `GIT_CONFIG_NOSYSTEM=1` and a fleet-only config, so the user's global `credential.helper` (for example `osxkeychain`) is never used.
  - **Docker:** a read-only deploy key via `GIT_SSH_COMMAND` with `IdentitiesOnly=yes`.
  - The PAT is never in the Hub, MCP configs, prompts, events or logs. It is redacted wherever text leaves the node, and it is a canary in tests.
  - The existing scrub also removes `SSH_AUTH_SOCK`, `GH_TOKEN`, `GITHUB_TOKEN` and `GIT_ASKPASS` from AI sessions. This is defence in depth only: see 16.7.1 for the real boundary.
- **Commit after the turn:** when a task's turn ends, the **agent** (not the AI) stages the worktree, checks it, and commits with a fleet identity. The result is `local_committed` with `head_sha`.
- **Push is a separate, policy-gated step:**
  - `git push origin <head_sha>:refs/heads/fleet/<job>/<task>`;
  - no force push, no tags, and no ref other than `refs/heads/fleet/**` (enforced by a refspec guard in the agent);
  - the agent then emits a `pushed` claim.

### 16.2.2 Node capabilities (O1 registry extension; no credentials)

```jsonc
"git": { "version": "2.47.1",
  "repos": [ { "repo": "github.com/me/app", "access": "push-fleet" },   // read | push-fleet
             { "repo": "github.com/me/lib", "access": "read" } ] }
```

- Only the repo name and the access level are reported, never a key, token or path.
- **Docker nodes report `read` only in phase 1 (D4).** Their commits stay `local_committed` and are never published.

## 16.3 Data model (additive)

```sql
CREATE TABLE git_workspaces (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, job_id TEXT NOT NULL, task_id TEXT NOT NULL, session_id TEXT, node_id TEXT,
  repo TEXT NOT NULL,                 -- "github.com/owner/name", must be in the node's allowlist AND the App installation
  branch TEXT NOT NULL,               -- fleet/<job>/<task> (validated)
  base_ref TEXT, base_sha TEXT NOT NULL,       -- resolved and verified by the Hub on GitHub before dispatch
  head_sha TEXT,                      -- node-reported local commit (a claim)
  remote_head_sha TEXT,               -- Hub-verified tip of origin/<branch> on GitHub
  diff_base_sha TEXT,                 -- Hub-verified merge base used for the diff (normally = base_sha)
  state TEXT NOT NULL CHECK (state IN ('pending','workspace_ready','local_committed','publish_claimed','remote_published',
                                       'publish_unverified','reviewed','merged','failed','abandoned')),
  review_approval_id TEXT, reviewed_sha TEXT,  -- a review is bound to one exact SHA
  pr_number INTEGER, pr_state TEXT, ci_state TEXT, merge_sha TEXT,
  verified_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX git_ws_task ON git_workspaces (task_id);            -- one workspace record per task
CREATE TABLE github_integration (
  tenant_id TEXT PRIMARY KEY, app_id TEXT NOT NULL, installation_id TEXT NOT NULL,
  repos TEXT NOT NULL,                -- repos the installation can read (refreshed from GitHub)
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
```

- **App private key (DG-KEY = B, 2026-12-22):** the key is not in the database. It is a 0600 PEM file on the Hub host named by `FLEET_GITHUB_APP_KEY_FILE` (decision log A-18; runbook-operations.md §8). An earlier draft had a `private_key_enc` column here; it was never built.
- **Task spec** gains `git: { repo, baseRef, publish: 'none' | 'branch' }`. The Hub resolves `baseRef` to `base_sha` through the Read Integration, and the node gets the exact SHA.
- **Git events** use the existing `events` table: `type: 'git'` with `kind ∈ { workspace, sync, commit, push, completion, failed }`.
- Events carry SHAs, a branch, counts and file stats, but **no file content**. Diffs are read from GitHub.

## 16.4 States and trust rules

```
pending ─▶ workspace_ready ─▶ local_committed ─▶ publish_claimed ─▶ remote_published ─▶ reviewed ─▶ merged
                                     │                  │  (verify)          ▲  │ head moved
                                     │                  └▶ publish_unverified ┘  └──────────▶ remote_published
                                     └ Docker/read-only: stays local_committed (never published)
```

| Transition | Who | Trust rule |
|---|---|---|
| → `workspace_ready` | node event | Worktree at `base_sha`. `base_sha` was verified on GitHub before dispatch. |
| → `local_committed` | node event (`head_sha`) | This is a claim, labelled "local, unverified". Nothing downstream may consume it. |
| → `publish_claimed` | node `push` event | **Not trusted (D15).** The Hub starts verification. |
| → `remote_published` | **Hub verifier** | All of these must hold on GitHub: `refs/heads/fleet/<job>/<task>` exists, and its SHA equals the claimed `head_sha`; `base_sha` is an ancestor (compare API `status ∈ ahead/identical`); the commit's author is the fleet identity. The Hub sets `remote_head_sha` and `diff_base_sha` (the merge base). |
| → `publish_unverified` | Hub verifier | A missing branch, a different SHA, a non-descendant or a timeout. The owner sees why; no dependent may start. Verification retries with backoff, and only GitHub can resolve it. |
| → `reviewed` | owner approval | The approval is bound to `remote_head_sha` and records `reviewed_sha`. If the branch tip moves, the state returns to `remote_published` and the review is stale. |
| → `merged` | **Hub verifier** | GitHub shows the PR merged, or `main` contains the reviewed SHA (`merge_sha` recorded). A node claim alone never sets `merged`. |

- **Dependencies (D9).** A dependent task's `base_sha` is its dependency's **`remote_head_sha`**: it fetches that SHA from GitHub into its own worktree. A dependency that is only `local_committed` cannot be consumed. Hub artifacts are never used to move code.

## 16.5 GitHub Read Integration (D11, D12)

- **GitHub App, read-only.** Permissions:
  - Metadata: read;
  - Contents: read;
  - Pull requests: read;
  - Checks: read;
  - Commit statuses: read;
  - **Administration: read**, used only to verify the `main` ruleset (D23). It is read-only: the App can read repository settings, never change them.

  It is installed **only on allowlisted repos**. Its private key stays only in the Hub, encrypted with the master key. Installation tokens are short-lived and only in memory.
- **Verifier (D25).** It polls, because the Hub is not publicly reachable and so cannot receive webhooks:
  - **push claims:** checks at +5 s, +15 s, +45 s, then every 2 min. With no matching evidence after 10 min, the state becomes `publish_unverified` (with the last observation). It keeps checking every 15 min, so a late ref can still be verified;
  - **open PRs and CI:** every 2 min while the job is open; every 15 min once the job has had no state change for 30 min, or is closed with unmerged published branches;
  - one request queue per installation; it respects `Retry-After` and secondary rate limits; target use is under 2% of the installation's rate limit.

  **Evidence rule:** `remote_published`, `reviewed` (where it depends on the GitHub state), `merged`, the PR state and the CI state change only when a GitHub API response proves them. Each stored observation records `verified_at`, the endpoint and the observed SHA. Errors, timeouts, rate limits and outages never move a state forward; they are recorded and retried.
- **Diff and CI in the PWA** come from GitHub's compare and checks APIs at the verified SHAs, never from node uploads.
- **Repo scope = node allowlist ∩ App installation ∩ the job grant.** The Hub refuses to dispatch a Git task for a repo outside all three, and the node refuses it too.

### 16.5.1 Verifying the `main` ruleset (D23)

The Hub verifies, read-only, through the App installation token:

| Check | Source (GitHub REST) | Must be |
|---|---|---|
| Rulesets that apply to `main` | `GET /repos/{o}/{r}/rules/branches/main`, then `GET /repos/{o}/{r}/rulesets/{id}` for each ruleset it names (including rulesets inherited from an org) | At least one applies |
| Enforcement | ruleset `enforcement` | `active` for the rulesets that provide each rule below (`evaluate` and `disabled` do not count) |
| Require PR | rule `pull_request` | Present. The approval count may be 0, because the owner merges their own PR (D18) |
| Block force push | rule `non_fast_forward` | Present |
| Block deletion | rule `deletion` | Present |
| No bypass | `bypass_actors` of **every** ruleset applying to `main` | Empty. Any actor (role, team, app, deploy key, org admin) fails the check |
| Visibility | The response must include `bypass_actors`. **G2-ro showed it does not with Administration: read** (G2RO-F2). | If the field is absent, only an **owner attestation** of this exact ruleset version counts (DG-D23B, below). Otherwise, and on 403/404, the result is **unverifiable**, which also fails. |

- **Result:** `ruleset_verified` (with ruleset ids and `verified_at`), or `ruleset_unverified` (with the exact failing condition).
- **When it is checked:**
  - at G2 start: G2 **refuses to start** unless the result is verified and less than 5 minutes old;
  - again at each push verification and at merge verification;
  - every 15 min while a write-enabled job is open.

  If a later check fails, the job pauses further publishing (the node is told to stop pushing) and the owner is alerted.
- **Owner attestation (DG-D23B, 2026-12-22):** GitHub hides `bypass_actors` from a read-only App. The owner may attest that a ruleset has no bypass actors with `npm run hub -- attest-ruleset --repo … --ruleset … --confirm-no-bypass`.
  - **This is the owner's statement, not an API verification of `bypass_actors`.**
  - The attestation is stored on the Hub host (`<data dir>/ruleset-attestations.json`, 0600, no database). It is bound to the repo, the ruleset id, the ruleset's `updated_at`, the attestation time and the owner taken from the Hub's user record.
  - It is used only when the field is hidden. A visible bypass list always wins.
  - The Hub still verifies on GitHub that the ruleset applies to `main`, is active and provides the three rules.
  - The CLI attests only the exact `updated_at` the owner was shown (`--updated-at`). A ruleset with a different `updated_at` (an edit; that a bypass-list-only edit moves it is to be confirmed in G2-ro T10c), its deletion, an unreadable ruleset or a damaged attestation file makes the check fail (`attestation_stale`, `no_ruleset`, `unverifiable:*`, `attestation_file_invalid`). Publishing then stays gated until the owner checks and attests again. Every publishing decision reads the attestation file again, so a revoked entry takes effect at once.
  - The audit records which source each ruleset's "no bypass" came from (`api` or `owner_attestation`).
- **Legacy branch protection:** classic branch protection, if present, is reported for information only. It is never counted as meeting D23.
- **Integration only:** the Hub never creates, changes or repairs rulesets. If a ruleset is missing, the owner fixes it in GitHub.

### 16.5.2 Commit identity (D24)

- **Identity:** the node sets author and committer to `AI Fleet (<node>) <ai-fleet-<node>@noreply.invalid>`, a dedicated noreply address per node that is not linked to the owner's GitHub account. The pusher is still the PAT owner (TG18).
- **No signing in phase 1.**
- **Not a trust signal:** the Hub records the author and committer for audit and shows them in the PWA. Trust comes only from ref, SHA and ancestry evidence on GitHub (16.4).
- **Guard:** a commit whose author or committer is the owner's identity, or anything other than the node's fleet identity, is refused by the node before pushing. Verification flags it if one appears.

## 16.6 Approvals for outward-facing changes (D8, D16)

- **Ordinary operations:**
  - Publishing `fleet/<job>/<task>`: automatic when the task allows it, enforced by the node's refspec guard and GitHub branch rules.
  - **Opening a PR, merging, or pushing to `main`:** always an approval in the Inbox, showing repo, branch, `diff_base_sha…remote_head_sha` and CI state. The approval is bound to the exact SHA and expires.
- **The Hub never executes these operations.** After approval, the operation is done by:
  - **Phase 1 (decided, D18):** **the owner**, in GitHub (one-click links from the Inbox: compare/open-PR and merge). The Hub verifies the outcome. No node holds `pull_requests:write`, and no AI session can reach a credential that opens or merges PRs.
  - **Later (a future decision; phase 1 is fixed by D18):** a node with a **separate publisher credential**, executing a one-time, SHA-bound grant from the Hub. This becomes possible only once AI sessions are isolated from node credentials (D19).
- **Push to `main` is never automated in phase 1.** It is either the owner's merge, or a later approved grant.

## 16.7 Security model

| Asset | Where it lives | Who can use it |
|---|---|---|
| Mac write credential (D20) | A fine-grained PAT, one repo, Contents read/write, with expiry, in a 0600 file owned by the **`fleet-node`** macOS user | Only the agent's Git subprocesses running as `fleet-node`. Never the `fleet-ai` user (16.7.1) |
| Docker read-only deploy key | The container's own volume (not host credentials) | The container's agent, fetch only |
| GitHub App private key | Hub, encrypted (secrets.ts) | The Hub verifier only, read-only scopes |
| Owner GitHub account | The owner | Opening PRs and merging (phase 1) |

Guardrails in depth:
1. The node's local policy: repo allowlist, access level, and the refspec guard (`refs/heads/fleet/**` only, no force push, no tags).
2. The Hub's dispatch checks: allowlist ∩ installation ∩ grant, and a verified `base_sha`.
3. **GitHub rulesets (an owner precondition before write-enabled G2):** on `main`, require a PR, block force pushes and deletions, and allow **no bypass actors**. The owner still merges through the PR UI.
   - Because the Mac credential is the owner's PAT (TG18), a rule restricting "non-fleet branches" would bind the owner too, so it is optional in the dedicated test repo.
   - What stays guaranteed: a leaked PAT cannot change `main`, and the node's refspec guard keeps the agent itself on `fleet/**`.
   - The Hub verifies this ruleset itself and fails closed (D23, 16.5.1).
4. Hub verification of every remote claim.
5. Approvals bound to a SHA, with expiry.

### 16.7.1 OS-user isolation of AI processes on the Mac (D19)

Two dedicated macOS users. Neither is the owner's personal account:

| User | Runs | Can read | Cannot read |
|---|---|---|---|
| `fleet-node` | The Native Agent: Hub connection, Git cache and worktrees, commit, push, the PAT | Its state dir, the PAT file (0600), the worktrees | The owner's home and Keychain, `fleet-ai`'s home |
| `fleet-ai` | AI CLI processes only (Claude Code), started by the agent through a narrow `sudo` rule (one fixed launcher command, no shell) | Its own home and Claude login, and the task worktree it is given (group-writable) | The PAT, `fleet-node`'s state dir and Keychain, other worktrees |

- **Claude login:** `fleet-ai` needs **its own Claude Code login to the same Claude Max account** (one person, one subscription). The login probe (`claude auth status`) runs as `fleet-ai`.
- **Worktrees:**
  - each task's worktree is owned by `fleet-node`, with group `fleet-work` and mode 2770;
  - `fleet-ai` is in `fleet-work` only while a turn runs; alternatively a per-task group is used;
  - the bare cache and `.git` internals stay `fleet-node`-only (0700). The worktree's `.git` file points to them, and `fleet-ai` cannot reach them, so it can edit files but cannot run Git operations against the cache.
- **The agent commits after the turn, as `fleet-node`.** Before committing it re-checks the worktree: no symlink escapes, no new hooks, a size limit and a secret scan.
- **Why the Keychain is not isolation:**
  - A process running as the *same* user can call `git credential fill` or `security find-internet-password`. The osxkeychain helper is the same signed binary that the user already allowed with "Always Allow", so Keychain ACLs do not stop it.
  - The same user can also read 0600 files and attach to its own processes.
  - Only a different OS user, a container or a VM is a boundary. Hence D19.
- **Until D19 is in place:** no write-enabled run. A read-only G2 dry run is allowed, with no PAT on the machine.

## 16.8 Threat model (O8 additions)

| ID | Threat | Impact | Mitigation | Residual |
|---|---|---|---|---|
| TG1 | A prompt-injected AI session tries to use the node's Git credential | Push to the test repo | **D19: AI runs as `fleet-ai`, the PAT belongs to `fleet-node`**; credential helper isolated from the global config; env scrub; PAT limited to one repo, Contents only, with expiry; GitHub ruleset on `main`, verified by the Hub (D23) | A local privilege escalation from `fleet-ai` to `fleet-node`, which needs an OS bug |
| TG2 | A node (compromised or buggy) claims a push that did not happen, or reports the wrong SHA | Fake progress; dependents build on missing code | **D15:** the Hub verifies the ref, SHA and ancestry on GitHub; dependents use `remote_head_sha` only | None for state; the claim is shown as unverified |
| TG3 | A node pushes to `main`, a non-fleet branch, a tag, or force-pushes | Code tampering | Agent refspec guard; GitHub rulesets; the verifier flags unexpected refs it can see | Depends on rulesets being in place (verified by the Hub, D23) |
| TG4 | Work on a repo that is not allowlisted | Data exfiltration or tampering | Node allowlist ∩ App installation ∩ job grant, checked by both the Hub and the node | — |
| TG5 | The GitHub App private key is stolen from the Hub | Read access to allowlisted repos | Read-only scopes; encrypted at rest; installation limited to allowlisted repos; rotation runbook | Confidentiality of those repos |
| TG6 | Malicious repo content: hooks, filters, submodules with `file://`, fsmonitor, LFS smudge | Code execution on the node | Safe Git config (16.2.1); no submodule recursion; LFS off by default | Build and test commands a task runs on purpose (existing script-runner policy) |
| TG7 | Symlinks or paths in a checkout escape the worktree | Reading or writing outside the workspace | Worktree under the policy root; the agent's commit step refuses staged symlinks pointing outside; workspace confinement (O2b rules) | — |
| TG8 | Stale review: the branch moves after approval | Unreviewed code merged | `reviewed_sha` bound to the approval; the tip moving resets the state to `remote_published`; merge verification checks the reviewed SHA | — |
| TG9 | Branch or ref name injection | Writing to an unexpected ref | `fleet/<job>/<task>` built by the Hub from validated ids/keys (`[A-Za-z0-9._-]`), checked again by the node | — |
| TG10 | The AI commits secrets | Credential leak to GitHub | Pre-commit secret scan in the agent (patterns plus a size limit); GitHub push protection recommended | Novel secret formats |
| TG11 | Cross-task interference in a shared clone | Wrong code in a task | One worktree per task from an exact SHA; per-repo lock on the bare cache; cleanup per a retention policy | — |
| TG12 | Code smuggled through Hub artifacts | Bypasses GitHub as the source of truth | D9: Git tasks never resolve artifact inputs into the worktree; dependencies use SHAs only | — |
| TG13 | The Docker read-only deploy key leaks | Read access to one repo | Read-only, one repo per key, rotatable, in the container's own volume only | Confidentiality of that repo |
| TG14 | An approval or grant is replayed | Unintended merge or push | One-time, SHA-bound, expiring grants; verification checks the SHA | — |
| TG15 | GitHub outage or rate limit | Delays | States stay unverified; backoff; never a false positive | Availability |
| TG16 | An orchestrator abuses Git tools | Unwanted repos or branches | The job grant lists repos; job-token tools cannot approve or merge; tool lockdown (G1) | — |
| TG17 | **Same-OS-user access:** an AI process running as the same macOS user as the credential (before D19, or if the setup is misconfigured) reads the PAT via a 0600 file, `git credential fill` or the osxkeychain helper (an already "Always Allow"-ed binary), `security find-internet-password`, the environment, or by attaching to the agent process | Full use of the PAT: push to any branch of the test repo, and to `main` if rulesets allow the owner | **No write-enabled run without D19.** The node refuses to load a PAT if its AI launcher would run as the same UID: it checks the effective UID of `fleet-ai` against the agent's UID at startup and fails closed. One repo, Contents only, with expiry; rotation runbook; ruleset without bypass, verified by the Hub (D23). **The Keychain is explicitly not counted as a control.** | If D19 is skipped: complete exposure of the PAT, limited only by its scope and expiry |
| TG19 | **The ruleset changes after verification** (TOCTOU): someone disables it, adds a bypass actor, or removes a rule | A leaked PAT could change `main` | Re-verified at G2 start (at most 5 min old), at every push and merge verification, and every 15 min during write-enabled jobs; a failed re-check pauses publishing and alerts the owner (D23) | A window of up to 15 min between checks, mitigated by the agent's refspec guard (`fleet/**` only) |
| TG20 | **The App's Administration: read is abused** (stolen private key) | Repository settings and rulesets of allowlisted repos become readable | Read-only; installed only on allowlisted repos; key encrypted in the Hub; rotation runbook | Settings confidentiality (no write possible) |
| TG21 | **Forged or spoofed commit identity** (an author claiming to be the fleet, or the owner) | Misleading audit | D24: author is audit only; trust only from ref, SHA and ancestry; the node refuses non-fleet identities; the PWA marks the pusher as "PAT owner" | Audit accuracy for commits made outside the fleet |
| TG22 | **A GitHub outage, rate limit or bad response pushes a state forward** | False "published", "merged" or "CI green" | D25 evidence rule: only successful responses that match the expected SHAs move states; errors are recorded and never inferred as success | Delays while GitHub is unavailable |
| TG18 | **The PAT acts as the owner's identity**, so GitHub cannot tell fleet pushes from owner pushes, and the commit author is self-declared | A leaked PAT inherits the owner's ruleset bypass; "authored by the fleet identity" proves nothing | Rulesets on `main` with **no bypass actors** (the owner still merges PRs in the UI); the Hub never relies on the author field for trust, only on ref, SHA and ancestry; PAT expiry and rotation | Pushes to non-`main` branches of the test repo. `main` is protected only while the verified ruleset holds (D23, TG19) |

## 16.9 PWA: Orchestrate instead of New task (D17)

- **Top bar:** the **Orchestrate** button opens the goal dialog (the existing `orchestrate` flow). The orchestrator decides nodes and drivers, which is the product direction.
- **Sessions → Advanced: "Run a script on a node"** (the old New task, kept for debugging):
  - lists only nodes that offer the selected driver;
  - takes the driver from the node's capabilities instead of a fixed `script-runner`;
  - is labelled as a manual, non-orchestrated session.

  This fixes the mismatch where choosing the Mac (`claude-code` only) still showed `script-runner` and then got rejected.
- **The job page gains Git state per task:**
  - repo and branch;
  - `local_committed` (unverified) vs `remote_published` (verified, with time);
  - `reviewed` and `merged`;
  - the diff from GitHub compare;
  - CI status;
  - links to GitHub.

## 16.10 Test strategy (no real GitHub, no credentials until G2)

- **A GitHub stand-in for tests:**
  - local **bare repos** served by `git daemon` (read-only) and `git http-backend` (push), so Git runs over real transports;
  - a **fake GitHub API** implementing refs, commits, compare, pulls and check-runs, backed by those bare repos;
  - real `git` binary, no network.
- **Unit tests:**
  - branch and ref validation;
  - refspec guard;
  - safe-config builder;
  - repo-scope intersection;
  - the state machine (every transition plus the forbidden ones).
- **Integration tests** (real agents, real git):
  - a worktree per task from `base_sha`;
  - commit after the turn → `local_committed`;
  - push → claim → verified `remote_published` with correct `remote_head_sha` and `diff_base_sha`;
  - a dependent fetches by SHA;
  - a read-only (Docker) node stays `local_committed` and can never publish.
- **Negative and security tests:**
  - a forged push event (no ref, wrong SHA, non-descendant) → `publish_unverified`, no dependent starts;
  - pushes to `main`, a tag, force pushes and non-fleet refs refused by the node;
  - a repo not allowlisted is refused by both the Hub and the node;
  - repo hooks, filters and `file://` submodules never execute;
  - symlink escape refused;
  - a planted secret blocks the commit;
  - the branch moving after review → review stale;
  - a replayed grant is refused;
  - no artifact is used as a Git transport;
  - the AI session environment contains no Git credentials (canary credential file plus env check);
  - **OS-user isolation (D19), on a macOS test host or CI runner with two users:** as `fleet-ai`, reading the PAT file, running `git credential fill`, querying the Keychain and reading the bare cache must all fail; the agent refuses to start with a PAT when the launcher UID equals the agent UID;
  - the PAT canary never appears in events, logs, MCP configs, prompts or Hub tables.
- **Docker e2e:** the container clones over `git daemon` with a read-only key and stays `local_committed`.
- **UI checks:** headless Chrome for Orchestrate, Sessions/Advanced and Git state on the job page.
- **G2 (needs owner approval, and D19 completed for the write-enabled part):**
  - create a test repo, the read-only GitHub App and deploy keys, and set up the rulesets;
  - run one orchestrated change: the Mac publishes `fleet/<job>/<task>`, the Hub verifies, the owner reviews and merges in GitHub, the Hub verifies `merged`.

## 16.11 Milestones

| ID | Scope | Depends on |
|---|---|---|
| **O8.0** | PWA: Orchestrate button; Sessions → Advanced manual run with per-node drivers | — |
| **O8a** | Contracts and schema: task `git` spec, `git_workspaces`, `capabilities.git`, Git events; node repo allowlist; Hub scope checks | O8.0 not required |
| **O8b** | Node Git engine: bare cache, worktree per task from `base_sha`, safe config, agent commit after the turn (`local_committed`), secret scan, env scrub of Git credentials | O8a |
| **O8b2** | OS-user isolation (D19): `fleet-node` / `fleet-ai` launcher via a narrow sudo rule, worktree groups, UID self-check that fails closed, setup and rotation runbook (no credential created by AI Fleet) | O8b |
| **O8c** | Publish: push `fleet/<job>/<task>` with the node credential, refspec guard, `push` claim; read-only nodes never publish | O8b |
| **O8d** | GitHub Read Integration: App auth (JWT → installation token, read-only), verifier (ref, SHA, ancestry, compare), PR and CI polling; fake GitHub in tests | O8a |
| **O8e** | Dependencies by verified SHA; orchestrator brief and tools (`task_create.git`, Git fields in `task_result`); job grant lists repos | O8c, O8d |
| **O8f** | Review and merge flow (D18): the owner creates, reviews and merges PRs in GitHub; the Inbox gives SHA-bound links (compare / open PR); the Hub verifies `reviewed` (bound to the SHA) and `merged` | O8d |
| **O8g** | PWA Git state: branch, verification, diff and CI from GitHub | O8d |
| **G2-ro** | Real GitHub, **read-only**: test repo, read-only App, Docker deploy key; clone, worktree, local commit and Hub verification of `base_sha` (no PAT on the machine) | O8a–O8d |
| **G2** | Real GitHub, **write-enabled**: the PAT (D20) under `fleet-node` with D19 in place; publish `fleet/<job>/<task>`, Hub verifies, the owner opens, reviews and merges, Hub verifies `merged` | O8a–O8g, O8b2 |

## 16.12 Decisions

All decisions are taken (D1–D25). There are no open questions for O8. O9 (Stats) stays a separate item.

## 16.13 Acceptance criteria

Applies to every milestone: no Hub write access to GitHub, no Git credential in the Hub, MCP, prompts, events or logs, existing tests stay green, and no real GitHub configuration is changed by AI Fleet.

| Milestone | Acceptance criteria |
|---|---|
| **O8.0** | The top bar has **Orchestrate** (goal dialog, `orchestrate`). **Sessions → Advanced** runs a manual session; it lists only nodes offering the chosen driver and takes the driver from node capabilities. Choosing a node without `script-runner` never offers it. Checked in headless Chrome. |
| **O8a** | `git` task spec, the `git_workspaces` table (all SHA fields from D14), `capabilities.git` (no secrets) and Git events exist. The Hub refuses a repo outside node allowlist ∩ installation ∩ job grant; the node refuses a repo outside its allowlist. The branch name `fleet/<job>/<task>` is validated on both sides. |
| **O8b** | One worktree per task at an exact `base_sha`. Safe Git config: no repo hooks, filters, `file://` submodules or fsmonitor run (tested). The agent commits after the turn with the D24 identity → `local_committed`. Secret scan blocks a planted secret. AI session env has no Git credential (canary). |
| **O8b2** | `fleet-node` and `fleet-ai` macOS users per 16.7.1. As `fleet-ai`: reading the PAT file, `git credential fill`, Keychain queries and the bare cache all fail. The agent refuses to load a PAT when the launcher UID equals the agent UID (fail closed). Setup and rotation runbook. |
| **O8c** | Push only `refs/heads/fleet/<job>/<task>`, no force push, no tags (refused otherwise). A non-fleet author/committer is refused before push. Read-only nodes never push. The node's push claim leads to `publish_claimed`, never further. |
| **O8d** | App auth (JWT → installation token, read-only permissions only, including Administration: read). **D25 schedule:** verified at 5/15/45 s then every 2 min; `publish_unverified` after 10 min with the last observation; late refs still verified. PR and CI every 2 min while open, 15 min when inactive. States move only on matching GitHub evidence; forged claims, wrong SHAs, non-descendants, errors and rate limits never move them. **Ruleset check (D23):** passes only for an Active ruleset with pull_request, non_fast_forward and deletion rules and no bypass actors; every other case is reported as the exact failing condition. |
| **O8e** | A dependent task's `base_sha` is its dependency's `remote_head_sha`; a dependency that is only `local_committed` blocks it. The orchestrator brief and tools carry the Git spec; `task_result` shows Git state and SHAs. No Hub artifact is used as a Git transport. |
| **O8f** | The Inbox shows SHA-bound compare / open-PR links. The owner creates, reviews and merges in GitHub (D18). `reviewed` is bound to the SHA and goes stale when the branch moves. `merged` is set only from GitHub evidence. |
| **O8g** | The PWA shows repo, branch, `local_committed` (unverified) vs `remote_published` (verified, with time), reviewed, merged, the diff from GitHub compare, CI state, ruleset status, and author shown as audit-only. |
| **G2-ro** | Against the real test repo, read-only (no PAT on the machine): the App reads refs and verifies `base_sha`; the Docker read-only key clones; work stays `local_committed`; the ruleset check result is reported. Execution plan: plan-g2ro.md. As built, the Docker image cannot use a deploy key (R-3), so the recommended run uses a Mac host node with the same read-only policy. |
| **G2** | Only with O8b2 done **and** a fresh `ruleset_verified` (≤ 5 min). The Mac publishes `fleet/<job>/<task>` with the PAT under `fleet-node`; the Hub verifies `remote_published` within the D25 schedule; the owner opens, reviews and merges; the Hub verifies `merged`. G2 refuses to start if any precondition fails. |

## 16.14 Tests added for D23–D25

- **Ruleset verification (fake GitHub API):** each of these makes G2 refuse to start and names the reason:
  - no ruleset;
  - enforcement `evaluate` or `disabled`;
  - a missing `pull_request`, `non_fast_forward` or `deletion` rule;
  - a bypass actor (role, team, app, deploy key or org admin) on any applying ruleset;
  - `bypass_actors` absent from the response (missing Administration: read);
  - 403, 404 or a timeout;
  - an inherited org ruleset carrying a bypass;
  - a result older than 5 min.

  Only the full set passes. A ruleset changed to failing mid-job pauses publishing.
- **Commit identity:** commits carry `AI Fleet (<node>)` and the noreply email; an owner-identity or foreign author or committer is refused before push. The Hub never uses the author for trust: a forged fleet author on a wrong SHA stays unverified.
- **Verifier schedule (fake clock):** checks happen at 5/15/45 s and then every 2 min; at 10 min the state is `publish_unverified`; a ref appearing at 12 min is still verified. PR and CI cadence is 2 min while open and 15 min when inactive. `Retry-After` is honoured.
- **Evidence rule:** a 5xx, 403 rate limit, malformed JSON, or a SHA mismatch never changes a verified state. A merged PR whose merge commit does not contain `reviewed_sha` is not `merged`.

## 16.15 Remaining risks (after D1–D25)

1. **TG17 before O8b2 is done:** without the two macOS users, the PAT would be fully exposed to AI processes. *Control:* no write-enabled run until O8b2 passes, and the UID self-check fails closed.
2. **TG18 / TG19:** the PAT is the owner's identity, so `main` is protected only by the verified ruleset. There is a window of up to 15 min between re-checks. Branches other than `main` in the test repo are not protected beyond the agent's refspec guard.
3. **Local privilege escalation** from `fleet-ai` to `fleet-node` (an OS bug) would expose the PAT. *Limits:* scope (one repo, Contents) and expiry.
4. **GitHub App private key in the Hub (TG5, TG20):** read access to allowlisted repos and their settings if it is stolen. No write.
5. **The owner merges what they review:** the PWA shows a SHA-bound diff and CI, but the quality of the review is human.
6. **Availability:** GitHub outages and rate limits delay verification. States stay unverified rather than wrong.
7. **Unverified assumptions about GitHub's API** (field names, the visibility of `bypass_actors` with Administration: read, inherited rulesets). These must be confirmed in G2-ro before G2. If they differ, the check fails closed.
