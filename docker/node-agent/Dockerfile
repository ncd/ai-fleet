# AI Fleet Native Agent for a Docker node (headless). No AI CLI, no credentials, non-root.
# Git (O8b, A-8) is installed for read-only Git workspaces: Docker nodes never get push access (D21).
# Build from the repo root:  docker build -f docker/node-agent/Dockerfile -t ai-fleet/node-agent:dev .
FROM node:26-slim AS node

FROM python:3.12-slim AS agent
# Node runtime only (the agent needs no npm packages at runtime) + its one missing shared library.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
RUN apt-get update \
 && apt-get install -y --no-install-recommends libatomic1 git \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10001 fleet \
 && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin fleet \
 && mkdir -p /app /work /state /identity /etc/fleet \
 && chown 10001:10001 /work /state /identity \
 && chmod 0700 /work /state /identity
WORKDIR /app
# Agent code only: no hub, no tests, no docs, no UI.
COPY package.json /app/package.json
COPY src/shared /app/src/shared
COPY src/agent /app/src/agent
COPY docker/node-agent/agent.json /etc/fleet/agent.json
USER 10001:10001
ENV NODE_ENV=production
ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "/app/src/agent/main.ts", "/etc/fleet/agent.json"]

# ── Test-only variant (never used for real nodes): mode B with a FAKE Claude CLI that makes one real
# HTTP call through the Hub gateway. Proves token/gateway/isolation inside Docker without any AI.
#   docker build -f docker/node-agent/Dockerfile --target fake-claude -t ai-fleet/node-agent:fake-claude .
FROM agent AS fake-claude
COPY test/fixtures/fake-claude.mjs /app/test/fake-claude.mjs
COPY test/fixtures/claude-stream/complete.jsonl /app/test/complete.jsonl
COPY docker/node-agent/agent-fake-claude.json /etc/fleet/agent.json

# ── Test-only variant (never used for real nodes): O8b-8, a read-only Git node whose one repo is
# served by the test's git daemon on the host (fixed port 19418). No credential of any kind.
#   docker build -f docker/node-agent/Dockerfile --target git-read -t ai-fleet/node-agent:git-read .
FROM agent AS git-read
COPY docker/node-agent/agent-git-read.json /etc/fleet/agent.json

# Default build target: the real agent image (last stage).
FROM agent
