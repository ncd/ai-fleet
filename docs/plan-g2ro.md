# G2-ro execution plan — first contact with real GitHub, read-only (DG-G2RO)

Status: **approved 2026-12-22** (decisions in §10: probe yes, Mac host node, Orca generates the deploy key). **Run 1 (2026-12-22)** stopped on G2RO-F1: real installation tokens failed the client's format check. Fixed in `f50282d` (owner-approved).

**Run 2 (2026-12-22): done. One finding, G2RO-F2, which blocks G2.**

| Test | Result |
|---|---|
| T1 | pass: exit 1, "chmod 600", nothing created |
| T2 | pass: granted exactly the six reads, `selected` |
| T3 | pass: scope = `["github.com/ncd/aifleet-test"]` |
| T4 | pass: `repo_not_allowed … is not in the GitHub installation` |
| T5 | pass: `baseSha` = `main` = `3a73751` |
| T6 | pass: `base_ref_not_found` |
| T7 | pass: fetched over SSH with the deploy key, committed locally (`d346a43`), state `local_committed`, not verified. GitHub still has only `main@3a73751`. |
| T8 | pass: `repo_not_allowed … not in the node allowlist` (no `push-fleet` node) |
| T9 | pass: with a wrong pinned host key, the task fails with `git_fetch_failed`. Also checked at the transport level. |
| T10 | **finding G2RO-F2:** the ruleset is `active` with `deletion`, `non_fast_forward` and `pull_request` (all field names as assumed), but a read-only token does **not** get `bypass_actors`, so D23 reports `bypass_actors_not_visible` (fail closed) |
| T10b, T12, T13, T14 | skipped (optional owner actions) |
| T11 | pass: compare, commit, pulls and check-runs shapes match the code |
| T15 | pass: 0 key fragments in 134 files (logs, Hub DB/WAL, node state, evidence) |
| T16 | pass: 10 GET + 1 token POST; rate limit remaining ≥ 4994 |

- Audit: `github.repos_refreshed`, `git.base_resolved` ×2, `git.base_unresolvable`.
- No leftover processes.
- Evidence: `~/.local/share/ai-fleet/g2ro/evidence/` (`probe-2.json`, `run-results.json`, `t10-ruleset-fields.log`, logs). No repository, GitHub App, key or deploy key exists yet, and the Hub has never connected to GitHub. DG-B2 and DG-G2 stay separate gates. P4 and O9 are outside the MVP.

Scope rule: **no feature work.** G2-ro runs the code and contracts as they are at `39519a1`. The only code it may need is listed in §3 (readiness gaps). Each such item needs its own owner OK.

## 1. Goal and acceptance

**Goal:** show that the parts built against the fake GitHub behave the same against real GitHub, without any write path. That means App auth, installation scope, base resolution, the node's fetch at an exact SHA, the local commit and the D23 ruleset check. It also confirms the API assumptions in plan-o8 16.15 item 7 before G2.

**Acceptance (plan-o8 16.13, G2-ro):**
- the App reads refs and the Hub verifies `base_sha`;
- the read-only node fetches with its deploy key;
- work stays `local_committed`;
- the ruleset check result is reported;
- no PAT on any machine.

**Explicitly out of scope:**
- any push, branch creation, PR, merge or ruleset change by Fleet;
- any AI run;
- the macOS isolation users (DG-B2);
- the write-enabled run (DG-G2).

## 2. Topology for the run

| Part | Where | Notes |
|---|---|---|
| Hub | The owner's Mac, `FLEET_HUB_HOST=127.0.0.1`, **dedicated data dir** `~/.local/share/ai-fleet/g2ro/hub` | Separate from the demo and any other Hub, so cleanup is deleting one directory. Never `.fleet-demo`. |
| Read-only node | **Mac host process** (`src/agent/main.ts`), drivers `script-runner` only, `git.repos[].access = read`, `git.sshKeyFile` + `git.knownHostsFile` | Recommended (§3, R-3). No code change needed. A Docker node needs R-3 first. |
| GitHub | `api.github.com` (Hub, App token) and `github.com:22` (node, deploy key) | No `FLEET_GITHUB_API_URL` override. |

