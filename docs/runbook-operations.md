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
