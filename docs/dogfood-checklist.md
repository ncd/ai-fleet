# Dogfood checklist — owner steps

Goal: run AI Fleet on its own repo `ncd/ai-fleet`. Owner steps only; the agent does the rest (see the end). Status and task IDs: [development-plan.md](development-plan.md) §0.

## 0. Done

1. `ncd/ai-fleet` is pushed (`main`) and **public** (2026-12-23). Rulesets are not enforced on private repos on the current plan, so public is required.
2. Secret scan of all 131 commits was clean (only fake test keys). Commit author emails are visible publicly.

## 1. Ruleset on `main` (D23)

1. Settings → Rules → Rulesets → New branch ruleset.
2. Name `main-protect`. Enforcement **Active**. Bypass list **empty**.
3. Target: Include default branch.
4. Rules: Restrict deletions; Require a pull request before merging (required approvals `0`); Block force pushes.
5. Save. Note the ruleset id (last number in the URL).
6. Tell the agent the id. It previews the attestation; you confirm and run `npm run hub -- attest-ruleset` (check the bypass list is empty). Gate: DG-D23B.

## 2. GitHub App `ncd-fleet-test` (App ID 6340238, installation 195965351)

1. Install App → Configure → Only select repositories.
2. Add `ai-fleet` (keep `aifleet-test`). Save.
3. Permissions stay read-only.

## 3. DG-B2 — node user isolation (choose one)

- **(a, recommended)** Create users `fleet-node` and `fleet-ai`, group `fleet-work`, the launcher and sudo rule, and the `fleet-ai` Claude login. Follow [runbook-macos-isolation.md](runbook-macos-isolation.md) §1–4.
- **(b) Waiver: not available today.** The agent refuses to start when it holds a Git write credential and runs `claude-code` without `aiLauncher` (D19/TG17). A waiver would need a code change to that security rule, which is a separate owner decision; AI sessions would then run as your user and could read the PAT, the App key and your other files.

## 4. DG-G2 — fine-grained PAT (node only)

1. Open github.com/settings/personal-access-tokens/new.
2. Name `fleet-node-ai-fleet`. Expiry 30 days.
3. Resource owner `ncd` (orgs may need "allow fine-grained tokens").
4. Only select repositories → `ncd/ai-fleet`.
5. Repository permissions: Contents **Read and write**. Metadata read is automatic. Nothing else.
6. Generate, then save straight to a 0600 file. **Never paste the token in chat.**
   - (a) Fleet-node user:
     `sudo -u fleet-node sh -c 'umask 077; mkdir -p ~/.config/ai-fleet; cat > ~/.config/ai-fleet/github-token'`
     then paste the token, press Enter, and press Ctrl-D.
   - (b) Your user (copy the token to the clipboard first):
     `umask 077; pbpaste > ~/.config/ai-fleet/node/github-token; chmod 600 ~/.config/ai-fleet/node/github-token; pbcopy < /dev/null`

## 5. DG-AI — standing quota

Send one message, for example:

> DG-AI dogfood APPROVED: real Claude Code, repo ncd/ai-fleet only, max 10 sessions/day, stop on quota warnings.

## 6. Then the agent

1. Configures the Hub (plus App env) and the node config for `ncd/ai-fleet`.
2. Runs `npm run dogfood:check` (offline preflight).
3. Runs the first small dogfood job (DF-5).

## What stays gated

- Push or merge to `main` only through a PR, merged by you.
- No deploy.
- Credential rotation only by you.