## 3. Readiness gaps found in the review (before the run)

| # | Gap | Impact | Proposal | State |
|---|---|---|---|---|
| R-1 | This plan, the runbook steps and the security review | — | This document | **Done** (docs only) |
| R-2 | **No read-only probe.** The Hub checks the `main` ruleset only for queued or running *publishing* tasks. G2-ro cannot publish, because a publish task needs a `push-fleet` node and `task_create` refuses one without it. So the D23 check, `compare`, `commits/{sha}`, `pulls?head=` and `check-runs` would never be called. Risk 16.15 #7 would stay unconfirmed. | G2 would be the first time these API shapes meet real GitHub. | A test tool, `scripts/g2ro-probe.ts`, with no product change: GET-only through the existing `GitHubClient` and `appKeyFileProvider`. It prints the token's granted permissions, the installation repos, the `main` SHA, `checkMainRuleset`, and the shape (field names and types only, never values beyond SHAs) of `compare`, `commits/{sha}`, `pulls?head=` and `check-runs`. It is tested offline against `FakeGitHub`. | **Done** (`scripts/g2ro-probe.ts`, `test/g2ro-probe.test.ts`) |
| R-3 | **Docker cannot use a deploy key.** The image installs `git` with `--no-install-recommends`, so it has **no `openssh-client`**. `scripts/docker-node.ts` has no bind mounts by design, and the agent config is baked in (`/etc/fleet/agent.json`), so there is no way to hand the container a key, `known_hosts` or a Git policy. | Plan-o8 16.13 says "the Docker read-only key clones". As built, that cannot run. | **(a) Recommended:** run G2-ro with a Mac host node that has the same read-only policy and deploy key. This needs no change and proves the same Hub and engine paths. Defer the Docker deploy key to a follow-up (G2RO-D). **(b)** Add `openssh-client` to the image and a read-only secret mount (key, `known_hosts`, policy file) to `docker-node.ts`. This changes the Docker isolation boundary (a host bind mount) and needs its own approval. | **NEEDS_OWNER_DECISION** |
| R-4 | **The first real SSH fetch.** `sshFetchEnv` is unit-tested, but no test has ever spoken SSH to a server; the test transports are `git daemon` and http. | The first SSH handshake happens in G2-ro. | Accept: T7 and T9 cover it, and a failure fails closed (the task fails, nothing is written). | Accepted risk |
| R-5 | **TLS on a managed laptop.** A TLS-inspecting proxy or endpoint agent would make Node's `fetch` reject `api.github.com`. | The Hub reports `network` errors and the integration stays unverified. This fails closed, but blocks the run. | Pre-check P-6. Never disable TLS verification; if needed, add the corporate CA with `NODE_EXTRA_CA_CERTS` (owner decision). | Pre-check |

## 4. Credentials and minimum permissions

The run uses no PAT, no OAuth user token, no AI credential and no Hub-held Git credential.

| # | Credential | Created by | Minimum scope | Stored at | Lifetime |
|---|---|---|---|---|---|
| C1 | **GitHub App** (no secret itself) | Owner | Repository permissions, all **Read-only**: Metadata, Contents, Pull requests, Checks, Commit statuses, Administration. Everything else (including all account and organization permissions) is **No access**. Webhook **inactive**, no callback URL, no user authorization. "Only on this account". | GitHub | Keep for G2, or delete in cleanup |
| C2 | **App installation** | Owner | **Only select repositories** → the test repo only | GitHub | Uninstall in cleanup |
| C3 | **App private key** (PEM) | Owner generates it in the App settings (download) | Whatever C1 grants. The Hub additionally **down-scopes every installation token** to exactly the six read permissions (`READ_PERMISSIONS`), so even a mis-set App never gives the Hub a write token. | Hub host, `~/.config/ai-fleet/github/app.pem`, dir 0700, file 0600, Hub user (runbook-operations §8). Never in the repo, a chat, the DB or a backup. | Delete on GitHub in cleanup (that revokes it) |
| C4 | **Deploy key** (ed25519) | Generated locally on the node machine (by the owner, or by Orca with explicit approval: the private half is never printed or copied). The owner adds the **public** half on GitHub. | Read-only: "Allow write access" **unchecked**; one repo | Node host, `~/.config/ai-fleet/node/deploy_key` (dir 0700, file 0600, agent user). Not in `~/.ssh`. | Delete on GitHub and locally in cleanup |
| C5 | `known_hosts` for `github.com` (not a secret) | From GitHub's published SSH host keys, checked against the fingerprints on GitHub's docs page (not trust-on-first-use) | — | Node host, 0644, not group/other-writable | Keep |

