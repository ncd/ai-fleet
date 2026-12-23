# Runbook — running AI Fleet as personal infrastructure (P2)

Status: templates and steps. **Installing them on a machine is the owner's action.** Nothing in the repository installs services by itself.

Templates: `deploy/launchd/*.plist` (macOS) and `deploy/systemd/*.service` (Linux). They contain no secrets; the secrets stay in their 0600 files.

## 1. Placeholders

| Placeholder | Meaning | Example |
|---|---|---|
| `__NODE__` | Absolute path of Node 26 (`mise which node`) | `/Users/me/.local/share/mise/installs/node/26.15.1/bin/node` |
| `__REPO__` | The checked-out repository | `/Users/me/ai-fleet` |
| `__DATA_DIR__` | Hub data dir (`hub.db`, `master.key`, `owner.token`, all 0600) | `/Users/me/.local/share/ai-fleet/hub` |
| `__TAILSCALE_IP__` | The Hub machine's Tailscale IPv4 (`tailscale ip -4`); never `0.0.0.0` | `100.90.1.2` |
| `__LOG_DIR__` | Log directory (0700) | `/Users/me/Library/Logs/ai-fleet` |
| `__HUB_USER__` / `__AGENT_USER__` | The OS users that run them (agent: `fleet-node` with isolation) | `me`, `fleet-node` |
| `__AGENT_CONFIG__` | The agent's JSON config (local policy) | `/Users/fleet-node/.config/ai-fleet/agent.json` |

## 2. Before installing: doctor

```sh
FLEET_HUB_HOST=<tailscale-ip> FLEET_DATA_DIR=<data-dir> npm run hub -- doctor   # must exit 0, no [CRIT]
```

The systemd unit runs `doctor` as `ExecStartPre`, so a critical finding (for example a public bind) keeps the Hub from starting.

