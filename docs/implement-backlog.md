# Implement backlog — AI Fleet

Status: living document. Roadmap: [development-plan.md](development-plan.md) · decisions: [decision-log.md](decision-log.md).

Each task is sized for one implement → test → review pass and lands as one commit on its milestone branch (A-1).

**States:**
- `READY`: dependencies are done.
- `BLOCKED(x)`: waits for x.
- `NEEDS_OWNER_DECISION(x)` (formerly `GATE`): needs an owner decision; only this task and its direct dependents wait.
- `IN_PROGRESS`
- `DONE (sha)`

**Fields per task:**
- **Goal**
- **Files**
- **Deps**
- **AC**: acceptance criteria
- **Tests**
- **Security/compat**
- **Done when**: everything in **Common DoD** below, plus anything listed on the task.

**Common DoD (every task):**
- typecheck clean;
- default suite green;
- the task's tests green;
- `test:ext`, Docker e2e and `demo:live --check` green when the task touches their area;
- self-review of the diff (security, compatibility, frozen contracts);
- docs updated;
- backlog state updated.

No task may:
- contact real GitHub;
- create or use real credentials;
- run a real AI CLI;
- push or merge.

## Summary

| ID | Title | State |
|---|---|---|
| O8A | Contracts, schema, scope checks | DONE (`b85bcba`) |
| O8A-R | Review fixes (fencing, refused claims, CAS, capability filter, baseRef) | DONE (`ba81375`) |
| O8A-F1 | Precise node scope at `task_create` | DONE |
| O8A-F2 | Migration test on a pre-O8a database | DONE |
| O8B-1 | Safe Git runner | DONE (`b454554`) |
| T-1 | Flaky V3 test: graceful-stop state assertion under load | DONE (`e3224f3`) |
| T-2 | Flaky O4 test: CLI cancel delayed by endpoint antivirus | DONE (`c911b72`) |
| O8B-2 | Test Git server (daemon + http-backend) | DONE (`22c8ac6`) |
| O8B-3 | Bare cache and fetch at an exact SHA | DONE (`c46b54a`) |
| O8B-4 | Worktree per task | DONE (`8636b67`) |
| O8B-4A | Agent Git never trusts files the AI can write (`.git` file, cache config) | DONE (`73080a5`) |
| O8B-5 | Secret scan and commit checks | DONE (`cacf73f`) |
| O8B-6 | Commit after the turn (D24 identity) | DONE (`e8ec218`) |
| O8B-7 | Session wiring: Git sessions end to end on a node | DONE (`bb26691`) |
| O8B-8 | Docker node with Git (read-only) | DONE (`7c025e9`) |
| O8D-1 | Fake GitHub API (test support) | DONE (`ea082d9`) |
| O8D-2 | App auth and key storage | SPLIT → O8D-2a / O8D-2b |
| O8D-2a | GitHub client and App auth (key from an injected provider) | DONE (`b0cff4e`) |
| O8D-2b | App key storage on the Hub (key file, DG-KEY = B) | DONE (`5354b4a`) |
| O8D-10 | Hub wiring | SPLIT → O8D-10a / O8D-10b |
| O8D-10a | Scheduled integration (`GitHubIntegration`, key from a provider) | DONE (`76710dd`) |
| O8D-10b | `hub main`: start the integration from the configured key | DONE (`5354b4a`) |
| O8D-3 | Installation repo refresh | DONE (`87c8f26`) |
| O8D-4 | `base_sha` resolution | DONE (`baa8bab`) |
| O8D-5 | Push verifier (D25) | DONE (`42e0506`) |
| O8D-6 | Placement-time scope re-check and revocation | DONE (`423f156`) |
| O8D-7 | Ruleset verification (D23) | DONE (`a5b847c`; test fix `289413d`) |
| T-3 | O8D-6 scope test raced placement under load | DONE (`289413d`) |
| O8D-8 | PR and CI polling | DONE (`8cf2833`) |
| O8D-9 | Merge verification | DONE (`f741e9c`) |
| O8C-1 | Refspec guard and push | DONE (`0aabf30`) |
| O8C-2 | Fleet credential helper and canary | DONE (`b04dbb5`) |
| O8C-2b | Docker read-only deploy key for fetch (D21, `GIT_SSH_COMMAND`) | DONE (`a9ad6c3`) |
| O8C-3 | Identity guard before push | DONE (`39e59a3`) |
| O8E-1 | Dependencies by `remote_head_sha` | DONE (`21b3d91`) |
| O8E-2 | Orchestrator brief and tools for Git | DONE (`865ffa3`) |
| O8F-1 | SHA-bound review approvals | DONE (`1ffe8fc`) |
| O8F-2 | Inbox compare / open-PR links | DONE (`d649e95`) |
| O8G-1 | PWA Git state on the job page | DONE (`4611e66`) |
| O8G-2 | Diff and CI from GitHub in the PWA | DONE (`7ee564b`) |
| O8H-1 | MVP Git flow end to end (fake GitHub) | DONE (`97f55fe`) |
| O8H-2 | Live demo: Git step on the fake GitHub (headless Chrome) | DONE (`680bf1b`) |
| T-4 | PWA job page: "up to undefined tasks" on direct jobs; Hub reviews labelled as the orchestrator's question | DONE (`e657089`) |
| O8B2-1 | AI launcher (run AI CLI as another user) | DONE (`7c8b9c7`) |
| O8B2-2 | UID self-check, fail closed | DONE (`3d08fe2`) |
| O8B2-3 | Worktree permissions for two users | DONE (`9d76ae7`) |
| O8B2-4 | Setup and rotation runbook | DONE (`abe2d3f`) |
| O8B2-5 | Per-turn CLI files and env readable by the AI user | DONE (`012bbe8`) |
| G2-RO | Real GitHub, read-only | NEEDS_OWNER_DECISION(DG-G2RO) |
| O8B2-S | Real macOS users on the Mac | NEEDS_OWNER_DECISION(DG-B2) |
| G2 | Real GitHub, write-enabled | NEEDS_OWNER_DECISION(DG-G2) |
| O9-1…4 | Stats | NEEDS_OWNER_DECISION(DG-O9) |
| P1 | Hub doctor | DONE (`b970864`) |
| P2 | Service units and runbook | DONE (`fcbd041`) |
| P3 | Backup, restore and retention | DONE (`b4886b3`) |
| P4 | Web Push notifications | NEEDS_OWNER_DECISION(DG-P4) |

---

## O8A follow-ups

### O8A-F1 Precise node scope at `task_create` — DONE
- **Goal:** the node scope used at `task_create` is limited to the nodes that could actually take the task, instead of every node in the tenant (O8a MINOR-1): respect the pin, the grant's `allowedNodeIds` and `requires.nodeIds`; offline nodes still count.
- **Files:** `src/hub/hub.ts` (`nodeRepos`, `gitScopeGap`); `test/git-contracts.test.ts`.
- **Deps:** —
- **AC:** a repo allowed only on a node that the pin or grant excludes is refused with `node allowlist`.
- **Tests:** a pinned node without the repo while another node has it → refused; a token with `allowedNodeIds` excluding the only Git node → refused.
- **Security/compat:** stricter only; no API change.
- **Result:** in `createTask`, the node scope is the pin ∩ the grant's `allowedNodeIds` ∩ `requires.nodeIds`; `nodeRepos(…, nodeIds)` filters to those nodes, and offline nodes still count. *Evidence:* pinned to a node without the repo → refused; pinned to the Git node, or unpinned → ok; a token whose nodes exclude the Git node → refused, with both → ok; an offline Git node still counts. Committed together with O8A-F2 (same test file).

### O8A-F2 Migration test on a pre-O8a database — DONE
- **Goal:** prove that the additive migration works on a database created by the pre-O8a schema, with data in it (MINOR-7).
- **Files:** `test/git-contracts.test.ts` (embedded fixture SQL copied from the `eef5ac5` schema).
- **Deps:** —
- **AC:** opening the old database adds both tables; existing jobs, tasks and tokens are unchanged.
- **Tests:** as in the AC.
- **Security/compat:** test only.
- **Result:** `test/fixtures/store-pre-o8a.ts` is a verbatim copy of `src/hub/store.ts` at `eef5ac5`. The test creates a database with it, with a tenant, user, job, task and tokens, then opens it with the current `Store`:
  - the Git tables are added;
  - every old table is kept;
  - tenants, users, jobs, tasks and tokens are byte-identical;
  - the new table works;
  - re-opening is idempotent.

---

## Tech debt

### T-1 Flaky V3 test: graceful-stop state assertion — DONE
- **Found:** during O8B-1 verification (2026-12-22), 2 of 6 full default-suite runs failed one case: `test/helpers/durable-suite.ts:161`, "graceful stop really stops". After `stop()` the session state was `disconnected`, not `paused`/`resuming`. The file has been unchanged since O0, and O8B-1 does not touch the agent or the Hub. The first assertion of that case (no work after stop) passed every time.
- **Goal:** find out whether this is a test timing assumption (the Hub may not have processed the recovery pause under load) or a real ordering bug in graceful stop; fix whichever it is.
- **Files:** `test/helpers/durable-suite.ts`; possibly `src/agent/agent.ts` (stop) and `src/hub/hub.ts` (`bye`).
- **AC:** 10 consecutive full runs green, and the case still proves that no work runs after `stop()`.
- **Tests:** the existing case, with a deterministic wait on the Hub state instead of a fixed sleep (if it is a test issue).
- **Security/compat:** none.
- **Result:**
  - *Root cause (reproduced by delaying `bye` by 700 ms):* the agent stops heartbeating when `stop()` begins and says `bye` only after the running step ends. In the meantime the Hub resumes the recovery-paused session (`resuming`), and a heartbeat timeout shorter than that wait turns it `disconnected`, then `lost`.
  - *Fix:* test only. Production is not affected: the Hub's `nodeTimeoutMs` is 45 s and `stop()` is bounded at about 6.5 s. The sim default of 400 ms raced it under load, so this case now runs with a 5 s heartbeat timeout (new `FleetOptions.hub` override) and also asserts that the node left with a graceful `bye`. It still passes with `bye` delayed by 1 s.
  - Changing the product order (sending `bye` first) was rejected: a crash between `bye` and the final flush could leave sessions `running` on an offline node, with no timeout path.
  - *Evidence:* 10 consecutive full runs, 163/163 each.
  - *Follow-up:* P1 `doctor` warns when `FLEET_NODE_TIMEOUT_MS` < 10 s.

### T-2 Flaky O4 test: CLI cancel delayed by endpoint antivirus — DONE
- **Found:** during O8B-2 verification (2026-12-22), the full default suite failed `test/orchestrator.test.ts`, "only the assigned node gets a token…", with `timeout waiting for: cli stopped`. Alone, the case fails about 1 run in 20–30. Unrelated to O8B-2 (no shared files).
- **Root cause (instrumented, reverted):**
  - The fake orchestrator's synchronous `readFileSync` of the freshly written `--mcp-config` file blocked for 5.9–10.8 s. The event loop did not run, so the SIGINT the agent sent ~160 ms after spawn was handled only after the read returned.
  - The host runs Microsoft Defender with the Endpoint Security extension (real-time protection on). It holds `open()` of new files while scanning; the file holds a bearer token.
  - The block ends on its own (5.9 s with a 40 s wait), not at teardown.
  - The product is correct: the agent marks the stop, sends SIGINT once, and the CLI exits as soon as it can run JS.
- **Goal:** the test must not depend on the antivirus scan time.
- **Files:** `test/orchestrator.test.ts`.
- **AC:** the cancel wait tolerates a delayed CLI start; 30 runs of the case alone green; full suite green.
- **Security/compat:** test only.
- **Result:** the `cli stopped` wait allows 30 s, with a comment on why. *Evidence:* the case alone 30/30; full default suite 165/165 three times in a row; ext 23 + 1 skip.
- **Follow-up:** the real CLI on a managed host can be delayed the same way at startup. Cancel still works, because SIGINT stays pending until the CLI handles it. Worth a line in the operations doc (P3).

### T-3 O8D-6 scope test raced placement under load — DONE
- **Found:** `a5b847c` (O8D-7) was committed while the full suite showed 1 failure. That was a process slip: the commit step did not check the count first. The failure was `test/github-scope.test.ts`; alone it passed 3/3.
- **Root cause:** the test's "queued" Git task was created before the revocation. Under suite load the Hub placed it on the node first, so it completed instead of waiting. The product was right: it was dispatched while the repo was still in scope. Creating the task after the revocation is impossible, because `task_create` already refuses an out-of-scope repo.
- **Fix:** the Git task now depends on a 4-second non-Git task, so it is placed only after the revocation and must wait with the reason. Deterministic.
- **Evidence:** default suite 228/228 three runs in a row.
- **Process:** the commit step now requires the suite summary to show `fail 0` before committing.

## O8b — Node Git engine (plan-o8 16.2.1, 16.13)

Common to all O8b tasks:
- No network: only local transports (A-2).
- No credential.
- Repo content is treated as untrusted.

### O8B-1 Safe Git runner — DONE
- **Goal:** a single function through which the agent runs every Git command, with the 16.2.1 safe configuration.
- **Files:** `src/agent/git/run.ts` (new), `test/git-engine.test.ts` (new).
- **Deps:** O8A.
- **AC:**
  - `execFile('git', args)` without a shell.
  - Always passes `-c core.hooksPath=/dev/null -c protocol.file.allow=never -c protocol.ext.allow=never -c core.fsmonitor=false -c submodule.recurse=false -c commit.gpgsign=false -c tag.gpgsign=false`.
  - Only agent-owned config is read: `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=<fleet-only file>`, and the bare cache's own config (written by the agent; Git never fetches config from a remote). So `filter.*`, `diff.*.textconv` and `merge.*.driver` are never defined, and a repo's `.gitattributes` naming them stays inert. `GIT_ATTR_NOSYSTEM=1`, `core.attributesFile=/dev/null`.
  - Env is an allowlist (`PATH`, `HOME`=fleet home, `LANG`) plus `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL`, `GIT_ATTR_NOSYSTEM=1`. Never `SSH_AUTH_SOCK`, `GIT_ASKPASS` or tokens.
  - Arguments are validated: refs and paths come after `--` where Git supports it; no argument starting with `-` from untrusted input.
  - Timeout and output cap; errors carry a code, never raw output with secrets.