**Why Administration: read:** D23 must see `bypass_actors` on rulesets, and GitHub only shows that field to callers with Administration access. Without it the check fails closed (`bypass_actors_not_visible`), so publishing could never be allowed in G2. It is read-only and covers only the test repo.

**Why Commit statuses: read:** it is not used yet (CI means check runs, O8D-8). It is kept so the G2 App does not need a permission change; the owner may drop it. If dropped, remove `statuses` from `READ_PERMISSIONS`, which is a code change: GitHub answers 422 when a token asks for a permission the App lacks.

**Repo visibility (owner decision, 2026-12-22):** GitHub does not enforce rulesets on a private repo under the owner's current plan ("won't be enforced … until you move to GitHub Team"). D23 would then always fail closed, and T10 could not be verified. The owner chose to make the test repo **public**. It holds only a README and nothing secret. Everything else is unchanged: the App and the deploy key stay read-only, and there is still no write API.

**Consequence for G2 and v0.1:** under D23, Fleet can publish only to repos whose `main` ruleset GitHub actually enforces. For the owner's private repos that needs a paid plan, or they stay unpublishable (by design, fail closed). This is recorded for the G2 plan.

## 5. Who does what

### 5.1 Owner, on GitHub (Orca cannot and must not do these)

| Step | Action | Check |
|---|---|---|
| O-1 | Create the test repo on the owner's account: **`ncd/aifleet-test`, public** (decided 2026-12-22, see below). Originally planned private. Initialize it with a README on `main`. No secrets, no real code. | The repo exists, its default branch is `main`, and it has 1 commit. |
| O-2 | Add a **repository ruleset** targeting `main`: enforcement **Active**, rules "Require a pull request before merging", "Block force pushes" and "Restrict deletions". **No bypass list.** | Settings → Rules shows one active ruleset on `main`. |
| O-3 | Create the **GitHub App** exactly as C1 (read-only permissions, webhook off). | The App's permission page lists only the six read permissions. |
| O-4 | **Install** it on the account, "Only select repositories" → the test repo (C2). Note the **App ID** and **installation ID** (from the installation URL). | The installation shows 1 repository. |
| O-5 | **Generate a private key** (C3), download it, and give it to the Hub host only by moving the file, never by pasting it into a chat. | One key is listed in the App. |
| O-6 | Add the **deploy key** public half (C4) to the test repo, with write access **unchecked**. | Settings → Deploy keys shows it as "Read-only". |
| O-7 (optional, for T10b) | Temporarily add a bypass actor (Repository admin) to the ruleset, then remove it. | — |
| O-8 (optional, for T14) | Remove the repo from the installation during the run, then add it back. | — |

### 5.2 Orca, on the machine (only after DG-G2RO is approved; every step is read-only toward GitHub)

