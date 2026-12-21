# 16. Plan — O8 Git Workspaces (plus Orchestrate in the PWA)

Status: **plan only.** Nothing is implemented. No GitHub App, deploy key or token has been created, and nothing is pushed or merged.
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
- **Credentials:**
  - Git credentials are used only by the agent's own Git subprocesses: an SSH key file via `GIT_SSH_COMMAND`, or a credential helper. They are never placed in the AI session's environment.
  - The existing scrub also removes `SSH_AUTH_SOCK`, `GH_TOKEN`, `GITHUB_TOKEN` and `GIT_ASKPASS` from AI sessions.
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
  private_key_enc TEXT NOT NULL,      -- AES-GCM (secrets.ts), never returned by any API
  repos TEXT NOT NULL,                -- repos the installation can read (refreshed from GitHub)
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
```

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
  - Administration: read, **only if** we decide to verify branch rules (open question Q4).

  It is installed **only on allowlisted repos**. Its private key stays only in the Hub, encrypted with the master key. Installation tokens are short-lived and only in memory.
- **Verifier.** It polls, because the Hub is not publicly reachable and so cannot receive webhooks:
  - right after a `push` claim, then with backoff;
  - for open PRs and CI, every N minutes;
  - it respects GitHub rate limits.

  Results are stored with `verified_at`. A GitHub outage leaves states unverified; it never produces a false "published".
- **Diff and CI in the PWA** come from GitHub's compare and checks APIs at the verified SHAs, never from node uploads.
- **Repo scope = node allowlist ∩ App installation ∩ the job grant.** The Hub refuses to dispatch a Git task for a repo outside all three, and the node refuses it too.

## 16.6 Approvals for outward-facing changes (D8, D16)

- **Ordinary operations:**
  - Publishing `fleet/<job>/<task>`: automatic when the task allows it, enforced by the node's refspec guard and GitHub branch rules.
  - **Opening a PR, merging, or pushing to `main`:** always an approval in the Inbox, showing repo, branch, `diff_base_sha…remote_head_sha` and CI state. The approval is bound to the exact SHA and expires.
- **The Hub never executes these operations.** After approval, the operation is done by:
  - **Phase 1 (recommended):** **the owner**, in GitHub (one-click links from the Inbox: compare/open-PR and merge). The Hub verifies the outcome. No node holds `pull_requests:write`, and no AI session can reach a credential that opens or merges PRs.
  - **Later (decision Q1):** a node with a **separate publisher credential**, executing a one-time, SHA-bound grant from the Hub. This becomes possible only once AI sessions are isolated from node credentials (Q2).
- **Push to `main` is never automated in phase 1.** It is either the owner's merge, or a later approved grant.

## 16.7 Security model

| Asset | Where it lives | Who can use it |
|---|---|---|
| Node write credential (push `fleet/**`) | The node: an SSH deploy key per repo (recommended) or a fine-grained PAT, in a 0600 file or the keychain | Only the agent's own Git subprocesses |
| Docker read-only deploy key | The container's own volume (not host credentials) | The container's agent, fetch only |
| GitHub App private key | Hub, encrypted (secrets.ts) | The Hub verifier only, read-only scopes |
| Owner GitHub account | The owner | Opening PRs and merging (phase 1) |

Guardrails in depth:
1. The node's local policy: repo allowlist, access level, and the refspec guard (`refs/heads/fleet/**` only, no force push, no tags).
2. The Hub's dispatch checks: allowlist ∩ installation ∩ grant, and a verified `base_sha`.
3. **GitHub rulesets (an owner precondition before G2):**
   - on `main`: require a PR, block force pushes and deletions;
   - on all branches except `fleet/**`: restrict creations, updates and deletions for non-bypass actors (deploy keys and bots), with the owner as the only bypass actor.

   A leaked fleet credential can then only touch `fleet/**`.
4. Hub verification of every remote claim.
5. Approvals bound to a SHA, with expiry.

## 16.8 Threat model (O8 additions)

| ID | Threat | Impact | Mitigation | Residual |
|---|---|---|---|---|
| TG1 | A prompt-injected AI session reads the node's Git credential (same OS user) | Push to `fleet/**`; worse without rulesets | Credential used only by the agent's subprocesses; env scrub; **rulesets limit it to `fleet/**`**; no PR or merge permission on nodes (phase 1); deploy key scoped to one repo | **Same-user file access remains** until AI sessions run as a separate OS user (Q2) |
| TG2 | A node (compromised or buggy) claims a push that did not happen, or reports the wrong SHA | Fake progress; dependents build on missing code | **D15:** the Hub verifies the ref, SHA and ancestry on GitHub; dependents use `remote_head_sha` only | None for state; the claim is shown as unverified |
| TG3 | A node pushes to `main`, a non-fleet branch, a tag, or force-pushes | Code tampering | Agent refspec guard; GitHub rulesets; the verifier flags unexpected refs it can see | Depends on rulesets being in place (verified if Q4 allows) |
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
  - the AI session environment contains no Git credentials (canary credential file plus env check).
- **Docker e2e:** the container clones over `git daemon` with a read-only key and stays `local_committed`.
- **UI checks:** headless Chrome for Orchestrate, Sessions/Advanced and Git state on the job page.
- **G2 (needs owner approval):**
  - create a test repo, the read-only GitHub App and deploy keys, and set up the rulesets;
  - run one orchestrated change: the Mac publishes `fleet/<job>/<task>`, the Hub verifies, the owner reviews and merges in GitHub, the Hub verifies `merged`.

## 16.11 Milestones

| ID | Scope | Depends on |
|---|---|---|
| **O8.0** | PWA: Orchestrate button; Sessions → Advanced manual run with per-node drivers | — |
| **O8a** | Contracts and schema: task `git` spec, `git_workspaces`, `capabilities.git`, Git events; node repo allowlist; Hub scope checks | O8.0 not required |
| **O8b** | Node Git engine: bare cache, worktree per task from `base_sha`, safe config, agent commit after the turn (`local_committed`), secret scan, env scrub of Git credentials | O8a |
| **O8c** | Publish: push `fleet/<job>/<task>` with the node credential, refspec guard, `push` claim; read-only nodes never publish | O8b |
| **O8d** | GitHub Read Integration: App auth (JWT → installation token, read-only), verifier (ref, SHA, ancestry, compare), PR and CI polling; fake GitHub in tests | O8a |
| **O8e** | Dependencies by verified SHA; orchestrator brief and tools (`task_create.git`, Git fields in `task_result`); job grant lists repos | O8c, O8d |
| **O8f** | Review and merge flow: SHA-bound approvals, owner-executed PR and merge (phase 1), Hub-verified `reviewed` and `merged` | O8d |
| **O8g** | PWA Git state: branch, verification, diff and CI from GitHub | O8d |
| **G2** | Real GitHub run (approval: test repo, read-only App, deploy keys, rulesets) | O8a–O8g |

## 16.12 Open questions for the owner

1. **Who executes PR, merge and `main` after approval?** *Recommended for phase 1:* the owner in GitHub, with one-click links. The alternative is a node publisher credential with SHA-bound grants, later.
2. **AI isolation from node credentials on the Mac.** *Recommended before write-enabled G2:* run AI sessions as a separate macOS user. That user would need its own Claude login of the same Max account. The alternative is the same OS user, accepting TG1, mitigated by rulesets plus a deploy key per repo.
3. **Mac write credential type.** *Recommended:* an SSH deploy key per repo with write access (blast radius of one repo). The alternative is a fine-grained PAT with Contents: write on allowlisted repos.
4. **Should the Hub verify GitHub rulesets** (needs App Administration: read), or should rulesets be an owner checklist item? *Recommended:* verify them, since it is still read-only.
5. **Commit identity for fleet commits:** a name and noreply email such as `ai-fleet (<node>)`, and whether to sign commits (SSH signing with the node key).
6. **Verifier polling cadence:** for example 10 s after a push claim with backoff to 5 min, and 5 min for open PRs and CI.