- **Tests:**
  - a repo with a `post-checkout` hook and `core.hooksPath` in its config: the hook never runs (marker file absent);
  - `.gitattributes` with a `filter` whose driver writes a marker: no marker after checkout;
  - a user global config with an `alias`/`credential.helper`: ignored;
  - an `ext::` and `file://` URL: refused;
  - env of the child has no `SSH_AUTH_SOCK`/`GH_TOKEN` (canary).
- **Security/compat:** new module; no behaviour change for non-Git sessions.

### O8B-2 Test Git server — DONE
- **Goal:** test support for real Git transports with no network: `git daemon` for fetch, and `git http-backend` behind a Node HTTP server with Basic auth for push.
- **Files:** `test/support/git-server.ts` (new).
- **Deps:** —
- **AC:**
  - starts on 127.0.0.1 with a free port;
  - creates bare repos with seed commits (SHA-1, and SHA-256 when `git init --object-format=sha256` is available);
  - accepts or refuses push by credential;
  - cleans up on teardown.
- **Tests:** smoke test: clone over `git://`, then push over `http://` with and without the canary credential.
- **Security/compat:** test code only; binds loopback only.
- **Result:**
  - `GitServer` (daemon + http-backend CGI wrapper, Basic auth compared in constant time), `fixtureGit` / `fixtureGitAsync`, `supportsSha256`.
  - Fixture git calls that reach the in-process HTTP server must be async: a synchronous `execFileSync` blocks the event loop that serves the request, and the clone deadlocks (seen on the first run).
  - Push discovery (`info/refs?service=git-receive-pack`) is refused with 401 before any pack upload, so `pushes` records every push request, not only the upload.
  - *Evidence:* `test/git-engine.test.ts` 10/10, five consecutive runs; no `git daemon` left behind.

### O8B-3 Bare cache and fetch at an exact SHA — DONE
- **Goal:** one bare cache per repo at `<stateDir>/git/<owner>__<name>.git`, with a per-repo lock, fetching the exact `base_sha`.
- **Files:** `src/agent/git/cache.ts` (new), `src/agent/policy.ts` (`git.repos[].remote` override, A-3).
- **Deps:** O8B-1, O8B-2.
- **AC:**
  - the cache is created on first use; the remote URL comes from the repo id or the local override;
  - `git fetch --no-tags origin <sha>` (fallback: fetch the base branch, then verify the SHA exists);
  - the object id length must match `base_sha` (SHA-1 vs SHA-256);
  - concurrent tasks on one repo serialize on the lock;
  - the cache directory is 0700.
- **Tests:**
  - fetch at an exact SHA;
  - an unknown SHA → `failed` with code `base_sha_not_found`;
  - two parallel fetches on the same repo serialize;
  - a remote override is never reported in `capabilities`.
- **Security/compat:** the policy gains an optional field; old policies are valid.
- **Result:**
  - `src/agent/git/cache.ts`:
    - `cachePath`;
    - `remoteFor`: the default https URL, or an override limited to https/http/git/ssh. It refuses:
      - local paths, `file://` and `ext::`;
      - credentials in the URL;
      - users, hosts or paths that start with `-`.
    - `withRepoLock`: in-process, per cache.
    - `fetchBase`: SHA-1/SHA-256 cache by `base_sha` length. A mismatch → `sha_algorithm_mismatch`. It fetches `+<sha>:refs/fleet/base/<sha>` with only the URL's protocol. It skips the fetch when the commit is already cached. "Not our ref" → `base_sha_not_found`; transport errors → `fetch_failed`.
  - `policy.git.repos[].remote`:
    - validated at agent start; the error names the repo, never the URL;
    - `gitRepos` never returns it;
    - `repoRemote()` reads it.
  - *Open point:* the branch fallback takes an optional `fallbackBranch`. `SessionGit` has no `baseRef`, so the wiring (O8B-7) can use it only if the assignment contract gains that field. Adding it is a frozen-contract change, left for O8B-7 / the owner. With fetch by SHA (GitHub default) it is not needed.
  - *Test server:* `protocolV0` serves a repo over HTTP with protocol v0 only. Protocol v2 accepts any reachable SHA even with `allowReachableSHA1InWant=false`, so that setting alone cannot simulate a refusing server.
  - *Evidence:* `test/git-engine.test.ts` 16/16, three runs.

### O8B-4 Worktree per task — DONE
- **Goal:** `git worktree add -b fleet/<job>/<task> <root>/jobs/<job>/<task> <base_sha>` from the cache.
- **Files:** `src/agent/git/worktree.ts` (new).
- **Deps:** O8B-3.
- **AC:**
  - the path is inside a policy workspace root; an existing path is refused;
  - after creation, `HEAD == base_sha` and the branch matches `isValidFleetBranch`;
  - the agent emits the `workspace` claim (`baseSha`);
  - cleanup removes the worktree and prunes;
  - the worktree's `.git` is a file that points into the cache.
- **Tests:**
  - HEAD at base;
  - the claim is accepted by the Hub guard (integration with a Hub fixture that sets `base_sha`);
  - a path collision is refused;
  - a symlinked workspace root is refused.
- **Security/compat:** confinement reuses `isInsideRoots`.
- **Result:**
  - `src/agent/git/worktree.ts`:
    - `createWorktree` runs `worktree prune`, then `worktree add -q -B <branch> <path> <base_sha>` under the repo lock.
      - It checks that HEAD == `base_sha`, that HEAD is the task branch, and that `.git` is a file.
      - It returns a path-free `workspace` claim. Sending it as a `git` event is wired in O8B-7.
    - `removeWorktree` deletes the directory itself (it never runs `worktree remove`, which would trust files inside) and prunes; the branch stays.
  - *Confinement:*
    - the workspace is inside a root, below it, and does not exist yet (a dangling symlink counts);
    - the root is a plain directory, not a symlink;
    - each component below the root must be a plain directory, and missing ones are created one at a time with mode 0700. Nothing is ever created through a link. Self-review caught that the first version's `mkdir -p` could create directories outside the root through a symlinked component; a regression test covers it.
  - `-B` makes a retry restart from `base_sha`, even when a crash left the old worktree registered. If the branch is in another live worktree → `worktree_busy`.
  - *Evidence:* the claim passes `sanitizeGitClaim` and `applyGitClaim` (`pending` → `workspace_ready`). A hook planted in the cache and a `.gitattributes` filter stay inert. `test/git-engine.test.ts` 19/19.
  - *Finding → O8B-4A:* the worktree's `.git` file and the cache config are writable by the AI turn that runs there.

### O8B-4A Agent Git never trusts files the AI can write — DONE
- **Found:** O8B-4 self-review. After a turn, the agent runs Git in the worktree (O8B-6 commit, O8C push). The AI could have:
  - rewritten `<worktree>/.git` to point at a repo with a hostile config;
  - edited `<cache>/config` or `<cache>/worktrees/<id>/config.worktree` to add `url.*.insteadOf` (redirect a push), `filter.*`/`diff.*` drivers, `core.pager`, `include.path`, etc.

  Command-line overrides cover hooks, fsmonitor, protocols and credential helpers, but not those keys.
- **Goal:** every agent Git command after a turn uses explicit `--git-dir=<cache>/worktrees/<id>` and `--work-tree=<path>` (never the `.git` file). Before such commands, the agent verifies that the cache config and the worktree's admin files match what it wrote (a hash recorded at creation). On a mismatch it fails closed with `git_tampered`.
- **Files:** `src/agent/git/worktree.ts`, `src/agent/git/run.ts` (or a small `integrity.ts`).
- **Deps:** O8B-4.
- **AC:**
  - a `.git` file rewritten to point elsewhere is ignored;
  - an added `url.<x>.insteadOf`, `filter.x.clean`, `include.path` or `core.pager` in the cache config → `git_tampered` before any command runs;
  - the hash check covers `config`, `worktrees/<id>/config.worktree` (when present) and `worktrees/<id>/commondir` / `gitdir`.
- **Tests:** each tamper case, with a marker file proving no driver ran.
- **Security/compat:** blocks O8B-6. A full answer (the AI cannot write the cache at all) is O8b2 isolation: separate users or containers.
- **Result:**
  - The design changed from hashing to an **allowlist**. `src/agent/git/integrity.ts` `assertCacheIntact` reads the cache config with `git config --file … --no-includes --list -z`. Only the keys `git init --bare` writes are accepted (`core.repositoryformatversion|filemode|bare|ignorecase|precomposeunicode|symlinks|logallrefupdates`, `extensions.objectformat`), with checked values. It also fails on `objects/info/alternates`. Why an allowlist: it is restart-safe (no stored hash) and does not depend on Git's formatting.
  - `assertWorktreeAdmin`:
    - the admin dir is a plain dir in `<cache>/worktrees/`;
    - `commondir` is `../..`;
    - `gitdir` is `<worktree>/.git`;
    - there is no `config.worktree`.
  - `worktreeGit()` runs both checks, then runs Git with `--git-dir=<admin>` and `--work-tree` (new `GitRunOptions.workTree`). The `Worktree` handle records `cache` and `gitDir` at creation. `fetchBase`, `createWorktree` and `removeWorktree` also check the cache first. The new error code is `git_tampered`.
  - *Evidence:*
    - a hostile `.git` pointer is ignored (control: plain git runs its filter driver);
    - each of 7 config tampers (filter, `url.insteadOf`, include, pager, `bare=false`, remote, `worktreeConfig`) is refused by `worktreeGit`, `fetchBase` and `createWorktree`, with no driver run;
    - alternates and redirected admin files are refused.
    - `test/git-engine.test.ts` 22/22; default suite 177/177 ×2; ext 23 + 1 skip.
  - *Residual:* a process the AI leaves running could still change files between the check and the command, and the AI can read other caches as the same OS user. Both are O8b2 isolation.

### O8B-5 Secret scan and commit checks — DONE
- **Goal:** pre-commit checks run by the agent (not the AI): secret patterns (A-7), size limits, no symlink escaping the worktree, nothing under `.git`, no new executable hooks.
- **Files:** `src/agent/git/checks.ts` (new).
- **Deps:** O8B-1.
- **AC:**
  - returns `ok` or `{ code, files }`;
  - never returns or logs the matched text;
  - limits: 5 MB per file, 50 MB in total, 2,000 files (constants).
- **Tests:**
  - each pattern family is detected;
  - a benign file passes;
  - a symlink to `/etc/passwd` and a symlink to `../../x` are refused;
  - an oversized file is refused;
  - no match text appears in the result (canary).
- **Security/compat:** pure function over the staged tree.
- **Result:**
  - `src/agent/git/checks.ts`:
    - `checkChanges(entries)` is a pure function. It returns `{ok, files}` or `{ok: false, code, files}`: a code and a count, never text or paths.
    - `containsSecret` covers the A-7 families: GitHub tokens and fine-grained PATs, AWS key ids, `aws_secret_access_key`, private-key blocks, Slack tokens and webhooks, Anthropic, OpenAI, and quoted `password`/`secret`/`api_key`/`token` literals of 16+ characters mixing two character classes. Placeholders (`<…>`, `${`, `changeme`, `xxxx`, `example`) are skipped.
    - `stagedChanges(home, wt, parentSha)` reads `diff --cached --raw -z --no-renames` and blob sizes from `ls-tree -l` of `write-tree`. It reads blobs only up to the limit, all through `worktreeGit` (O8B-4A).
  - *Codes, in order:*
    - `git_path`: `.git`, `.git.`, `GIT~1`, also as a symlink target;
    - `submodule`: a gitlink or `.gitmodules`;
    - `workflow_change`: `.github/workflows/`, because D20 credentials have no Workflows permission, so it fails early rather than at push;
    - `hook_file`: an executable file in `.githooks/`, `.husky/` or `.git-hooks/`;
    - `symlink_escape`: an absolute, drive or backslash target, or one that leaves the worktree;
    - `too_many_files`, `total_too_large`, `file_too_large`, `secret_detected`.
  - *Evidence:* every family is detected, with canaries assembled at runtime (no secret-shaped literal in the repo), and the result JSON has neither the match nor the path. Benign code and env lookups pass. Symlink, path and limit cases are covered, and a real worktree is read (deletions ignored, oversized blobs not read). `test/git-engine.test.ts` 28/28; default suite 183/183 ×2; ext 23 + 1 skip.
  - *Self-review:* the AWS key-id pattern was case-insensitive (`asia…` identifiers would match), so it was split. Running the scanner over this repo flags only deliberate test canaries (`TEST_CREDENTIAL`, script-runner and policy canaries).

### O8B-6 Commit after the turn — DONE
- **Goal:** after a turn that changed files: `git add -A`, run the checks, commit with `AI Fleet (<node>) <ai-fleet-<node>@noreply.invalid>` as author and committer, unsigned; emit the `commit` claim (`parentSha`, `headSha`, counts).
- **Files:** `src/agent/git/commit.ts` (new).
- **Deps:** O8B-4A, O8B-5.
- **AC:**
  - an empty turn makes no commit and emits a `completion` claim;
  - the commit message is a fixed template (task title, sanitized);
  - a failed check emits `failed` (stage `secret_scan` / `checks`) and the session fails with that code;
  - the node name in the email is sanitized to `[a-z0-9-]`.