| Step | Action |
|---|---|
| A-1 | Pre-checks P-1…P-7 (§6), offline. |
| A-2 | Install C3 per runbook §8: `install -d -m 700`, `install -m 600`, remove the download. Run `doctor` and check the `github` line is ok. |
| A-3 | Generate C4 (if delegated) with `ssh-keygen -t ed25519 -N '' -C fleet-g2ro-readonly`. Give the owner the **public** half for O-6. |
| A-4 | Write C5 from GitHub's published host keys, then verify the fingerprints against the docs page. |
| A-5 | Write the dedicated Hub env and agent config (§2): `access: read`, `remote: git@github.com:<owner>/fleet-g2ro-test.git`, `sshKeyFile`, `knownHostsFile`, `script-runner` only. |
| A-6 | Start the Hub and the node and enroll the node. |
| A-7 | Run T1–T16 (§7) and collect evidence into `~/.local/share/ai-fleet/g2ro/evidence/` (no secrets). |
| A-8 | Run the leak scan (T15), then cleanup C-1…C-5 (§8, Orca's part), and report. |

Orca never: pushes, creates or deletes branches, opens PRs, changes repo settings or rulesets, runs an AI CLI, prints a key, or keeps a credential outside the paths in §4.

## 6. Pre-checks (offline, before any GitHub contact)

| # | Check | Expected |
|---|---|---|
| P-1 | `npm test`, `npm run test:ext` at the run commit | `fail 0` |
| P-2 | `git status` | clean; the run commit is recorded in the evidence |
| P-3 | `doctor` with the G2-ro env, before the key exists | `github` CRIT "does not exist", so the Hub refuses to start (fail-closed proof) |
| P-4 | Key dir and file modes after A-2 | 0700 / 0600, owner = Hub user; `doctor` ok |
| P-5 | Agent config check (`checkSshFiles` runs at agent start) | starts; with key mode 0644 it refuses |
| P-6 | TLS reachability: `curl -sS -o /dev/null -w '%{http_code}' https://api.github.com/zen` (unauthenticated, no credential) | `200` without a certificate error; otherwise stop (R-5) |
| P-7 | No `FLEET_GITHUB_API_URL` in the Hub env | `doctor` shows `https://api.github.com` |

## 7. Test cases

"Hub" means checks through the owner MCP (`task_get`, `fleet_capabilities`) or `audit`. "GH" means what the owner sees in the GitHub UI.

| # | Case | Steps | Expected result |
|---|---|---|---|
| T1 | Fail closed on a bad key | Key 0644, then the Hub starts | Exit 1, "chmod 600", no key text; restore 0600 |
| T2 | Token mint, read-only | Start the Hub | Log "GitHub read integration configured". First tick: one `POST /app/installations/<id>/access_tokens` asking for the six read permissions. With R-2, the probe prints the granted permissions = exactly those six, all `read`. |
| T3 | Installation scope | Wait one tick | `github_integration.repos` = `["github.com/<owner>/fleet-g2ro-test"]`, nothing else |
| T4 | Scope refusal | Job with `allowedRepos` = another repo of the owner (not in the installation), then a Git task on it | `task_create` refused with the scope gap (not in the installation; `repoScopeGap`). No GitHub request for that repo. |
| T5 | Base resolution | Job with the test repo; task `git: { repo, baseRef: 'main', publish: 'none' }`, `script-runner` prompt writes `g2ro.txt` | `git.baseSha` = the `main` SHA shown in GH; audit `git.base_resolved` |
| T6 | Unknown base | `baseRef: 'does-not-exist'` | The task fails with `base_ref_not_found` after one 404; no retries |
| T7 | Fetch at exact SHA over SSH with the deploy key | Same as T5 | The node fetches `baseSha` with `GIT_SSH_COMMAND` (this key only, pinned hosts). The worktree is created, the file written, and the commit made with the D24 identity. Hub: `git.state = local_committed`, `headSha` ≠ `baseSha`. GH: **no new branch, no new commit.** |
| T8 | No publish path | `task_create` with `publish: 'branch'` | Refused at creation (no `push-fleet` node). The node config has no `credentialFile`; `grep` of the node state finds no PAT. |
| T9 | Host key pinning | Agent with a `known_hosts` holding a wrong key for `github.com` | The fetch fails (`StrictHostKeyChecking`), the task fails, nothing is written. Restore C5. |
| T10a | D23 ruleset (needs R-2) | Probe `checkMainRuleset` | `verified: true`, `rulesetIds` = [the O-2 ruleset]. Field names confirmed: `rules[].type`, `rules[].ruleset_id`, `rulesets/{id}.enforcement`, `bypass_actors` visible as an array. |
| T10c | **PASS 2026-12-22:** `07:21:15.065Z` → add Repository admin bypass → `13:02:53.846Z` → remove it → `13:03:36.682Z`; evidence `t10c.log`. `updated_at` moves on a bypass-list-only edit (DG-D23B assumption; owner action) | Note `updated_at` (probe or `attest-ruleset` preview). Add a bypass actor and preview again. Remove it and preview again. | `updated_at` changes after each edit. If it does not, the attestation binding is insufficient: block G2 and revisit DG-D23B. |
| T10b | **PASS 2026-12-22 (rewritten for DG-D23B):** the owner checked the bypass list was empty and attested `13:03:36.682Z` → the Hub's `RulesetMonitor` with the attestation file: verified (`owner_attestation`), gate open. Bypass actor added → `attestation_stale:ruleset_30196598`, gate closed. Bypass removed → still `attestation_stale` (`updated_at` now `13:08:37.773Z`), gate closed until a new attestation. Evidence `t10b.log`. *Original wording (probe sees the bypass actor) cannot run: a read-only App never sees `bypass_actors`.* | D23 bypass (optional, O-7) | Bypass actor added → probe → removed → probe | `bypass_actor:RepositoryRole:ruleset_<id>`, then `verified: true` again |
| T11 | API shapes (needs R-2) | Probe `compare main...main`, `commits/<main sha>`, `pulls?head=<owner>:main&state=all`, `commits/<sha>/check-runs` | Shapes match what the verifier, poller and merge code read: `status`, `merge_base_commit.sha`, `commit.author.{name,email}`, an array of pulls, and `check_runs[]` (`name`, `status`, `conclusion`). Any difference → a G2 blocker filed in the backlog, no code change in G2-ro. |
| T12 | **DEFERRED_BY_OWNER (2026-12-22):** not run, not passed. No credential is rotated or replaced in G2-ro. Rotation drill (optional) | O-5 again (a second key), atomic swap per runbook §8, wait for the next mint (or restart), delete the old key in GH | Reads continue with the new key. With the old file restored, the mint gives `auth` (the deleted key is rejected). |
| T13 | Key break at runtime | `chmod 644` while running; force a mint by restarting is **not** allowed (the Hub refuses), so wait for the hourly mint or skip | Next mint: generic `auth`, tasks show the error, no fallback. Optional because of the wait. |
| T14 | **FAIL → G2RO-F3 (2026-12-22):** scope refreshed 13:21:40 and a new task was refused, but an attempt already waiting for a node ran at 13:22 on the removed repo (read-only fetch and local commit only). Evidence `t14.log`. **Fixed by DG-F3 (`6b24054`). Re-run PASS 2026-12-22:** repo removed → scope `[aifleet-scratch]` at 13:52:43; the waiting task got `git: repo … is no longer in the GitHub installation`; a new task was refused; node `g2ro-mac` came online and the task **stayed queued: session not assigned, 0 start commands**. Restored → scope `[aifleet-test]` at 14:17:10 and the same task ran to `local_committed`. The restore took ~13 min, not ≤ 10, because the Mac idle-slept 14:07:14–14:17:09 UTC (`pmset` log); the Hub refreshed 1 s after wake. Leak scan 0/118. Evidence `t14-rerun.log`. Revocation (optional, O-8) | Remove the repo from the installation while a Git task is queued | After the next refresh (≤ 10 min) the scope is empty and the task waits or is cancelled (O8D-6). Add the repo back. |
| T15 | Leak scan | After the run: search the Hub log, agent log, Hub data dir (DB, WAL), agent state dir and evidence dir for any 40+ char line of the App key and the deploy key | No match. The deploy key appears only in its own file. |
| T16 | Request discipline | From the Hub log or the probe output | Only `GET` plus the token `POST`. Rate-limit remaining stays far from 0 (the expected volume is a few hundred requests per hour at most). |

**Abort criteria:** stop at once, then run cleanup if any of these happens:
- a token or response shows a write permission;
- any non-GET request other than the token mint;
- key material in any output;
- an unexpected branch or commit on GitHub;
- TLS errors that would need verification turned off.

## 8. Rollback and cleanup

Fleet writes nothing to GitHub in G2-ro, so there is no GitHub data to roll back. Cleanup removes access and local state.

**Owner (GitHub):**
- C-O1: delete the App private key(s). This is immediate revocation and also covers a leaked copy.
- C-O2: remove the deploy key from the repo.
- C-O3: uninstall the App, or keep it installed only on the test repo for G2 (owner's choice; the key is deleted either way and a new one is made for G2).
- C-O4: keep the test repo for G2, or archive or delete it.
- C-O5 (if O-7 or O-8 ran): check that the ruleset has no bypass actor and the installation scope is back to the test repo.

**Orca (machine):**
- C-1: stop the node and the Hub (SIGTERM). Check that no `git`/`ssh` child process is left.
- C-2: delete C3 and C4 locally (`rm -P`). C5 may stay. Check `find ~/.config/ai-fleet -type f` lists nothing secret.
- C-3: remove the G2-ro env from the shell and service; `doctor` shows `github` off.
- C-4: keep `evidence/` (no secrets, checked by T15). Delete the Hub and agent state dirs, or archive them if the owner wants them for G2 (they hold repo names and SHAs only).
- C-5: restore anything a test changed (T1/T9 modes and files), then run the default suite again: `fail 0`.

**Partial rollback:** each step can be undone alone. Deleting the App key (C-O1) alone fully cuts the Hub off; removing the deploy key (C-O2) alone fully cuts the node off.

## 9. Security review of the code paths that meet real GitHub

| # | Area | Finding | Verdict |
|---|---|---|---|
| S-1 | `GitHubClient` | GET only plus the token POST; `redirect: 'error'`; 15 s timeout; 5 MiB body cap; path guard; typed errors with no key, JWT or token text; tokens in memory only. | OK |
| S-2 | Token scope | Every token is down-scoped to the six read permissions even if the App has more. It is not limited to listed repositories: it covers the whole installation. | OK for G2-ro because the installation has one repo (C2). Hardening for later: add `repositories` to the token request. Backlog, not now. |
| S-3 | App key | Fail-closed file and directory rules; read again at every mint; never in the DB or backup (O8D-2b). | OK |
| S-4 | Deploy key | `GIT_SSH_COMMAND` with this key only (`-F /dev/null`, no agent, `BatchMode`, `StrictHostKeyChecking=yes`, pinned `known_hosts`, no forwarding). Used for fetch only; the push path never reads it (static test). | OK. The first real handshake is R-4. |
| S-5 | Remote override | The scp/ssh URL is validated against option injection. It is local only and never reported to the Hub. | OK |
| S-6 | `ssh` binary | Resolved from the agent's `PATH` (`/usr/bin/ssh` on macOS). | Accept; the agent's `PATH` is set by the service template. |
| S-7 | TLS | Node's default CA store and full verification. There is no switch to disable it. | OK. See R-5 for managed laptops. |
| S-8 | Audit content | The verifier records the GitHub commit author `name <email>` (D24 fleet identity). In G2-ro nothing is published, so nothing is recorded. | OK |
| S-9 | `FLEET_GITHUB_API_URL` | Allows http on loopback only. Production leaves it unset; `doctor` prints the origin. | OK (P-7) |
| S-10 | Docker | Has no SSH client and no way to receive a key (R-3), so a Docker node cannot reach a private repo at all. | Safe as built; a capability gap, not a risk |
| S-11 | Logs | The Hub logs the App ID, installation ID and tenant ID; none of them is secret. The agent logs no remote URL. | OK |

## 10. Decisions needed to start (batched)

1. **DG-G2RO itself:** approve the run as described (§5–§8).
2. **R-2:** may Orca add the read-only probe `scripts/g2ro-probe.ts`? It is test tooling, with no product or contract change. Without it, T2 (granted permissions), T10 and T11 are not run, and risk 16.15 #7 stays open until G2. **Recommended: yes.**
3. **R-3:** run G2-ro on a Mac host node? **Recommended.** The Docker deploy key would become a separate follow-up that needs an image and isolation change.
4. **C4:** does Orca generate the deploy key on the machine (private half never shown), or does the owner? **Recommended: Orca, after approval.**
5. **Machine:** the run uses the owner's GitHub account from this Mac. The owner confirms that this machine may hold the App key and deploy key for the run.
