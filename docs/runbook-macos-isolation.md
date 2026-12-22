# Runbook — OS-user isolation of AI processes on a Mac node (D19, O8b2)

Status: ready for review (O8B2-4). **Doing these steps is the owner's action (decision gate DG-B2).** AI Fleet never creates users, groups, sudo rules or credentials by itself.

Why: a node that publishes to GitHub holds a write credential, a fine-grained PAT (D20). If an AI CLI ran as the same macOS user, it could read that PAT (TG17), so the AI must run as another user. The Keychain does not count as isolation.

## 1. Users and group

| Name | Kind | Purpose |
|---|---|---|
| `fleet-node` | user (standard, no admin) | Runs the Native Agent. Owns its state dir, Git caches and the PAT file. |
| `fleet-ai` | user (standard, no admin) | Runs AI CLI processes only, through the launcher. Has its own Claude Code login. |
| `fleet-work` | group | Shared by `fleet-node` and `fleet-ai` for task worktrees only. |

Create them in **System Settings → Users & Groups** (two standard users) or with `sysadminctl`. Then create the group and add both users:

```sh
sudo dseditgroup -o create fleet-work
sudo dseditgroup -o edit -a fleet-node -t user fleet-work
sudo dseditgroup -o edit -a fleet-ai   -t user fleet-work
dscl . -read /Groups/fleet-work PrimaryGroupID   # → the numeric gid for git.worktreeGid
```

## 2. The launcher and the sudo rule

The agent (as `fleet-node`) starts AI CLIs only through one fixed command. There is no shell and no free choice of program.

`/usr/local/libexec/fleet-ai-launch` must be owned by `root:wheel`, mode `0755`, and not writable by either fleet user:

```sh
#!/bin/sh
# AI Fleet launcher: runs the Claude CLI as fleet-ai. The launcher IS the CLI (A-17): the agent
# passes only the CLI's arguments, preceded by --fleet-env=<file> for sessions.
umask 002                      # files the AI creates stay group-writable in fleet-work worktrees
case "$1" in
  --fleet-env=*)
    f="${1#--fleet-env=}"; shift
    # Export only allowlisted names; the file is written by the agent for this turn (0640, fleet-work).
    while IFS='=' read -r k v; do
      case "$k" in CLAUDE_CONFIG_DIR|CLAUDE_CODE_*|ANTHROPIC_BASE_URL|ANTHROPIC_AUTH_TOKEN|NO_COLOR|LANG) export "$k=$v" ;; esac
    done < "$f" ;;
esac
exec /opt/homebrew/bin/claude "$@"
```

`/etc/sudoers.d/ai-fleet` (edit with `sudo visudo -f /etc/sudoers.d/ai-fleet`):

```
fleet-node ALL=(fleet-ai) NOPASSWD: /usr/local/libexec/fleet-ai-launch, /usr/bin/id -u
Defaults:fleet-node !requiretty
```

The second program, `/usr/bin/id -u`, is the UID probe (O8B2-2). Nothing else is allowed, and in particular `git` is not.

## 3. Node policy (`fleet-node`'s agent config)

```json
"policy": {
  "agents": ["claude-code", "script-runner"],
  "workspaceRoots": ["/Users/Shared/ai-fleet/work"],
  "aiLauncher": {
    "command": ["/usr/bin/sudo", "-n", "-u", "fleet-ai", "/usr/local/libexec/fleet-ai-launch"],
    "uidProbe": ["/usr/bin/sudo", "-n", "-u", "fleet-ai", "/usr/bin/id", "-u"],
    "gid": 501
  },
  "git": {
    "credentialFile": "/Users/fleet-node/.config/ai-fleet/github-token",
    "worktreeGid": 501,
    "repos": [{ "repo": "github.com/<owner>/<test-repo>", "access": "push-fleet" }]
  }
}
```

- `/Users/Shared/ai-fleet/work`: owner `fleet-node`, group `fleet-work`, mode `2770`.
- `aiLauncher.gid` is the `fleet-work` gid. With it, the per-turn files the CLI reads (`--mcp-config`, `settings.json` and the env file) go into a `.fleet-turn-*` dir under the first workspace root (2750, 0640 files, removed after the turn), and new non-Git workspaces are 2770 (O8B2-5).
- The agent refuses to start if the probe prints its own UID, fails, or is missing while a credential is configured (O8B2-2).
- New worktrees get group `fleet-work` with 2770 directories. Caches stay `0700` under `fleet-node`'s state dir (O8B2-3).

## 4. Claude login for `fleet-ai`

`fleet-ai` needs its own Claude Code login to the same Claude Max account (one person, one subscription):

```sh
sudo -u fleet-ai -i                    # an interactive shell as fleet-ai, once
claude                                 # complete the subscription login in the browser
claude auth status                     # → loggedIn: true, subscription (no API key)
exit
```

The node's login probe then runs as `fleet-ai` through the launcher.

## 5. The PAT (D20) — created by the owner only at DG-G2

- A fine-grained PAT with **one repository**, Contents: read/write (Metadata: read is mandatory), and an expiry date. No Administration, Workflows or other permissions.
- Store it as `fleet-node`, then check that `fleet-ai` cannot read it:

  ```sh
  sudo -u fleet-node sh -c 'umask 077; mkdir -p ~/.config/ai-fleet; cat > ~/.config/ai-fleet/github-token'   # paste, Ctrl-D
  sudo -u fleet-node chmod 600 /Users/fleet-node/.config/ai-fleet/github-token
  ```

## 6. Verification (all must hold before any write-enabled run)

Run as the owner. Each command must **fail** or return nothing, except the last group.

```sh
# As fleet-ai: no access to the PAT, the agent's state, caches or Keychain items.
sudo -u fleet-ai cat /Users/fleet-node/.config/ai-fleet/github-token            # Permission denied
sudo -u fleet-ai ls /Users/fleet-node/.local/state/ai-fleet                      # Permission denied
sudo -u fleet-ai sh -c 'printf "protocol=https\nhost=github.com\n\n" | git credential fill'   # no password returned
sudo -u fleet-ai security find-internet-password -s github.com                  # not found
# As fleet-node: the sudo rule allows nothing but the launcher and the probe.
sudo -u fleet-node sudo -n -u fleet-ai /bin/sh -c id                             # not allowed
sudo -u fleet-node sudo -n -u fleet-ai /usr/bin/git --version                    # not allowed
# Must succeed:
sudo -u fleet-node sudo -n -u fleet-ai /usr/bin/id -u                            # prints fleet-ai's uid ≠ fleet-node's
```

Then start the agent as `fleet-node`: it must start (the probe passes). Temporarily point `uidProbe` at `["/usr/bin/id", "-u"]`: it must refuse to start with "AI CLIs would run as the agent's own OS user".

## 7. Rotation and revocation

- **Rotate the PAT** before it expires:
  1. create the new PAT;
  2. replace the file content as `fleet-node` (same path, 0600);
  3. revoke the old PAT in GitHub.

  No restart is needed; the agent reads the file at each push.
- **Suspected exposure:** revoke the PAT in GitHub first, then stop the agent and rotate. Check the repo's ruleset and recent pushes.
- **Remove isolation** (only together with removing the PAT): delete `/etc/sudoers.d/ai-fleet` and the launcher, then remove `aiLauncher` and `credentialFile` from the policy.

## 8. Notes

- The login probe runs `claude auth status` through the launcher without an env file, so `fleet-ai` uses its own default Claude config. A node account's `env` (e.g. `CLAUDE_CONFIG_DIR`) applies to sessions only.