- **Tests:**
  - commit → `local_committed` accepted by the Hub;
  - two turns → two chained commits;
  - a planted secret blocks the commit (canary absent from events, logs and the Hub DB);
  - author and committer identity;
  - not signed even when the user's global config says `commit.gpgsign=true`.
- **Security/compat:** —

- **Result:**
  - `src/agent/git/commit.ts`: `commitTurn()` → a `commit`, `completion` or `failed` claim.
    - It checks that HEAD is the task branch (else `failed`/`commit`/`branch_switched`). If the AI committed during the turn, it runs `reset --soft` to the agent's known parent, so AI commits never stand and their content is checked.
    - Then `add -A`, an empty diff → `completion`, then the O8B-5 checks (`secret_scan`/`checks` stage + code + count).
    - Then `write-tree`, `commit-tree --no-gpg-sign`, and `update-ref` with the old value (CAS), plus `--shortstat` counts. All of it goes through `worktreeGit` (O8B-4A).
  - `fleetIdentity`/`sanitizeNodeName` implement D24 (`[a-z0-9-]`, at most 40 characters). `commitMessage` is a fixed template: one line, control and bidi characters removed, a 72-character title.
  - *Evidence:*
    - a chain of 2 commits plus an empty turn is accepted by `sanitizeGitClaim` + `applyGitClaim`, and a replayed claim → `parent_mismatch`;
    - the identity and message are exact;
    - a planted secret → no commit, and the claim carries neither the secret nor the path;
    - an AI commit holding a secret is caught and does not stand;
    - a branch switch is refused;
    - with `commit.gpgSign=true` and a fake `gpg.program` in the fleet config, gpg never runs and the commit has no `gpgsig`.
    - `test/git-engine.test.ts` 33/33; default suite 188/188 ×2; ext 23 + 1 skip.
  - Session wiring (sending claims, failing the session) is O8B-7.

### O8B-7 Session wiring — DONE
- **Goal:** replace `git_engine_unavailable`: an assignment with `spec.git` prepares the cache and worktree, runs the driver with the worktree as its workspace, commits after each turn, and ends with a `completion` claim.
- **Files:** `src/agent/agent.ts`, `src/agent/git/index.ts`.
- **Deps:** O8B-6.
- **AC:**
  - the policy checks from O8a still run first;
  - the AI env still has no Git credential;
  - a failure anywhere → a `failed` claim with a stage code, and the session fails;
  - crash recovery (V3): a restarted agent does not create a second worktree for the same session;
  - D9: no artifact inputs.
- **Tests:**
  - e2e with the scripted driver writing a file → `local_committed` on the Hub;
  - a retry X → Y gets a fresh worktree from base (O8a fencing);
  - an agent restart mid-session;
  - non-Git sessions unchanged;
  - O8a node tests are updated: the allowed assignment now runs.
- **Security/compat:** behaviour change only for Git assignments (which cannot dispatch in production until O8d).
- **Result:**
  - `src/agent/git/index.ts` `GitEngine`:
    - `prepare`: `fetchBase` → clear a stale attempt → `createWorktree` → a per-session record `<stateDir>/git/sessions/<id>.json` (0600, atomic). A restart reuses the record.
    - `afterTurn` → `commitTurn` and updates the recorded head. `forget` runs when the session ends.
    - Failures carry a `failed` claim plus the error `git_<stage>_failed: <code>`, with stages `fetch`, `worktree`, `integrity`, `commit`, `secret_scan`, `checks`.
    - Records instead of a new agent DB column: no local DB migration.
  - *Stale attempts:* the same workspace path on retry is removed only if it is a registered worktree of this cache, on the same task branch, owned by no other live record.
  - `src/agent/agent.ts`:
    - `git_engine_unavailable` is gone;
    - D9 → `policy:git_inputs`;
    - `launch` waits for the worktree and runs the driver in it;
    - after each completed turn → commit claim, plus `completion` for non-interactive sessions. `close` emits `completion`, and a failed commit fails the session.
    - Agents without a state dir use a private temp dir, removed on stop/crash. Directories are never re-created recursively after removal; this was found as a leak during verification.
  - `src/agent/git/worktree.ts`: a missing workspace root is created (as drivers do).
  - `src/sim/fleet.ts`: simulated nodes with `git.repos` **must** have a loopback `remote`, else `Fleet.create` throws, so tests can never reach a real Git host.
  - *Evidence:* `test/git-session.test.ts` 5/5:
    - e2e write → commit by `AI Fleet (git-node)` → Hub `local_committed`, with claims `workspace, commit, completion` carrying no paths, and nothing pushed;
    - a read-only turn → `workspace_ready`;
    - a planted secret → `git_secret_scan_failed: secret_detected`, and the canary is absent from Hub git events and audit;
    - a retry on the same node → a fresh worktree from base, with nothing from attempt 1;
    - an agent crash mid-session → one worktree, then the commit;
    - O8a tests updated: the unreachable loopback remote → `git_fetch_failed: fetch_failed`.
    - Default suite 193/193 ×3; ext 23 + 1 skip; no temp-dir leaks.
  - *Not run:* the Docker e2e. The image has no `git` yet (O8B-8).
  - *Open points:*
    - (1) The commit message uses `task <id>`, because `SessionSpec` has no task title; adding one is a contract change. Using the prompt could leak owner text into the repo. **Owner 2026-12-22: keep the task id.**
    - (2) The base-branch fallback of O8B-3 stays unused (`SessionGit` has no `baseRef`). **Owner 2026-12-22: deferred; fetch by SHA is enough.**

### O8B-8 Docker node with Git (read-only) — DONE
- **Goal:** the node-agent image contains `git` (A-8); a Docker node with `access: read` clones over `git daemon` and stays `local_committed`.
- **Files:** `docker/node-agent/Dockerfile`, `test/docker-node.test.ts`, `scripts/docker-node.ts`.
- **Deps:** O8B-7.
- **AC:**
  - the image builds;
  - the Docker e2e Git case passes;
  - a Docker node never pushes (O8C refspec/policy).
- **Tests:** a Docker e2e case (opt-in `FLEET_DOCKER_E2E=1`).
- **Security/compat:** image size grows a little; no host credential is mounted.
- **Result** (owner approved A-8 on 2026-12-22):
  - The image changes: `docker/node-agent/Dockerfile` installs `git`, and `.dockerignore` gains one entry. Runtime privileges are unchanged.
  - A new **test-only** target `git-read` uses `agent-git-read.json`: one repo, `access: read`, and a remote at the host's test git daemon on a fixed port, 19418 (`GIT_READ_IMAGE`, `GIT_READ_DAEMON_PORT` in `scripts/docker-node.ts`). `GitServer.start({ daemonPort })`.
  - *No-push evidence (owner item 2):*
    - **static:** a default-suite test asserts that no file in `src/agent` invokes `push`;
    - **policy:** a `publish: branch` task is refused at `task_create` ("not in the node allowlist"), because no node may push the repo;
    - **runtime:** in the container, the turn itself runs `git push` to both the `git://` daemon and the `http://` backend. Both are refused: there is no credential and no receive-pack. The server records only unauthorized attempts, and its refs are still only `refs/heads/main`.
    - The container has no home directory, no credential files and no token, secret or askpass env.
  - The read-only flow works in Docker: capabilities report `{repo, access: read}` with no URL; the turn → a local commit by `AI Fleet (<node>)` → Hub `local_committed`.
  - *Found and fixed:* an O8B-2 test-server leak. `git daemon` runs `git-daemon` as a child, and killing the parent left the daemon orphaned; earlier checks used the wrong process name. The daemon now runs in its own process group, and `stop()` kills the group.
  - *Evidence:* Docker e2e 10/10 ×2; default suite 194/194 ×2; ext 23 + 1 skip; `demo:live --check` 7/7; no orphaned `git-daemon` and no temp-dir leaks. The stale `fleet-g1-docker` container and its dangling image were removed (owner item 5).

---

## O8c — Publish (plan-o8 16.2.1, 16.13)

### O8C-1 Refspec guard and push — DONE
- **Goal:** `git push --porcelain origin <head_sha>:refs/heads/fleet/<job>/<task>`, only for `publish: branch` and `access: push-fleet`.
- **Files:** `src/agent/git/push.ts` (new).
- **AC:**
  - the guard refuses `+` (force), tags, any destination other than the assignment's fleet branch, and a source other than the current head;
  - a non-fast-forward rejection gives `publish_conflict` (A-5);
  - a successful push emits a `push` claim → `publish_claimed`, never further.
- **Tests:**
  - push to the test server;
  - guard unit cases (force, tag, `main`, other fleet branch);
  - a read-only node refuses;
  - conflict after a retry.
- **Security/compat:** —
- **Result:**
  - `src/agent/git/push.ts`:
    - `publishRefspec` builds the only refspec, `<head>:refs/heads/<fleet branch>`. It needs `publish: branch`, `access: push-fleet`, a valid fleet branch, a full SHA matching the base's algorithm, and a head different from base.
    - `assertSafeRefspec` re-checks it right before Git.
    - `publishBranch` checks the cache integrity (O8B-4A) and requires the recorded head to be the cache's task-branch tip. It pushes from the bare cache with `--porcelain --no-verify --no-follow-tags --no-signed`, `push.*` overrides, and only the URL's protocol.
    - Porcelain/stderr is classified: non-fast-forward → `publish_conflict` (A-5); a remote or hook rejection → `publish_refused`; auth → `publish_auth_failed`; anything else → `publish_failed`. A guard refusal → `not_publishable`.
  - `GitError.stdout` is kept for local diagnostics.
  - *Agent wiring:* a non-interactive session with `publish: branch` and at least one commit publishes at the end. The claims are `workspace → commit → push → completion`, and the Hub records `publish_claimed`. A failure → `git_publish_failed: <code>`.
  - `GitServer({ anonymousPush })` enables receive-pack on the test daemon. This is for push tests that are not about credentials; credentials are O8C-2.
  - The static guard now allows `push` only in `git/push.ts`, with no force, mirror, all, tags or delete flags.
  - *Evidence:*
    - a push of exactly the head (a local tag does not travel; the remote has only `main` and the task branch), and the Hub guard → `publish_claimed`;
    - the guard refuses each case (force, tag, `main`, other branch, read-only, `publish: none`, unpublished head, SHA mismatch, moved tip), with nothing reaching the remote;
    - a rewritten retry → `publish_conflict`, and the remote keeps attempt 1;
    - a pre-receive refusal → `publish_refused`; an unreachable remote → `publish_failed`;
    - a cache `pushInsteadOf` tamper → `git_tampered`;
    - e2e publish → `publish_claimed`.
    - Default suite 205/205 ×2; ext 23 + 1 skip; Docker e2e 10/10 (read-only node unchanged).

### O8C-2 Fleet credential helper and canary — DONE
- **Goal:** the PAT is read from a 0600 file named in local policy (`git.credentialFile`) and given only to the push subprocess, through `-c credential.helper= -c credential.helper=<agent helper>`. Docker uses `GIT_SSH_COMMAND` with `IdentitiesOnly=yes` (read-only).
- **Files:** `src/agent/git/credential.ts` (new), `src/agent/policy.ts`.
- **AC:**
  - the file must be 0600 and owned by the agent's UID (else refuse);
  - the credential is never in the AI env, events, logs, MCP configs or Hub tables;
  - redaction covers it;
  - the user's `osxkeychain` helper is never consulted.
- **Tests:**
  - push with the canary credential;
  - grep for the canary across events, logs, the Hub DB and the AI env → none;
  - wrong file mode refused.
- **Security/compat:** within D20/D21 and TG1/TG17; the real PAT is DG-G2.
- **Result:**
  - `src/agent/git/credential.ts`:
    - `checkCredentialFile` requires a regular file (not a symlink), no group/other bits, owned by the agent's UID, ≤ 1 KB, holding one token. Errors never echo the token, and the agent refuses to start on a bad file (via `gitRepos`).
    - `credentialHelper(file, url, tmpRoot)` writes a one-command helper script into a fresh 0700 dir. The helper answers only `get` for the remote's exact host and protocol, and reads the token from the file itself. The config is `credential.helper=` (clears osxkeychain/user/fleet-global helpers) + `credential.helper=!'<helper>'` + `credential.interactive=false`. The token is never in argv, env, Git config or agent memory beyond the check. The helper is disposed in `finally`.
  - `policy.git.credentialFile` (optional, local). `GitEngine` uses the helper for fetch (private repos) and push over http(s) only.
  - *Evidence:*
    - file checks (mode, symlink, multi-line, short, relative, missing, refuse-to-start);
    - the helper answers only for the right host and protocol and only for `get`;
    - push with the credential → `push`; with none or a wrong one → `publish_auth_failed`;
    - a fleet-global helper with a marker never runs;
    - helpers are removed;
    - e2e: an http publish → `publish_claimed`, and the canary is absent from the AI env dump, every Hub table, the agent state dir and the workspaces.
    - Default suite 209/209 ×2; ext 23 + 1 skip; Docker e2e 10/10.
  - *Split out:* O8C-2b, the Docker SSH deploy key (read-only fetch of private repos).

### O8C-2b Docker read-only deploy key for fetch — DONE
- **Goal:** a Docker node fetches a private repo with a read-only deploy key (D21). It uses `GIT_SSH_COMMAND="ssh -i <key> -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=<pinned>"`, and only the agent's fetch subprocess gets it.
- **Files:** `src/agent/git/credential.ts`, `src/agent/policy.ts` (`git.sshKeyFile`, `git.knownHostsFile`), the Docker e2e.
- **AC:**
  - same file rules as the token (0600, owner, not a symlink);
  - never used for push (a Docker node stays read);
  - pinned host keys only.