Before dogfooding on a repo, `npm run dogfood:check -- --agent-config <path>` (Hub variables set, run as the agent's user) checks Hub and node setup offline; it must exit 0.

## 3. Install

**macOS:**
- The Hub runs as the owner: copy `ai.fleet.hub.plist` to `~/Library/LaunchAgents/`, then `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ai.fleet.hub.plist`.
- The agent, when it runs as another user (`fleet-node`): copy `ai.fleet.agent.plist` to `/Library/LaunchDaemons/` (owner `root:wheel`, 0644), then `sudo launchctl bootstrap system /Library/LaunchDaemons/ai.fleet.agent.plist`.

**Linux:** copy the units to `/etc/systemd/system/`, then `sudo systemctl daemon-reload && sudo systemctl enable --now ai-fleet-hub ai-fleet-agent`.

First Hub start only: set `FLEET_BOOTSTRAP_EMAIL` once to create the owner. The owner token is written to `<data-dir>/owner.token` (0600). Remove the variable afterwards (`doctor` warns while it is set).

## 4. Upgrade

1. `git pull` (or check out the release) in `__REPO__`.
2. `npm ci && npm test`.
3. Back up (section 6).
4. Restart: `launchctl kickstart -k gui/$(id -u)/ai.fleet.hub` or `sudo systemctl restart ai-fleet-hub`.

Agents stop gracefully on SIGTERM: running sessions pause and resume after the restart.

## 5. Logs and health

- Logs: `__LOG_DIR__/hub.log` and `agent.log`, or `journalctl -u ai-fleet-hub -f`.
- Health: the PWA at `http://<tailnet-name>:7700/app/` shows nodes online/offline. `npm run hub -- doctor` re-checks the configuration.

## 6. Backups and retention

```sh
npm run hub -- backup ~/Backups/ai-fleet/hub-$(date +%F).db   # online, 0600; keep master.key separately and privately
npm run hub -- restore-check ~/Backups/ai-fleet/hub-2026-12-22.db
npm run hub -- retention --days 30            # dry run: what would be deleted
npm run hub -- retention --days 30 --apply    # deletes old events of ended sessions outside open jobs; audit stays
```

**Restore:** stop the Hub, copy the backup to `<data-dir>/hub.db` (0600) with the matching `master.key`, start the Hub, then run `doctor`.

## 7. Rotate credentials

- **A node token** (lost machine, suspected leak): remove the node in the PWA (its token is revoked), then enroll it again with a new enrollment code.
- **The owner token:** issue a new owner token, update the clients, then revoke the old one.
- **The Git PAT** (D20) and the macOS isolation: see `docs/runbook-macos-isolation.md` §7.
- **The master key:** not rotatable in place yet. Keep it with the backups, never in the repository or a chat.
- **The GitHub App private key:** see section 8.

## 8. GitHub App private key (O8d-2b, DG-KEY = B)

The Hub reads GitHub with a read-only GitHub App. Its private key is a PEM file on the Hub host. It never goes into the database, the PWA, MCP, events, logs or Git. **Creating the App and its key, and connecting to real GitHub, are separate owner approvals (DG-G2RO).** The Hub never creates a key.

**Install** (as the Hub's service user `__HUB_USER__`):

```sh
install -d -m 700 ~/.config/ai-fleet/github                 # the key directory: owned by the Hub user (or root), 0700
install -m 600 ~/Downloads/<app>.private-key.pem ~/.config/ai-fleet/github/app.pem
rm -P ~/Downloads/<app>.private-key.pem                     # no copy left behind (Linux: shred -u)
```

Then add three variables to the Hub service (plist `EnvironmentVariables`, or systemd `Environment=`), all three or none:

| Variable | Value |
|---|---|
| `FLEET_GITHUB_APP_KEY_FILE` | absolute path of the PEM, e.g. `/Users/me/.config/ai-fleet/github/app.pem` |
| `FLEET_GITHUB_APP_ID` | the App id (numeric) |
| `FLEET_GITHUB_INSTALLATION_ID` | the installation id on the owner's account (numeric) |
| `FLEET_GITHUB_TENANT` | optional: only when the Hub has several tenants |

Run `npm run hub -- doctor` first: the `github` line must be `ok … key file ok`.

**Fail closed.** The Hub refuses to start (and `doctor` reports `CRIT`) when:
- only some of the variables are set, or an id is not numeric;
- the key file is missing, a symlink, not owned by the Hub user, readable by group or others (must be 0600 or 0400), empty, over 16 KiB, or not an RSA private key;
- the key directory is a symlink, owned by another user (root is allowed), writable by group or others, or open to others.

The error names the rule that failed, never the content. While the Hub runs, the key is checked and read again each time a token is minted (about hourly). If the file breaks at that point, GitHub reads stop with a generic `auth` error in the task's Git state. Publishing stays gated, and nothing falls back to anything else.

**Rotate** (no restart needed):
1. In the App settings on GitHub, generate a new private key. GitHub keeps the old key valid until you delete it.
2. Swap the file atomically in the same directory: `install -m 600 new.pem ~/.config/ai-fleet/github/app.pem.new && mv ~/.config/ai-fleet/github/app.pem.new ~/.config/ai-fleet/github/app.pem`.
3. Wait for the next token mint, or restart the Hub to use the new key at once. Check that `doctor` is ok and the PWA shows verified Git states.
4. Delete the old key in the App settings. Delete any other copy.

On a suspected leak, delete the key in the App settings first; that revokes it everywhere. Then install a new one as above.

**Backup and recovery.**
- `npm run hub -- backup` does not contain the key, by design.
- A key can always be regenerated in the App settings, so a backup is optional. If you keep one, store it like `master.key`: offline or in a password manager, never next to the DB backup, in the repository or in a chat.
- **Recovery after losing the host:** restore the DB (section 6). Then either install the backed-up PEM, or generate a new key in the App settings (deleting the old one) and install it as above. The installation id and the repo scope stay the same.
- **Recovery after losing the key file only:** generate a new key, install it, and delete the old one in the App settings.
- **Turning the integration off:** remove the three variables and restart. Git tasks then stay on the no-integration path, as before O8d.

## 9. Ruleset attestation: "no bypass actors" (DG-D23B)

The Hub verifies the `main` ruleset itself (D23): it must apply to `main`, be **Active**, and include require a pull request, block force pushes and restrict deletions. GitHub does **not** show a ruleset's bypass list to the read-only App. So for that one condition the Hub relies on **your attestation**. This is your statement, not something the Hub checked through the API.

**Attest** (on the Hub host, with the Hub's environment):
1. On GitHub: repo → Settings → Rules → Rulesets → the `main` ruleset. Check that the **Bypass list is empty**. Note the ruleset id from the URL (`…/rules/<id>`).
2. Preview, which reads GitHub and writes nothing: `npm run hub -- attest-ruleset --repo github.com/<owner>/<name> --ruleset <id>`. It prints the ruleset's name, enforcement, rules and `updated_at`, and refuses if the ruleset does not apply to `main`, is not active, or GitHub does show bypass actors.
3. **After** the preview, check the bypass list on GitHub (step 1). Then attest that exact version: run the same command with `--confirm-no-bypass --updated-at <the value the preview printed>`.
   - If the ruleset changed in between, its `updated_at` no longer matches and the command refuses.
   - The entry goes to `<data dir>/ruleset-attestations.json` (0600). It records the repo, ruleset id, `updated_at`, the time, and the owner email from the Hub's user record.
4. `npm run hub -- doctor` lists the attestation.

**When it stops counting.** The attestation matches only the exact `updated_at` GitHub reports. An edit that moves `updated_at` therefore voids it.

Confirmed on real GitHub (G2-ro T10c, 2026-12-22): adding or removing a bypass actor moves `updated_at`, even though the read-only App cannot see the list itself. Publishing to that repo pauses with `attestation_stale:ruleset_<id>`. Check the bypass list again and re-attest. The same fail-closed pause happens when:
- the ruleset is deleted;
- GitHub cannot be read;
- the attestation file is not 0600, is not owned by the Hub user, or is damaged (`attestation_file_invalid`; `doctor` shows CRIT).

**Revoke:** delete the entry from the file, or the whole file. Publishing stops at once: every publishing decision reads the file again.

**Backup:** the file is not in the DB backup. It is cheap to recreate: attest again.
