# AI Fleet

Personal AI infrastructure: a lightweight **Hub** (no AI reasoning) plus a **Native Node Agent** on
every machine that runs Claude Code / Codex / other AI sessions, exposed over **MCP**.
Two interchangeable execution modes share one agent, protocol and session lifecycle:

- **A `node_subscription`** (default): each node uses its owner's own provider login; the Hub never sees it.
- **B `hub_api`**: the Hub holds an API key and proxies model calls with session-scoped tokens.

Design and results: [docs/README.md](docs/README.md) · recommendation: [docs/ab-evaluation.md](docs/ab-evaluation.md).

## Run (Node ≥ 24, no runtime dependencies)

```sh
npm ci                      # dev tooling only: typescript, @types/node (pinned)
npm run check               # typecheck + tests (what CI runs)
npm test                    # unit, security and A/B scenario tests
npm run ab-eval -- 3        # A/B comparison table (3 runs per scenario/mode)
npm run ui                  # clickable UI prototype (mock data) on http://127.0.0.1:5173

FLEET_BOOTSTRAP_EMAIL=me@example.com npm run hub      # writes .fleet/owner.token (0600)
npm run agent -- path/to/agent.json                   # see src/agent/main.ts for the config
```

The Hub MCP endpoint is `http://<hub>/mcp` (Bearer: owner token). Bind the Hub to your Tailscale
IP with `FLEET_HUB_HOST` to reach it from other machines.