- **Tests:** an SSH fetch from a local `sshd` would add infrastructure, so unit-test the env and the guards, plus the existing Docker read-only e2e.
- **Security/compat:** the real deploy key is part of DG-G2RO.
- **Result:**
  - `policy.git.sshKeyFile` + `knownHostsFile`. They must be set together; checked at start by `gitRepos` and again at use.
    - Key: a regular file, owned by the agent's UID, 0600, ≤ 16 KB.
    - `known_hosts`: a regular file, not group/other-writable.
    - Both paths: absolute and plain characters only, because `GIT_SSH_COMMAND` is shell-parsed.
  - `sshFetchEnv()` gives `ssh -F /dev/null -i <key> -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=<pinned> -o GlobalKnownHostsFile=/dev/null -o PasswordAuthentication=no -o ForwardAgent=no -o ClearAllForwardings=yes`.
  - `GitEngine` passes it to `fetchBase` (new `env` option) only for ssh remotes. `publish()` never uses it; a static test asserts this.
  - *Evidence:*
    - a fake `ssh` in PATH records exactly that key and options, and that no `SSH_AUTH_SOCK` gets through;
    - each file rule refuses, and so does a half-configured policy.
    - Default suite 249/249 ×2; Docker e2e 10/10.
  - A real SSH fetch with a real deploy key is part of DG-G2RO.

### O8C-3 Identity guard before push — DONE
- **Goal:** every commit in `base_sha..head_sha` has the node's fleet author and committer (D24), else the push is refused.
- **Files:** `src/agent/git/push.ts`.
- **AC:** an owner or foreign identity is refused with `identity_mismatch`.
- **Tests:** a planted foreign commit is refused.
- **Security/compat:** —
- **Result:**
  - `PushRequest.identity` is required. `publishBranch` reads `log --format=%an%x00%ae%x00%cn%x00%ce base..head` from the cache, after the tip check and before any network. Every commit must have exactly the node's D24 author **and** committer; an empty or oversized range is also refused. A mismatch → `identity_mismatch`.
  - `GitEngine.publish` passes `fleetIdentity(nodeName)`.
  - *Evidence:*
    - another node's identity is refused;
    - an owner commit made by hand on the task branch is refused;
    - a commit with the right author but a foreign committer is refused;
    - nothing reaches the remote.
    - Default suite 210/210 ×2; ext 23 + 1 skip.
  - **O8c is complete** except O8C-2b (Docker SSH deploy key, read-only fetch).

---

## O8d — GitHub Read Integration (plan-o8 16.5, 16.13, 16.14)

All against the fake API.

### O8D-1 Fake GitHub API — DONE
- **Goal:** test support implementing the endpoints the Hub will call, backed by the O8B-2 bare repos:
  - `/app/installations/:id/access_tokens`;
  - `/installation/repositories`;
  - `/repos/:o/:r/commits/:ref`;
  - `/repos/:o/:r/git/ref/heads/*`;
  - `/repos/:o/:r/compare/:a...:b`;
  - `/repos/:o/:r/pulls`;
  - `/repos/:o/:r/commits/:sha/check-runs`;
  - `/repos/:o/:r/rules/branches/main`;
  - `/repos/:o/:r/rulesets/:id`.

  It also supports injecting errors (5xx, 403 rate limit with `Retry-After`, malformed JSON, timeouts) and verifies the JWT signature with the test App's public key.
- **Files:** `test/support/fake-github.ts` (new).
- **Deps:** — (O8B-2 for repo-backed answers; can start with static fixtures).
- **AC:** each endpoint returns GitHub-shaped JSON; requests are recorded for assertions.
- **Tests:** smoke tests.
- **Security/compat:** test only; loopback.
- **Result:** `test/support/fake-github.ts`, branch `feat/o8d-github-read` (A-1).
  - *App auth:*
    - RS256 JWTs are verified with the test App's public key: `iss`, `iat`/`exp`, a 10-minute limit, and the RS256 header.
    - `POST /app/installations/:id/access_tokens` mints `ghs_…` tokens with an expiry, scoped to the installation's repos.
    - Requesting a permission the installation does not have (any `write` for the read-only App) → 422.
    - Every token-request body is recorded (O8D-2 will assert that only read permissions are asked for).
  - *Endpoints:*
    - `/installation/repositories` with pagination and `Link`;
    - `commits/:ref` (sha, tree, parents; an unknown SHA → 422, an unknown ref → 404);
    - `git/ref/heads/*`;
    - `compare/a...b` (status, ahead/behind, merge base, commits, files), backed by the real bare repos of the O8B-2 `GitServer`;
    - `pulls?head=&state=`, `commits/:sha/check-runs`, `rules/branches/:b`, `rulesets/:id`, all set by the test.
  - Repos outside the installation → 404, like GitHub.
  - *Realism:*
    - a missing User-Agent → 403;
    - any write method → 403 "Resource not accessible by integration";
    - token expiry follows an injectable clock, and `revokeTokens()` revokes them.
  - *Faults:* one-shot (or n-shot) 5xx, primary 403 and secondary 429 rate limits with `Retry-After` and `x-ratelimit-*`, malformed JSON, and hang.
  - *Recording:* requests are kept as method, path, auth kind, installation and status; raw tokens are never kept.
  - `GitServer.commit(…, from)` starts a new branch from an existing one.
  - Test App keys are 2048-bit RSA, the size GitHub issues; test only.
  - *Evidence:* `test/fake-github.test.ts` 5/5; default suite 199/199 ×2; ext 23 + 1 skip.

### O8D-2 App auth and key storage — SPLIT into O8D-2a / O8D-2b (2026-12-22)
- **Goal:**
  - RS256 JWT with `node:crypto`, exchanged for an installation token held in memory only;
  - `github_integration.private_key_enc` (additive `ALTER TABLE ADD COLUMN`), encrypted with `secrets.ts`;
  - configuration only through the Hub-host CLI (A-6).
- **Files:** `src/hub/github/app.ts` (new), `src/hub/store.ts`, `src/hub/main.ts` (CLI subcommand), `src/hub/secrets.ts` (reuse).
- **AC:**
  - the key is never returned by any API, MCP tool, log or event;
  - the token is refreshed before expiry;
  - the base URL is configurable (fake in tests, `https://api.github.com` by default);
  - no write permission is requested.
- **Tests:**
  - JWT verified by the fake;
  - a canary key is never found in DB plaintext, logs or responses;
  - a wrong key gives a clear error and no state change.
- **Security/compat:** schema change is additive (migration rule: noted in the commit); D12.
- **Gate:** it adds a column to the Hub database (`ALTER TABLE github_integration ADD COLUMN private_key_enc`). Owner rule: ask before database migrations, so this waits for an explicit OK. *(Superseded: DG-KEY = B, a key file, no column; see O8D-2b.)*

### O8D-2a GitHub client and App auth — DONE
- **Goal:** `src/hub/github/client.ts`:
  - an RS256 App JWT (`node:crypto`), exchanged for installation tokens held in memory only and refreshed before expiry;
  - read-only permissions requested explicitly;
  - GET-only REST helpers with a `User-Agent`, an API version header, a timeout and a bounded body;
  - typed errors: `not_found`, `rate_limited(retryAfter)`, `auth`, `server`, `malformed`, `timeout`;
  - one request queue per installation.
  
  The key comes from a `KeyProvider` (a function returning the PEM). The storage behind it is O8D-2b.
- **Files:** `src/hub/github/client.ts` (new), `test/github-client.test.ts` (new).
- **Deps:** O8D-1.
- **AC:**
  - the fake verifies the JWT;
  - the token is reused until 5 minutes before expiry, then refreshed;
  - no `write` permission is ever requested;
  - a key, token or JWT never appears in errors, logs or return values (except the request header);
  - base URL configurable (default `https://api.github.com`), with no default call made in tests.
- **Tests:** JWT accepted by the fake; refresh on a fake clock; each error class from injected faults; a canary key is absent from errors; the queue serializes per installation.
- **Security/compat:** no schema change and no network outside tests; nothing is wired into `hub main` yet (O8D-10).
- **Result:**
  - `src/hub/github/client.ts`: `GitHubClient` (one per installation, with a serialized queue).
    - It builds an RS256 JWT (9 minutes, `iat` −60 s) and gets an installation token with `{permissions: READ_PERMISSIONS}`. The token is cached in memory and refreshed inside a 5-minute margin, and dropped on a 401.
    - Requests are GET-only, with `accept`, API version, `user-agent`, `redirect: error`, a timeout and a size-bounded body read.
    - Errors are typed: `not_found`, `unprocessable`, `rate_limited` (with `retryAfterMs` from `Retry-After` or `x-ratelimit-reset`), `auth`, `forbidden`, `server`, `malformed`, `timeout`, `network`, `bad_request`.
  - `repoPath()` encodes canonical repo ids and segments; unsafe paths and ids are refused.
  - *Evidence:*
    - read-only token request, reuse and refresh on a fake clock;
    - every error class from injected faults;
    - recovery after token revocation;
    - a wrong, invalid or mismatched key → `auth`, with no key, JWT or token text in the error;
    - per-installation serialization (max 1 in flight);
    - `test/github-client.test.ts` 4/4.

### O8D-2b App key storage on the Hub — DONE (DG-KEY = B)
- **Decision (owner, 2026-12-22):** option (B), a PEM file on the Hub host named by `FLEET_GITHUB_APP_KEY_FILE`. No DB column, no migration (A-6 superseded, A-18).
- **AC:**
  - 0600 (or 0400), owned by the Hub service user; the directory is protected;
  - fail closed when the key is missing, exposed or unreadable; the Hub never creates a key;
  - the plaintext never reaches API/MCP/events/logs/errors/prompts/Git;
  - a runbook for rotation, backup and recovery;
  - security tests with a canary key only.
- **Result:**
  - `src/hub/github/keyfile.ts`:
    - `readAppKeyFile` checks the directory (owned by the Hub user or root, not writable by group/others, closed to others, not a symlink).
    - It then opens the file once with `O_NOFOLLOW` and checks it through `fstat`: a regular file, the Hub's uid, no group/other bits, 1 B to 16 KiB, an RSA private key.
    - Every error is an `AppKeyError` that names the rule, never the content.
  - `appKeyFileProvider` re-checks and re-reads the file on every token mint, so rotation is a file swap and a broken file fails closed with the client's generic `auth` error.
  - `githubConfigFromEnv`: all three variables or none, numeric ids, https API origin (plain http only on loopback), optional tenant.
  - `doctor`: the `github` line is off / on / CRIT with the reason.
  - `docs/runbook-operations.md` §8 covers install, fail-closed rules, rotation (atomic swap), leak response, backup (not in the DB backup) and recovery.
- **Evidence:** `test/github-keyfile.test.ts` (canary keys generated by the test):
  - every file and directory rule (modes, symlinks, owner, junk/EC/public/empty/oversized content);
  - env parsing;
  - rotation picked up without restart, and a broken file refused, with no key text in any error;
  - doctor;
  - `hub main` refuses to start on missing, exposed or partial configuration and a world-readable directory, creating nothing;
  - a real `hub main` process against the fake GitHub mints a read-only token and refreshes the scope;
  - no key fragment in stdout/stderr, any data-dir file (DB, WAL, tokens), owner MCP answers or requests to GitHub.

### O8D-10 Hub wiring — SPLIT: 10a DONE, 10b BLOCKED(O8D-2b)
- **Goal:** `hub main` builds the GitHub integration when a key is configured. That means the refresh, resolver, verifier and pollers on their schedules; without a key, everything stays off (as today).
- **AC:** no key → no GitHub calls (asserted); key configured → the schedulers start; `doctor` (P1) reports the integration state.
- **Result (10a):**
  - `src/hub/github/integration.ts` `GitHubIntegration(hub, {key, baseUrl, now, tickMs})` runs a serialized tick per tenant:
    - repos every 10 min, plus `enforceGitScope` on removals;
    - the `main` ruleset of repos with queued/running publishing tasks, refreshed every 4 min (fresher than the 5-minute gate);
    - resolver, push verifier, PR/CI poller, merge verifier and `openReviews` (each keeps its own cadence);
    - then `schedule()`.
  - One client per tenant/installation. `start()` installs the publish gate, the details reader and the "resolving the base commit on GitHub" wait reason; `stop()` removes them all. Errors never stop the loop.
  - *Evidence:* `test/github-integration.test.ts`, on its own timers:
    - scope refreshed from GitHub;
    - base resolved;
    - publishing gated with `no_ruleset`; once the ruleset is set → published → verified → review requested;
    - after `stop()`: no gate, no reader, no further GitHub calls.
    - Default suite 248/248 ×2.
- **10b DONE:** `hub main` validates the key configuration before it creates anything. It binds the installation to the tenant (`bindInstallation`: upsert, and a changed App or installation resets the scope), then starts `GitHubIntegration` after the server is listening and stops it on SIGTERM. Without the variables the integration stays off (logged). *Evidence:* the `hub main` process test in `test/github-keyfile.test.ts`.

### O8D-3 Installation repo refresh — DONE
- **Goal:** refresh `github_integration.repos` from `/installation/repositories` (canonical ids) on a schedule and on demand.
- **AC:** removed repos disappear from the scope; an error keeps the last good list and records the error.
- **Tests:** add/remove a repo in the fake; error injection.
- **Result:**
  - `src/hub/github/repos.ts` `refreshInstallationRepos(store, tenant, client)`:
    - pages `/installation/repositories` (100 per page, at most 20 pages) and normalizes every name;
    - replaces `github_integration.repos` with compare-and-set (an existing column, no schema change);
    - audits `github.repos_refreshed {added, removed}` only on change;
    - on any error keeps the last good list and audits `github.refresh_failed {code}`;
    - checks that the installation matches.
  - Scheduling is wired in O8D-10.
  - *Evidence:*
    - add, then remove, flips the O8a `task_create` scope check (`GitHub installation`);
    - 230 repos across 3 pages;
    - 502, malformed and rate-limited responses keep the list;
    - `test/github-repos.test.ts` 3/3.

### O8D-4 `base_sha` resolution — DONE
- **Goal:** for each pending Git workspace without `base_sha`, resolve `base_ref` on GitHub, store the SHA, and let the O8a gate dispatch.
- **AC:**
  - a full-SHA `baseRef` must exist (`commits/:sha`);
  - a branch resolves to its tip;
  - the SHA algorithm must be consistent;
  - not found → the task fails with `base_ref_not_found`;
  - transient errors → wait, then retry with backoff.
- **Tests:** resolve a branch and a SHA; not found; 5xx; rate limit honoured.
- **Result:**
  - `src/hub/github/resolve.ts` `BaseResolver.run(tenant, client)`: for queued tasks with a `pending` workspace and no `base_sha`:
    - a full SHA must come back as exactly that commit (`commits/:sha`);
    - a branch → `git/ref/heads/:b` must be a commit;
    - the write is compare-and-set (`base_sha IS NULL AND state = 'pending'`), audits `git.base_resolved`, then `hub.schedule()`.
  - 404/422 → `Hub.failGitTaskBase(task, 'base_ref_not_found')`. This new narrow method fails only a queued task with no session and no base; dependents follow (I3), and the workspace stays `pending`, so a retry resolves again.
  - Transient errors back off per workspace (30 s doubling, at most 10 min). A rate limit holds the whole installation until `Retry-After`.
  - *Evidence:*
    - branch and SHA resolve, then really run on a node (the README of the pinned SHA, not the tip);
    - a missing branch or SHA fails the task, and its dependent is cancelled;
    - 502 backoff without new requests;
    - the rate limit is honoured across runs;
    - `test/github-resolve.test.ts` 3/3; default suite 220/220.
  - *Follow-up (O8D-10):* the wait reason `GIT_BASE_WAIT` still says "not configured". With the integration on, it should say "resolving" or "retrying (code)".

### O8D-5 Push verifier (D25) — DONE
- **Goal:** after `publish_claimed`, check at 5/15/45 s and then every 2 min. On evidence (ref exists, SHA equals head, base is an ancestor via compare `ahead|identical`, fleet author recorded for audit only) → `remote_published` with `remote_head_sha`, `diff_base_sha` and `verified_at`. After 10 min → `publish_unverified`, still checking every 15 min.
- **Files:** `src/hub/github/verifier.ts` (new), `src/hub/hub.ts`.
- **AC:**
  - the evidence rule: errors never move a state;
  - compare-and-set writes (O8a);
  - one request queue per installation;
  - `Retry-After` honoured.
- **Tests (fake clock):**
  - the schedule;
  - a late ref at 12 min;
  - a wrong SHA, a missing ref, a non-descendant;
  - 5xx, 403 and malformed JSON;
  - a forged claim stays unverified.

- **Result:**
  - `src/hub/github/verifier.ts` `PushVerifier.run(tenant, client)`:
    - D25 schedule from the claim time (`updated_at`): 5/15/45 s, then every 2 min; `publish_unverified` every 15 min. A new head restarts the schedule.
    - Evidence:
      - `git/ref/heads/<branch>` equals `head_sha`;
      - `compare base...head` is `ahead` or `identical`, with merge base = `base_sha` (a 404 = the base is not in the repo → not evidence);
      - the commit author goes to audit only.
    - → `remote_published` with `remote_head_sha`, `diff_base_sha`, `verified_at`, written with compare-and-set on state + head. Audits `git.remote_published` and `git.publish_unverified`.
    - Missing evidence or errors go to `last_error` (a code). Only a **completed** check without evidence may time a claim out after 10 min; errors never move a state. A rate limit stops the run.
  - The client's path guard was fixed to reject only `.`/`..` segments, including encoded ones, because compare's `a...b` was being refused.
  - *Evidence:*
    - a real push confirmed at exactly +5 s;
    - the schedule `[5, 15, 45, 165, 285]` s, unverified at 10 min, then 15-minute checks;
    - a 502 past 10 min keeps `publish_claimed`, and it recovers when GitHub answers;
    - an unrelated base → `base_not_ancestor`;
    - `test/github-verifier.test.ts` 3/3; default suite 223/223.

### O8D-6 Placement-time scope re-check and revocation — DONE
- **Goal:** MINOR-2 / A-10: re-validate job grant ∩ installation at placement; cancel running attempts whose repo left the scope.
- **AC:** a queued attempt waits with the reason; a running one is cancelled and its claims refused; audited.
- **Tests:** revoke the installation mid-run.
- **Result:**
  - Placement already waited with the reason (O8a `gitScopeGapForTask`).
  - New `Hub.enforceGitScope(tenant)`: for running Git tasks whose repo left the job grant, the installation or the node allowlists, the attempt is cancelled and the task fails with `git_scope_revoked: <reason>` (I1: terminal statuses stay final). It audits `git.scope_revoked` and is idempotent. Called after a refresh (wiring in O8D-10).
  - *Fencing tightened:* claims from an attempt with `desired = cancelled`, or for a finished task, → `attempt_cancelled`. This also covers owner cancellations.
  - *Evidence:* `test/github-scope.test.ts`:
    - the running attempt is cancelled, the task fails with the reason, and a late commit claim is refused;
    - the session ends cancelled and the task stays failed;
    - the queued task waits with the reason, then runs once the repo is back.
    - Default suite green.

### O8D-7 Ruleset verification (D23) — DONE
- **Goal:** `ruleset_verified` / `ruleset_unverified` with the exact failing condition (16.5.1). Re-checked at verification points and every 15 min during write-enabled jobs.
- **AC:** all cases in 16.14 fail closed.
- **Tests:** each 16.14 case.
- **Result:**
  - `src/hub/github/ruleset.ts`:
    - `checkMainRuleset(client, repo)` reads `rules/branches/main`, then every named `rulesets/:id`.
    - It passes only when `pull_request`, `non_fast_forward` and `deletion` are each provided by an `active` ruleset, and no applying ruleset (repo or inherited org) has a bypass actor. `bypass_actors` must be present.
    - Failure reasons are codes: `no_ruleset`, `not_enforced:<rule>`, `missing_rule:<rule>`, `bypass_actor:<type>:ruleset_<id>`, `bypass_actors_not_visible`, `unverifiable:<error>`, `malformed_*`.
  - `RulesetMonitor` keeps the latest result per repo, reports changes once, and `gate(repo)` enforces "verified and ≤ 5 min old".
  - *Hub:* `setGitPublishGate(fn)`. `publish: branch` tasks dispatch only while the gate returns null; otherwise they wait with its reason. `publish: none` is never gated. Wired to the monitor and the 15-minute schedule in O8D-10.
  - The result lives in memory plus an audit trail (no schema change). The G2 start rule ("verified < 5 min") is the gate itself.
  - *Evidence:* `test/github-ruleset.test.ts` 4/4:
    - the full set passes, including when spread over two rulesets;
    - every 16.14 case fails with its reason: evaluate, disabled, each missing rule, 5 bypass actor types, a hidden `bypass_actors`, an org bypass, 403/404/timeout/malformed, and a named ruleset that cannot be read;
    - freshness;
    - the Hub gate holds publishing tasks only.

### O8D-8 PR and CI polling — DONE
- **Goal:** `pr_number`, `pr_state`, `ci_state` every 2 min while the job is open, every 15 min when inactive.
- **Tests:** cadence on a fake clock; error injection.
- **Result:**
  - `src/hub/github/pulls.ts` `PrCiPoller.run(tenant, client)`:
    - polls workspaces in `remote_published` or `reviewed`;
    - the newest PR whose `head.ref` is the task branch, via `pulls?head=owner:branch&state=all`: `open`, `closed`, or `merged` (from `merged_at`, a fact only);
    - CI from check runs on `remote_head_sha` (`ciStateOf`: none, pending, success, failure);
    - every 2 min while the job is open, 15 min otherwise; a new head restarts the schedule;
    - writes only on change, compare-and-set on state + `remote_head_sha`, and audits `git.pr_ci_changed`;
    - errors change nothing, and a rate limit stops the run.
  - Commit statuses (the legacy status API) are not read yet. CI here means check runs; add statuses if G2-ro shows the test repo uses them.
  - *Evidence:*
    - the classifier;
    - cadence 2 min (open) and 15 min (closed);
    - newest PR chosen, others ignored;
    - a merged PR does **not** set `merged` (O8D-9);
    - 502s change nothing;
    - `test/github-pulls.test.ts` 3/3; default suite 231/231.

### O8D-9 Merge verification — DONE
- **Goal:** `merged` only when GitHub shows the PR merged, or `main` contains `reviewed_sha`; record `merge_sha`.
- **Tests:** a merged PR whose merge does not contain `reviewed_sha` is not `merged`.
- **Result:**
  - `src/hub/github/merge.ts` `MergeVerifier.run(tenant, client)` works only on `reviewed` workspaces. Cadence: 2 min if the job is open, 15 min otherwise.
  - Evidence (compare `reviewed...target` is `ahead|identical` with merge base = `reviewed_sha`):
    - (1) a merged PR into `main` from the task branch whose `merge_commit_sha` contains `reviewed_sha` → `merge_sha` = that commit; or
    - (2) `main`'s tip contains `reviewed_sha` → `merge_sha` = the tip.
  - Writes `merged` with compare-and-set on `reviewed` + `reviewed_sha`, audits `git.merged {via}`, then `schedule()`. Errors change nothing; a rate limit stops the run.
  - The ruleset re-check at merge time (16.5.1) is scheduled by O8D-10 through the monitor.
  - *Evidence:*
    - a PR merge containing the reviewed SHA → `merged`;
    - a merged "squash" without it → stays `reviewed`;
    - a fast-forward of `main` → `merged`;
    - 502 → nothing changes;
    - a `remote_published` (not reviewed) workspace is never merged even when `main` contains it;
    - `test/github-merge.test.ts` 4/4; default suite 235/235.

---

## O8e — Git dependencies and orchestrator

### O8E-1 Dependencies by `remote_head_sha` — DONE
- **Goal:** a dependent Git task on the same repo gets `base_sha` = the dependency's `remote_head_sha`. A dependency that is only `local_committed` (or `publish_unverified`) keeps it blocked, with a reason.
- **AC:** D9 is preserved; a cross-repo dependency gives no base.
- **Tests:** chain A→B; A unverified blocks B.
- **Result** (A-13):
  - A Git task with a Git dependency **on the same repo** takes its base from that dependency's verified head (`remote_head_sha` in `remote_published|reviewed|merged`). It is written with compare-and-set at placement and audited as `git.base_from_dependency`.
  - Until then the task waits: `git: waiting for dependency <key> to be verified on GitHub (now <state>)`. `BaseResolver` skips such tasks. `TaskGitSpec` is unchanged (`baseRef` is still validated, but not used for them).
  - `task_create` refuses more than one same-repo Git dependency (ambiguous base) and a same-repo dependency with `publish: none` (its base could never be verified). A cross-repo dependency gives no base; that task resolves its own `baseRef`. D9 is unchanged.
  - *Evidence:* `test/git-deps.test.ts` 2/2:
    - A publishes → B waits on `publish_claimed`;
    - the verifier confirms A → B's base = A's `remote_head_sha` and B reads A's file;
    - C (other repo) resolves `main`;
    - the ambiguous and unpublishable cases are refused.
    - Default suite 237/237 ×2.

### O8E-2 Orchestrator brief and tools — DONE
- **Goal:** the brief explains `task_create.git`, the job's repos, and that only verified states count. `task_result` already carries Git.
- **AC:** the brief text is covered by a test; the job-token tool list is unchanged.
- **Tests:** a scripted orchestrator creates a Git task within its grant; outside the grant → refused.
- **Result:**
  - `gitBrief(repos)` in `src/hub/orchestrator.ts` is appended only when the job grants repos, to the first brief and the handover brief. It covers:
    - the granted repos;
    - `task_create.git` (`baseRef`, `publish`);
    - that the Hub picks branches and nodes, and the fleet never pushes `main`;
    - claims vs verified states;
    - same-repo dependency bases (O8E-1);
    - merging is the owner's decision.
  - `JOB_TOKEN_TOOLS` is unchanged.
  - The fake orchestrator gains a `git` plan.
  - *Evidence:*
    - no Git section without `allowedRepos`;
    - the section is present, with the tool list unchanged;
    - the orchestrator creates a Git task inside the grant (`pending`, `publish: branch`), and outside the grant → `repo_not_allowed`;
    - default suite green.

---

## O8f — Review and merge (D18)

### O8F-1 SHA-bound review approvals — DONE
- **Goal:** on `remote_published`, an Inbox approval "review" bound to `remote_head_sha`. Answering it sets `reviewed` and `reviewed_sha`; a branch move makes the review stale (→ `remote_published`).
- **Tests:** stale on a move; a replayed answer is refused.
- **Result** (A-14, no schema change):
  - `Hub.openReviews(tenant)` creates one approval per verified head, requested by `hub:review`, with options `approve-<sha>` and `changes`, linked through the existing `git_workspaces.review_approval_id` (compare-and-set). The verifier calls it after `remote_published`.
  - `answerApproval`:
    - checks that a review's bound SHA is still the workspace's `remote_head_sha` in `remote_published`; otherwise the approval is cancelled and the answer refused with `stale_review`;
    - "approve" → `reviewed` + `reviewed_sha` (compare-and-set), audited as `git.reviewed`;
    - "changes" → no state change;
    - a replay → `approval is answered` (unchanged).
  - `Hub.gitBranchMoved(ws, old, new, containsBase)`, called by `PrCiPoller` when GitHub shows the task branch at another SHA:
    - the pending review is cancelled and `reviewed_sha` cleared;
    - → `remote_published` at the new head (base still an ancestor) or `publish_unverified` (`branch_moved`);
    - a new review is opened;
    - a deleted branch (404, e.g. after merge) is not a move.
  - *Evidence:* `test/git-review.test.ts` 3/3 on the full path (node publish → verifier → Inbox):
    - approve → `reviewed` with the exact SHA, and a replay is refused;
    - a GitHub push → stale: the old approval is cancelled and unanswerable, and a new one is bound to the new SHA;
    - "changes" leaves `remote_published`;
    - an answer after an unseen move → `stale_review`.
    - Default suite 241/241 ×2; ext 23 + 1 skip.

### O8F-2 Inbox compare / open-PR links — DONE
- **Goal:** SHA-bound GitHub URLs (compare `diff_base_sha...remote_head_sha`, open PR) in the approval and the PWA.
- **Tests:** URL shape; UI check.
- **Result:**
  - `gitLinks()` in `src/shared/git.ts` is pure and only takes verified values:
    - `compare`: `https://github.com/<o>/<r>/compare/<diff_base>...<remote_head>`;
    - `pr`: `/pull/<n>` when known, else `compare/main...<branch>?expand=1`;
    - null before verification or for a non-canonical repo or non-fleet branch.
  - `gitView` (`task_get`/`task_list`) adds `reviewedSha`, `prNumber`, `prState`, `ciState`, `mergeSha` and `links`. Review approvals carry `git` (that view).
  - Inbox: `gitLinksRow()` renders Diff / PR / CI buttons, escaped, `target=_blank rel="noopener noreferrer"`. The Hub never calls these URLs.
  - *Evidence:*
    - URL shapes and refusals;
    - the review approval carries the links (e2e);
    - UI HTML escaped, with rel/target;
    - default suite 243/243 ×2; `demo:live --check` 7/7.

---

## O8g — PWA Git state

### O8G-1 Job page Git state — DONE
- **Goal:** per task:
  - repo and branch;
  - local (unverified) vs verified with time;
  - reviewed and merged;
  - author shown as audit-only.
- **Files:** `ui/js/live/*`.
- **Tests:** headless Chrome checks (`scripts/ui-check`).

- **Result:**
  - `gitLine(g)` in `ui/js/live/jobs.js` (exported) is shown under every Git task on the job page. It has repo, short branch and a state pill:
    - node claims (`workspace_ready`, `local_committed`, `publish_claimed`) are labelled as claims or unverified, with no SHA and no GitHub links;
    - `publish_unverified` → "not found on GitHub";
    - `remote_published` / `reviewed` / `merged` show the verified, reviewed or merge SHA, "verified <time>", and the O8F-2 links (Diff, PR, CI).
  - The author stays audit-only (the verifier's audit row); it is not shown as a trust signal.
  - *Evidence:* `test/ui-git.test.ts`, covering claims vs verified, SHA choice per state, links only when verified, and escaping. Default suite 244/244; `demo:live --check` 7/7 (no JS errors).

### O8G-2 Diff and CI from GitHub — DONE
- **Goal:** a Hub endpoint serves compare file stats and check runs (read through the App) for a task; the PWA shows them.
- **Tests:** fake GitHub data rendered; no node-reported stats used.

- **Result** (A-15):
  - New owner-only MCP tool `task_git_details {taskId}` → `Hub.gitDetails`: diff file stats (`compare diff_base...remote_head`, at most 300 files) and check runs of the verified head. It is read through `GitDetailsReader` (`src/hub/github/details.ts`), with the compare cached by SHA and runs for 60 s.
  - The tool refuses until the branch is verified, and gives `github_not_configured` until the integration is wired (O8D-10, DG-KEY). It is not a job-token tool.
  - PWA: a "Diff & CI from GitHub" button on verified tasks renders `gitDetailsHtml` (escaped). Nothing comes from nodes.
  - *Evidence:* the tool on the fake (files, runs, cache, refusals, no job-token access); UI rendering; default suite 246/246 ×2; ext 23 + 1 skip; `demo:live --check` 7/7.

---

## O8h — MVP acceptance

### O8H-1 MVP Git flow end to end — DONE
- **Goal:** one test drives the whole MVP Git path against the test Git server and the fake GitHub:
  1. a job with a repo grant;
  2. the orchestrator (scripted fake CLI) creates two dependent Git tasks;
  3. `base_sha` is resolved;
  4. the node commits and publishes;
  5. the verifier gives `remote_published`;
  6. the dependent task starts from the verified head;
  7. the owner reviews through the Inbox;
  8. the fake marks the PR merged;
  9. the Hub records `merged`.
  
  The PWA job page shows the states (`demo:live` gains a Git step on the fake).
- **AC:** every transition is evidence-based (a node claim alone never reaches `remote_published`); no real GitHub, credentials or AI.
- **Tests:** the e2e itself; `demo:live --check` with the new step.

- **Result:** `test/mvp-git-flow.test.ts` (fake orchestrator plan `git-chain`). The flow, end to end:
  1. Orchestrate with `allowedRepos`.
  2. A and B (B depends on A, same repo) are created inside the grant.
  3. A's base is resolved on the fake GitHub, and A commits and publishes on the `coder` node.
  4. The verifier gives `remote_published`.
  5. B gets A's verified head and reads A's file.
  6. B is verified.
  7. The orchestrator finishes with a report.
  8. The Inbox review of B carries the SHA-bound compare link; approving it → `reviewed`.
  9. The owner merges (main fast-forwards, the PR is merged on the fake).
  10. The merge verifier → `merged` with `merge_sha`.

  A, never reviewed, stays `remote_published`. Every step is in the audit trail: `git.base_resolved`, `git.remote_published`, `git.base_from_dependency`, `git.review_requested`, `git.reviewed`, `git.merged`. The integration schedulers are stood in by a loop (O8D-10 wires the real ones). Default suite 247/247 ×2.
- **Split:** O8H-2, the `demo:live` Git step. It needs the integration wired in `hub main` (O8D-10), so it is BLOCKED behind DG-KEY.

### O8H-2 Live demo Git step — DONE
- **Goal:** `demo:live` gains a step that runs the O8H-1 flow against a fake GitHub started by the demo, and checks the job page (Git line, links, Diff & CI panel) in headless Chrome.
- **AC:** `demo:live --check` passes with the new step; no real GitHub, credentials or AI.
- **Result:**
  - `scripts/demo-live.ts` starts a local git daemon with `acme/app` and a fake GitHub API over it (installation 77, a D23-compliant `main` ruleset).
  - It writes a throwaway App key into `.fleet-demo/github/app.pem` (0700/0600) and starts the Hub with `FLEET_GITHUB_*`. This is the production path of O8D-2b/O8D-10b, not a test hook.
  - `mac-1` gets a `push-fleet` policy for the repo over the daemon.
  - A watcher plays the owner merging on GitHub once a branch is `reviewed` (fast-forward `main` plus a merged PR); the Hub must find the merge on its own.
  - Step 8 in `scripts/ui-check/live-demo.mjs`:
    1. a task writes `NOTES.md` and publishes;
    2. the job page turns "verified on GitHub" only after the Hub's check;
    3. "Diff & CI from GitHub" lists `NOTES.md`;
    4. the Inbox review carries the SHA-bound compare link and is approved in the PWA;
    5. the job page shows `merged`, with verified = reviewed = merge SHA.
- **Evidence:** `demo:live --check` **8/8**, no JS errors (step 8 in 18 s); no leftover git daemon or `fleet-*` container.

## O8b2 — OS-user isolation (D19)

### T-4 PWA wording on direct jobs and Hub reviews — DONE
- **Found in:** the O8H-2 screenshot.
  - A job created without an orchestrator shows "up to undefined tasks".
  - The notice says "The orchestrator is waiting for you" even when the pending question is a Hub review (`hub:review`).
- **AC:**
  - no "undefined" in the job header;
  - the notice names reviews as reviews;
  - a UI unit test covers both.
- **Result:**
  - `grantText` shows only the limits that are set.
  - `waitingNotice` counts orchestrator questions and Hub reviews (`hub:review`) separately and names them.
  - The fake GitHub compare now reports `added`/`removed`/`modified` per file, as GitHub does; it used to say `modified` for everything. The demo's step 8 asserts `NOTES.md` as `added`.
- **Evidence:** `test/ui-git.test.ts` (new case); default suite 274/274; `demo:live --check` 8/8 with the corrected notice in the screenshot.

### O8B2-1 AI launcher — DONE
- **Goal:** local policy `aiLauncher: { user, command }`. The agent starts AI CLIs as `sudo -n -u <user> <command> <args>` (fixed command, no shell). The default is unchanged (same user).
- **Tests:** a fake launcher records argv and env; the env is still scrubbed.
- **Result:**
  - `policy.aiLauncher = { command: [absolute program, …args] }`, validated by `checkAiLauncher`: a non-empty argv of plain strings, the first element absolute. An invalid launcher refuses to start the agent.
  - `applyLauncher()` wraps the Claude CLI as `launcher… <bin> <binArgs…>` for both sessions and login probes (`main.ts`). No shell. The driver's env scrubbing is unchanged.
  - The default (no launcher) is unchanged.
  - *Evidence:* `test/ai-launcher.test.ts`:
    - validation and composition;
    - a real orchestrator session through a fake launcher: the launcher got exactly `node fake-cli pipeline …`, a canary from the agent's env did not pass, and the job completed;
    - an invalid launcher refuses to start.
    - Default suite 251/251 ×2; ext 23 + 1 skip.

### O8B2-2 UID self-check — DONE
- **Goal:** before loading any write credential, run the launcher's UID probe; if it equals the agent's UID → refuse to load the PAT (TG17), with a clear startup error.
- **Tests:** a fake launcher with the same / a different UID.
- **Result** (A-16):
  - `policy.aiLauncher.uidProbe` (an absolute argv, e.g. `sudo -n -u fleet-ai /usr/bin/id -u`).
  - `verifyAiIsolation()` runs at the start of `NodeAgent.start()`, before the state, MCP or any Git work. A node with **both** `git.credentialFile` and an AI CLI driver (`claude-code`) refuses to start unless the probe prints a UID different from the agent's. A missing launcher or probe, a failing probe, non-numeric output, or the same UID → a clear "refusing to start" error.
  - Nodes without a write credential, or with execution drivers only (Docker, script-runner), are unaffected.
  - *Evidence:* scope cases; probe outcomes (other UID ok; same UID, garbage or failure refused); a real agent with `/usr/bin/id -u` as the probe refuses to start. Default suite 254/254 ×2.

### O8B2-3 Worktree permissions — DONE
- **Goal:** worktree group `fleet-work`, 2770; cache and `.git` internals 0700.
- **Tests:** modes checked (the current user's group in tests).
- **Result:**
  - `policy.git.worktreeGid` (numeric; validated at start).
  - `shareWorktree(root, gid)`, run by `GitEngine.prepare` right after the worktree is made:
    - `lchown` to the group (symlinks are never followed or changed);
    - directories 2770, files 660 (770 if executable);
    - the `.git` pointer 0640.
  - Caches and their parents stay 0700, so the AI user cannot reach the Git internals; O8B-4A still never trusts what it could write.
  - *Evidence:* e2e on a node with the group:
    - modes and group on the worktree, `.git` 0640, cache 0700;
    - the agent's commit contains only the new file (no mode changes);
    - an executable file → 770.
    - Default suite 255/255 ×2.

### O8B2-4 Runbook — DONE
- **Goal:** `docs/runbook-macos-isolation.md`:
  - users, group, sudoers line;
  - `fleet-ai` Claude login;
  - verification commands (16.10 list);
  - PAT rotation.
- **Done when:** reviewed (DG-B2 follows).

---
- **Result:** `docs/runbook-macos-isolation.md`:
  - users and group (`dseditgroup`);
  - the root-owned launcher with `umask 002`;
  - a sudoers rule allowing only the launcher and `id -u`;
  - the node policy (`aiLauncher` with `uidProbe`, `credentialFile`, `worktreeGid`, the 2770 work root);
  - the `fleet-ai` Claude login;
  - PAT storage;
  - the 16.10 verification list (must-fail and must-succeed commands, plus the refuse-to-start check);
  - rotation, revocation and removal.
  
  Reviewing and running it is DG-B2. Writing it exposed O8B2-5.

### O8B2-5 Per-turn CLI files and env readable by the AI user — DONE
- **Found:** while writing the runbook. With a launcher, the Claude CLI runs as `fleet-ai`, but the driver writes `--mcp-config` and `settings.json` 0600 into a `fleet-node` temp dir, so the CLI could not read them. `sudo` also resets the env, so profile variables (e.g. `CLAUDE_CONFIG_DIR`) and orchestrator variables would not arrive.
- **Goal:**
  - with `aiLauncher`, the driver writes the per-turn files into a 2770 `fleet-work` dir under the workspace root (group-readable 0640, removed after the turn);
  - env reaches the CLI via an allowlisted `--preserve-env=<names>` list or a per-turn env file the launcher sources;
  - the MCP bearer tokens in the config are still per-turn and revoked after (unchanged).
- **AC:** a fake launcher that drops to another identity (simulated by checking the file modes, group and env it receives) can read both files; nothing is world-readable; files are removed after the turn.
- **Security/compat:** without `aiLauncher`, nothing changes.
- **Result** (A-17):
  - **Fixed an O8B2-1 bug:** `applyLauncher` passed the CLI path to the launcher, but the runbook launcher execs a fixed program. The launcher now *is* the CLI: `launcher… [--fleet-env=<file>] <CLI fixed args> <turn args>`.
  - `ClaudeCodeDriver.isolation {root, gid, launcherArgc}`, set by `main.ts` when `aiLauncher.gid` is configured:
    - per-turn files (`mcp.json`, `settings.json`, `env`) go into `<root>/.fleet-turn-*`: 2750, `lchown` to the group, files 0640, removed after the turn; a missing root is created 2770;
    - the env file holds only allowlisted names (`CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_*`, `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `NO_COLOR`, `LANG`);
    - `--fleet-env=<file>` is inserted right after the launcher's own argv;
    - new non-Git workspaces are 2770 with the group.
  - Without a launcher and gid, nothing changes.
  - The runbook launcher parses `--fleet-env` and exports allowlisted names only. The policy example gains `gid`, and the gap note is removed.
  - *Evidence:* a real orchestrator turn through a recording launcher:
    - the first argument is `--fleet-env=<root>/.fleet-turn-*/env`;
    - the env holds `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and `LANG` only (no canary, no PATH);
    - `env`, `mcp.json` and `settings.json` are 0640 with the shared gid;
    - the turn dir is gone afterwards.
    - Default suite 256/256 ×2; ext 23 + 1 skip.


## Gated

- **G2-RO** — **DONE 2026-12-22** (run 2; results in plan-g2ro.md). It found G2RO-F1 (fixed) and G2RO-F2 (blocks G2, owner decision DG-D23B). Cleanup C-O*/C-* waits for the owner: keep the keys for G2 or remove them. Execution plan, credentials, test cases T1–T16, cleanup and security review: **docs/plan-g2ro.md**. Readiness items:
  - **G2RO-R1** (plan, runbook, security review): DONE (docs only).
  - **G2RO-R2** read-only probe `scripts/g2ro-probe.ts`: **DONE** (owner-approved 2026-12-22).
    - It uses the Hub's `GitHubClient` and key-file provider through a guard: GET plus the one token POST, a single origin; anything else is refused before sending.
    - Checks: installation scope = exactly the test repo (T3); the granted token permissions = exactly the six reads, `selected` (T2; a granted write is reported as ABORT); `main` ref shape; raw rule and ruleset shapes plus `checkMainRuleset` (T10); the shapes of compare, commit, pulls and check-runs (T11); request discipline (T16).
    - The output is check results, SHAs, ids and field types only. `--out` writes 0600.
    - *Evidence:* `test/g2ro-probe.test.ts` 5/5 on the fake: pass case; over-wide installation; missing ruleset; tampered grants (write, fewer); guard refusals; CLI fail-closed and pass; no key/JWT/token in any output. Default suite 279/279.
  - **G2RO-R3** Docker deploy key: **decided 2026-12-22: G2-ro runs on a Mac host node.** The Docker path is follow-up G2RO-D: the image has no `openssh-client` and `docker-node.ts` cannot pass a key; fixing that is an isolation change, not approved.
  - **G2RO-F1** (found by G2-ro, 2026-12-22): **real installation tokens do not match the client's format check.**
    - GitHub returned a `ghs_` token of 383 characters containing `.`. `GitHubClient.installationToken()` accepts only `^[\w-]{20,255}$`, so every Hub read fails with `malformed: unexpected installation token response` (fail closed). The fake issues old-style tokens, so no test caught it.
    - The granted permissions were correct: exactly the six reads, `selected`.
    - Proposed fix: accept `^[A-Za-z0-9_.-]{20,4096}$` (still no whitespace or header-breaking characters). Make the fake issue new-style tokens, and add a client test.
    - **DONE (owner-approved 2026-12-22):**
      - `TOKEN_FORMAT = /^[A-Za-z0-9_.-]{20,4096}$/` in `client.ts`;
      - the fake now issues the real shape (`ghs_` plus three dot-separated base64url parts, 383 chars);
      - a client test covers the new and old formats and refuses whitespace, CRLF, `:` and oversize, plus a tampered token response.
  - **T-5** (found while fixing F1): the O8D-2a client test used `timeoutMs: 500` for every request and timed out under full-suite load (1 in 3 runs on the old code). DONE: 5 s by default, 500 ms only for the hang case. Default suite 280/280 on 6 of 7 runs; one run with 8 failures did not reproduce in 4 more runs (host load, as in T-2).
  - **G2RO-F2** (found by G2-ro T10, 2026-12-22, **blocks G2**): with Administration: **read**, `GET /repos/{o}/{r}/rulesets/{id}` omits `bypass_actors`.
    - Fields returned: `_links`, `conditions`, `created_at`, `current_user_can_bypass` (about the App itself), `enforcement`, `id`, `name`, `node_id`, `rules`, `source`, `source_type`, `target`, `updated_at`.
    - So D23's "no bypass actor" can never be verified by a read-only App. Publishing stays gated (`bypass_actors_not_visible`), as designed.
    - Options:
      - **(A) recommended:** an owner attestation of "no bypass", bound to the ruleset id and `updated_at`. It is stored on the Hub host (a file, no migration) and expires as soon as GitHub reports a different `updated_at`. The Hub still verifies enforcement and the three rules itself.
      - (B) Administration: write for the App: breaks the read-only App; not recommended.
      - (C) drop the bypass check: weakens D23; not recommended.
    - **DONE (DG-D23B = A, 2026-12-22):** `src/hub/github/attestation.ts`, `checkMainRuleset(…, attest)` and `RulesetMonitor`/`GitHubIntegration` `attestations`, wired in `hub main`; the `hub attest-ruleset` command; a `doctor` line; runbook §9; plan-o8 16.5.1.
    - *Evidence:* `test/github-attestation.test.ts` (8):
      - unattested, other repo or id, and exact match;
      - the other D23 checks still apply (evaluate, a missing rule, a second ruleset);
      - a changed `updated_at` → stale, and re-attest;
      - a deleted or unreadable ruleset, a 500, and a damaged, exposed, symlinked, forged or wrong-version file;
      - a visible bypass list wins;
      - the monitor gate opens and closes;
      - the integration wiring and its audit source;
      - the preview refusals;
      - the CLI dry run, confirm, 0600, owner from the DB, refusals, and doctor.
    - **Independent review** (a separate reviewer on the diff) found 3 issues, all fixed with tests:
      1. Confirm could attest a version the owner never saw: confirm now requires `--updated-at` equal to the preview's value.
      2. The claim "any edit moves `updated_at`" was not confirmed on GitHub: it is now stated as an assumption, with owner test T10c before G2.
      3. A revoked or damaged attestation kept the gate open until the next 4-minute refresh: `gate()` now reads the file again for attestation-based results.
  - **T-6** (tracked separately, owner request): intermittent default-suite failures. **OPEN; the suite is not classified as fully stable.**
    - **Run A (after the G2RO-F1 fix):** 8 failures that did not reproduce in the next 4 runs. The log was not kept, so the cause is **unknown**.
    - **Run B (during DG-D23B, log kept):** 1 failure, `test/mvp-git-flow.test.ts:67`. Cause: a race in the test, not in the product. It read B's `remoteHeadSha`/`diffBaseSha` from a snapshot taken when B *completed*, which can be before B is verified (then both are null), and compared the review link with it. **Fixed:** the test now uses the snapshot taken after B is verified.
    - **Since then:** 3 of 3 runs at 289/289; the runs before the fix were 4 of 5 clean.
    - **Loop 2026-12-23 (after R2/R5, 309 tests, logs `/tmp/t6/run-23..45.log`):** 22 of 23 runs clean. Run 28 had 3 failures in 3 unrelated files (`orchestrator.test.ts:180`, `publish-permit.test.ts:175`, `tasks.test.ts:279`), each a `waitFor` timeout at ~62 s. Cause: **the Mac idle-slept** during that run (`pmset -g log`: Sleep 19:39:38, Wake 19:41:09 +0700), not a product or test race. The next 10 runs under `caffeinate -i` were all clean (309/309).
    - **Hypothesis for run A (unconfirmed):** the same idle sleep. Many unrelated timeouts at once fit that pattern, and T14 showed the same sleep on this machine. Run long loops under `caffeinate -i` and check `pmset -g log` for any failing run.
    - **Next:** every failing run keeps its log (`npm test > log`). Investigate the first recurrence of a run-A-style failure. Close T-6 only after a long clean streak *and* an explanation for run A.
  - **T10c PASS (2026-12-22):** on real GitHub, adding and then removing a bypass actor each moved the ruleset's `updated_at` (07:21:15.065Z → 13:02:53.846Z → 13:03:36.682Z), as seen by the read-only App. The DG-D23B binding holds.
  - **T10b PASS (2026-12-22):** on real GitHub, an attested ruleset opened the gate; adding a bypass actor closed it (`attestation_stale`), and removing it again did not reopen it without a new attestation.
    - Note for G2: the G2-ro Hub was bootstrapped with the placeholder owner `owner@example.invalid`, so the T10b attestation names that placeholder. The G2 Hub must be bootstrapped with the owner's real email.
  - **G2RO-F3** (found by G2-ro T14, 2026-12-22, **blocks G2**): **an attempt waiting for a node escapes the Git scope re-check and the D23 publishing gate.**
    - The scope gap and `gitPublishGate` are checked in `startAttempt`, when the session is *created*. The task's session was created at 13:11 (scope fine) and waited for a node.
    - The repo was removed from the installation; the Hub saw it at 13:21:40, and new tasks were refused.
    - When the node came online at 13:22, `schedule()` step 2 placed the waiting session **without re-checking**. `enforceGitScope` only looks at `running` tasks. The task ran to `local_committed` on a repo outside the installation.
    - Impact this time: a read-only fetch and a local commit, nothing written to GitHub.
    - **Same gap for D23:** a publishing attempt created while the ruleset was verified could be placed and push after the attestation went stale.
    - Proposed fix (small): in `schedule()` step 2, for a task session with a Git workspace, re-run `gitScopeGapForTask` and, for `publish: branch`, the publishing gate before assigning. On a gap, leave the session queued and set the task's wait reason (A-10: queued attempts wait). Add tests: a scope removed while waiting for a node, and a gate closed while waiting.
    - **DONE (DG-F3 approved 2026-12-22):**
      - `schedule()` step 2 calls `gitPlacementGap` before assigning a Git task's session: the scope re-check, plus the D23 gate for `publish: branch`. On a gap, `holdGitAttempt` keeps the session `queued`, sets the task's `wait_reason` and a `waiting` event, and assigns no node (A-10).
      - `clearGitHold` drops that reason once the gap is gone, so a later blocker such as quota is not shown as a Git one.
      - `enforceGitScope` also revokes a queued task whose attempt is `assigned` (start not delivered yet), never a finished task.
      - `pendingCommands` drops an undelivered `start` of a cancelled or ended session (in a transaction). It marks the session `cancelled_before_start` only while it is still `assigned`.
    - *Evidence:* `test/git-placement-recheck.test.ts` (7): scope revoked while waiting; D23 closed while waiting (no branch pushed until reopened); publish:none not held; a stale reason cleared; an assigned attempt revoked and never started; a cancelled task left untouched; a lost ack not mislabelled. Each of tests 1, 2 and 4–7 fails with its fix removed.
    - **Independent review:** 2 rounds.
      - Round 1: a stale wait reason; assigned sessions escaped revocation.
      - Round 2: the revocation query could rewrite finished tasks; the start drop could mislabel a started session, and was not in a transaction.
      - All fixed with tests.
    - **Not covered (owner to confirm scope):** D23 gates dispatch only. A quota-paused publishing session that auto-resumes, a running session, and an attempt assigned before the gate closed but not yet delivered are not stopped by D23. Scope revocation does cover running and assigned attempts.
  - **O8C-4 Pre-publish D23 re-check (A-21)**: **DONE (DG-PUB approved 2026-12-22, option (a))**; see "Result" below.
    - **Result:**
      - `src/hub/publish-permit.ts`: `PermitStore` keeps one-time permits in memory, bound to node, session, repo, branch and headSha. A permit lives 60 s and is consumed atomically; any mismatch burns it, and permits are revoked on cancel or when the session ends. A Hub restart drops them all (fail closed).
      - Hub `requestPublishPermit`, at `POST /node/v1/sessions/{id}/publish-permit`, checks:
        - the attempt, the workspace `local_committed` at exactly headSha, and the scope;
        - then D23 **live on GitHub** (`setGitPublishVerifier`, wired by `GitHubIntegration`: `RulesetMonitor.refresh` plus the attestation file);
        - then everything again after the GitHub call.

        Retryable denials become the task's `wait_reason` (ending in `(D23)`, or the scope text). Without a verifier, publishing fails closed.
      - Hub `claimWithPermit`, at `POST …/publish-permit/{permitId}/claim`, is the **only** way to reach `publish_claimed`. Push claims on the event stream are refused (`publish_claim_requires_permit`). The push verifier still checks the remote SHA (O8d-5, unchanged).
      - Agent `publishWithPermit`:
        - flushes the session's events first, then asks for a permit before every push;
        - on a denial or no answer, uses exponential backoff (2 s doubling to 5 min) and always asks for a **new** permit;
        - bounds the push by the permit's remaining lifetime, counted from the request;
        - reports the claim synchronously; a lost answer is resolved by the next request (`alreadyClaimed`), or by a no-op push and a new claim.
      - Cancel → `cancelled`. Pause or agent stop → `paused` through the existing pause/resume lifecycle. A failed push fails the attempt (as before).
      - The agent's event flush is now serialized (mutex).
    - *Evidence:*
      - `test/publish-permit.test.ts` (9):
        - D23 closing during the AI run;
        - scope revoked before publish, and revocation stopping the retries;
        - GitHub 500 and timeout during the live check;
        - expiry (and its `wait_reason`), single use, replay;
        - two concurrent claims with one permit (exactly one wins);
        - wrong head, branch and attempt;
        - everything re-checked after the D23 call;
        - pause while waiting → no push, then resume → publish;
        - a claim without a permit;
        - a push whose claim request was lost, and a push whose answer was lost;
        - no verifier → fail closed.
      - `git-contracts` now claims pushes through permits and asserts that the event path refuses them.
      - The main protections were each checked in reverse: the event-path refusal, single use, and the re-check after the D23 call.
    - **Independent review:**
      - Round 1 had 7 findings, all addressed:
        1. the contract tests;
        2. a pause or stop now pauses instead of failing;
        3. stopped is re-checked before the push, and the deadline is counted from the request;
        4. a failed push fails the attempt instead of looping;
        5. two reasons were not cleared;
        6. the flush had a cap;
        7. a cancel denial is now `cancelled`.
      - Round 2 had 2 findings, both fixed:
        1. A Hub restart, or a cancel, between permit and claim (`publish_permit_unknown`) was final after a successful push. It is now retried; the next request re-checks everything. Covered by the new test "the Hub forgets its permits".
        2. A push failing while cancelled is reported as `cancelled`.
      - Round 3 had 1 finding, fixed: a refused claim could leave a stale `wait_reason` on a finished task, or on one that moved to another attempt. It is now set only on the live, current attempt, and tested.
    - **Final evidence:**
      - default suite 306/306 ×2;
      - `test:ext` 23 + 1 skip;
      - `demo:live --check` 8/8: publishing through `hub main` with the real D23 verifier wiring, on the fake GitHub.
    - **Trade-offs and residual risks (reported to the owner):**
      - **(T1)** While a session waits for a permit it holds its node slot. Freeing it needs a new "publish pending" lifecycle, which the owner said not to design now.
      - **(T2)** A pause or agent restart while waiting resumes from the session's last checkpoint, so part of the turn may run again before a new permit is requested. Pushing still needs a fresh permit.
      - **(R1) FIXED 2026-12-23:** `runGit` spawns git in its own process group and SIGKILLs the whole group on timeout or output limit, so a surviving `git-remote-*`/`ssh` child can no longer push late; live groups are killed on process `exit`, and `src/agent/main.ts` now installs SIGINT/SIGTERM/SIGHUP/SIGQUIT handlers before `start()` (a repeat within 1 s is the same request, a later one forces exit). Spawn failures (EMFILE) reject as `git_failed` instead of throwing. Test `test/git-run-timeout.test.ts` (timeout, output limit, EMFILE, missing cwd; reverse-checked). Two independent review rounds (3 + 1 important findings, fixed). Residual: a group survives if the agent dies without `exit` (SIGKILL, crash).
      - **(R2)** ~~The node's events POST has no timeout~~ **FIXED 2026-12-23:** every Hub request of the agent has a limit (`hubTimeoutMs`, default 30 s; the long poll gets `pollWaitMs` on top, an events batch 1 s per 50 KB). Test: `test/agent-hub-timeout.test.ts` (reverse-checked: without the limit it hangs). Independent review: no significant findings; its two minor notes (slow uplink, comment wording) were applied.
      - **(R3)** The Git preflight in `publishBranch` runs before the push timeout starts. A very slow preflight (over about 10 s) can let the push end after the permit expired. The claim is then refused as expired, and the node asks again.
      - **(R4)** A push now has at most about 50 s, down from 120 s. A very large push fails the attempt.
      - **(R5)** ~~Only an owner pause while waiting is tested~~ **COVERED 2026-12-23:** `test/publish-permit.test.ts` ("across an agent stop or restart", durable node): a stop or restart while waiting pauses (recovery, with checkpoint), never pushes, resumes the same attempt and publishes with one new permit and one claim. Reverse check: removing the paused branch of `halted()` fails both tests. Notes: on a non-durable node a graceful stop cancels the attempt (by design of `stop()`); `!this.running` in `halted()` is a defensive fallback, since a graceful stop sets `stopRequest = 'pause'` first. Independent review: no significant findings.
      - **(R6) FIXED 2026-12-23** (owner-approved): a durable `stop()` aborts an in-flight publish-permit request (the live D23 check, up to 45 s), waits up to `stopWaitMs` (default 10 s, inside the 15 s stop timeout of the systemd/launchd units), always waits out a Git operation in flight (prepare, commit, push + its claim; bounded by per-command git timeouts), then stores any still-running session as paused(recovery) itself before closing the store and ignores its late outcome (no events, no persist, no late commit, no driver start). Non-durable stop unchanged. Tests in `test/publish-permit.test.ts` (R6: slow D23 check, D23 check error, deadline, commit in flight, prepare and push in flight, non-durable unchanged); each guard reverse-checked. Two independent review rounds (4 + 3 findings, all fixed). Residuals: a Git operation that outlasts the unit's 15 s stop timeout is killed by the service manager and recovered like a crash (raising `TimeoutStopSec`/`ExitTimeOut` is a deploy change for the owner); pre-existing: `stop()` overwrites a pending owner pause or cancel with pause(recovery), and a `start` arriving during stop is not refused.
    - **Gap:** the node publishes as soon as the last turn is committed (`src/agent/agent.ts` ~572–577, `GitEngine.publish`). It does not ask the Hub, so D23 is checked only at dispatch (A-20), possibly hours earlier.
    - **Proposed design:**
      1. **Permit request.** Before every push, the agent calls a new `POST /node/v1/sessions/{id}/publish-permit` with `{repo, branch, headSha}`.
      2. **Live checks.** The Hub checks:
         - the attempt is current (fencing, not cancelled);
         - the task is `publish: branch` and the workspace is `local_committed` at exactly `headSha`;
         - the scope still holds;
         - D23, with a **live ruleset check** (`RulesetMonitor.refresh`, attestation file read again), not the cached 5-minute result.
      3. **Allowed:** a single-use permit bound to session, branch and `headSha`, valid for 60 s, recorded in memory and in the audit.
      4. **Denied, or the Hub unreachable:** the agent does not push. The Hub sets the task's `wait_reason` (for example `git: publishing paused, main ruleset unverified (attestation_stale:…) (D23)`).
      5. **Waiting.** The session keeps its local commit and retries the permit with backoff while it is alive. The work is not redone, and no earlier permit is reused.
      6. **Push claims.** The Hub accepts a `publish_claimed` claim only together with a permit it issued and that has not been used. An unpermitted claim is refused and audited.
    - **Tests (fake GitHub):**
      - the permit is denied when D23 closes during a long session, and no branch appears;
      - a permit is single-use and expires;
      - an unpermitted push claim is refused;
      - the Hub being unreachable means no push;
      - the task publishes once D23 is valid again.
    - **Open design point for the owner:** where a denied session waits, either alive on the node retrying (simple; it holds a node slot) or ended as `local_committed` with a Hub-driven publish-only step later (frees the node, but adds a new step type).
  - **T14 PASS on re-run (2026-12-22, after `6b24054`):**
    - A waiting attempt on a removed repo stayed queued with the scope reason; the node came online and assigned nothing.
    - New tasks were refused.
    - After the restore, the same task ran.
    - The refresh cadence (10 min) is stretched by host sleep. The ops runbook already asks for the Hub to run as a service; a sleeping laptop delays every GitHub check.
  - **T12 = DEFERRED_BY_OWNER** (2026-12-22): not PASS. No rotation or replacement of any credential in G2-ro.
  - **G2RO-T-pending:** T13 (bypass toggle, key rotation, a runtime key break, an installation scope change).
  - **G2RO-H1** (hardening, after G2-ro): limit installation tokens to the job's repositories (`repositories` in the token request). Backlog, not MVP.
- **O8B2-S** — NEEDS_OWNER_DECISION(DG-B2).
- **G2** — NEEDS_OWNER_DECISION(DG-G2).

Scope and acceptance for these: plan-o8 16.13; G2-ro in detail: plan-g2ro.md.

### O9-1…O9-4 Stats — NEEDS_OWNER_DECISION(DG-O9)
The plan is in plan-o9-stats.md:
- O9-1: V1 Hub metrics query layer.
- O9-2: V2 usage aggregation.
- O9-3: the PWA Stats screen replaces the mock.
- O9-4: V3 GitHub metrics (after O8d).

---

## Productization

### P1 Hub doctor — DONE
- **Goal:** `npm run hub -- doctor`: warn on a non-loopback, non-tailnet bind; show the tailnet URL when `tailscale` is present; check the master key, the DB path permissions and the mode flags; warn when the node heartbeat timeout is below 10 s (T-1).
- **Files:** `src/hub/doctor.ts` (new), `src/hub/main.ts`.
- **AC:** `0.0.0.0` / a public bind is flagged; no network calls except the local `tailscale status --json` (optional).
- **Tests:** unit tests for the bind classifier.
- **Result:**
  - `src/hub/doctor.ts`: `classifyBind` returns loopback, tailnet (100.64/10, `fd7a:115c:a1e0::/48`), private, any, public or hostname.
  - `doctor(env)` checks:
    - **bind:** ok for loopback or tailnet; warn for LAN or a hostname; crit for any or public;
    - **port;**
    - **files:** data dir 0700; `master.key` 0600 and 32 bytes; `hub.db`, `-wal`, `-shm` and `owner.token` 0600, owned by the Hub user, not symlinks;
    - **flags:** node timeout < 10 s (T-1), mode B enabled, bootstrap email left set, missing UI dir;
    - **GitHub:** the integration state.
  - The optional local `tailscale status --json` gives the tailnet address and the `/app/` URL.
  - CLI: `npm run hub -- doctor` runs before `main.ts` creates anything and exits 1 on any crit.
  - *Evidence:* `test/doctor.test.ts`:
    - 16 bind cases;
    - perms, key length and flags;
    - tailnet parsing;
    - the CLI exits 1 for `0.0.0.0` and 0 for loopback, and creates no files.
    - A manual run on this machine is clean. Default suite 259/259.
  - The GitHub line changes when O8D-10b lands.

### P2 Service units and runbook — DONE
- **Goal:** launchd plists and systemd units (templates) for the Hub and the agent, plus `docs/runbook-operations.md` (install, upgrade, logs, rotate tokens).
- **AC:** templates are validated by a test (well-formed plist/unit, no secrets inline).
- **Note:** installing them is an owner action.
- **Result:**
  - `deploy/launchd/ai.fleet.{hub,agent}.plist` and `deploy/systemd/ai-fleet-{hub,agent}.service`: placeholders only, no secrets, umask 077, restart on failure.
    - The Hub binds `__TAILSCALE_IP__`.
    - The systemd Hub runs `doctor` as `ExecStartPre`.
    - The agent unit has no `NoNewPrivileges`, because the O8b2 launcher uses sudo.
  - `docs/runbook-operations.md`: placeholders, doctor first, install (LaunchAgents/LaunchDaemons, systemd), first-start bootstrap, upgrade, logs and health, backup/restore/retention, and rotating node/owner tokens, the PAT and the master key.
  - *Evidence:* `test/deploy-templates.test.ts`:
    - `plutil -lint` OK;
    - unit sections present;
    - no secret or assignment patterns, no `0.0.0.0`, no personal paths;
    - every placeholder is documented;
    - doctor gates the Hub;
    - the agent keeps sudo possible.
    - Default suite 264/264.

### P3 Backup, restore and retention — DONE
- **Goal:**
  - `npm run hub -- backup <file>` (`VACUUM INTO`, online);
  - `restore-check <file>` (opens the copy and checks integrity and table counts);
  - event retention for terminal sessions older than N days. Never for open jobs; never audit rows.
- **Tests:** backup while writing; integrity; retention keeps open jobs.
- **Result:**
  - `src/hub/maintenance.ts` and CLI subcommands (`npm run hub -- …`, run before the server starts):
    - `backup <file>`: `VACUUM INTO` from a read-only connection; 0600; refuses to overwrite. `master.key` is not included and is kept separately.
    - `restore-check <file>`: read-only; `integrity_check`, row counts per table, and the core tables must exist; exit 1 otherwise.
    - `retention --days N [--apply]`: N ≥ 7, dry run by default. It deletes only events of sessions in `completed|failed|cancelled` last updated before the cutoff whose task's job is not open. Audit, sessions, tasks, jobs, approvals and reports are kept; one `retention.apply` audit row is added.
  - Nothing runs on real data; only owner-run commands.
  - *Evidence:* `test/maintenance.test.ts`:
    - a backup taken during concurrent writes passes the restore check;
    - a junk file fails;
    - overwrite is refused;
    - retention: dry run deletes nothing, `--apply` deletes only the plain and closed-job sessions' events, the open job's events and all audit rows stay, and it is idempotent;
    - the CLI round trip works.
    - Default suite green.

### P4 Web Push — NEEDS_OWNER_DECISION(DG-P4)
- **Goal:** VAPID (ES256) and aes128gcm payload encryption with `node:crypto`; subscriptions per user; notify on approval requested and on a job finished.
- **Note:** implemented and tested against a fake push endpoint once DG-P4 is approved.

## Dogfood MVP track (2026-12-23)

Plan and order: development-plan.md §0. Timing columns are minutes: implement / wait / test / review / rework.

- **DF-0** O8C-4 residuals: R2 `70980e8`, R5 `59b1b61`, R6 `2849f81`, R1 `3deba41`. **DONE.** Timing (R6 + R1 in parallel): 45 / 10 / 35 / 25 / 30; bottleneck: test runs under heavy machine load (two agents plus suites in parallel, load average ~124).
- **DF-1** PWA Retry (failed task; asks before forcing past a lost attempt, which the Hub audits) and Cancel (live task) on the job page, open jobs only; uses the existing owner tools `task_retry`/`task_cancel`, no API change. Tests: `test/ui-git.test.ts` (render rules, escaping), `scripts/ui-check/live-retry.ts` 4/4 in headless Chrome. **DONE.** Timing: 15 / 0 / 10 / 0 / 0.
- **DF-2** `npm run dogfood:check`: one preflight for the dogfood setup (Hub doctor, GitHub integration and repo list, node policy for `github.com/ncd/ai-fleet`, credential file checks, Claude login probe without a session); proven on the fake GitHub. **READY.**
- **DF-3** One-page gate checklist for the owner. **READY.**
- **DF-4** Owner gates (repo + ruleset + App, DG-G2 PAT, DG-B2 or waiver, DG-AI). **Waiting for the owner.**
- **DF-5** First real dogfood run. Blocked by DF-4.

