/**
 * Native Node Agent entry point: `npm run agent -- <config.json>`
 *
 * {
 *   "hubUrl": "http://100.x.y.z:7700",
 *   "name": "desktop",
 *   "tokenFile": "~/.config/ai-fleet/node.token",
 *   "enrollCode": "<one-time code, first run only>",
 *   "policy": { "allowedModes": ["node_subscription"], "agents": ["claude-code"],
 *               "workspaceRoots": ["/Users/me/Workspace"], "maxConcurrency": 2 },
 *   "localAccounts": { "claude-main": { "provider": "anthropic" } }
 * }
 * `stateDir` (optional) holds durable agent state; it never contains tokens or credentials.
 * `localAccounts` only names logins that already exist on this machine (e.g. `claude login`);
 * it never contains their credentials. The policy file is local and cannot be changed by the Hub.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { NodeAgent, type LocalAccount } from './agent.ts';
import { ClaudeCodeDriver } from './drivers/claude-code.ts';
import { ScriptedDriver } from './drivers/scripted.ts';
import { ScriptRunnerDriver } from './drivers/script-runner.ts';
import type { LocalPolicy } from './policy.ts';

interface AgentConfig {
  hubUrl: string;
  name: string;
  tokenFile: string;
  enrollCode?: string;
  policy: LocalPolicy;
  localAccounts?: Record<string, LocalAccount>;
  /** Durable state (outbox, sessions, checkpoints). Default: ~/.local/state/ai-fleet/<name>. */
  stateDir?: string;
  /** Optional driver settings, e.g. { "claude-code": { "bin": "...", "binArgs": [...] } }. */
  drivers?: { 'claude-code'?: { bin?: string; binArgs?: string[] } };
}

const expand = (p: string) => (p.startsWith('~/') ? path.join(homedir(), p.slice(2)) : p);
const configPath = process.argv[2];
if (!configPath) {
  console.error('usage: npm run agent -- <config.json>');
  process.exit(2);
}
const cfg = JSON.parse(readFileSync(configPath, 'utf8')) as AgentConfig;
// Environment overrides (used by the Docker image; one image, many nodes). Never credentials.
if (process.env.FLEET_HUB_URL) cfg.hubUrl = process.env.FLEET_HUB_URL;
if (process.env.FLEET_NODE_NAME) cfg.name = process.env.FLEET_NODE_NAME;
if (process.env.FLEET_ENROLL_CODE) cfg.enrollCode = process.env.FLEET_ENROLL_CODE;
const tokenFile = expand(cfg.tokenFile);
cfg.policy.workspaceRoots = cfg.policy.workspaceRoots.map(expand);

if (!existsSync(tokenFile)) {
  if (!cfg.enrollCode) throw new Error(`no token at ${tokenFile} and no enrollCode in config`);
  const { nodeId, token } = await NodeAgent.enroll(cfg.hubUrl, cfg.enrollCode, cfg.name);
  mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, token, { mode: 0o600 });
  console.log(`[agent] enrolled as ${nodeId}; token stored at ${tokenFile}`);
}

const agent = new NodeAgent({
  hubUrl: cfg.hubUrl,
  token: readFileSync(tokenFile, 'utf8').trim(),
  name: cfg.name,
  policy: cfg.policy,
  localAccounts: cfg.localAccounts,
  stateDir: expand(cfg.stateDir ?? `~/.local/state/ai-fleet/${cfg.name}`),
  drivers: {
    'claude-code': new ClaudeCodeDriver(cfg.drivers?.['claude-code'] ?? {}),
    scripted: new ScriptedDriver(),
    'script-runner': new ScriptRunnerDriver({ allowedCommands: cfg.policy.commands ?? [] }),
  },
});
await agent.start();
console.log(`[agent] ${cfg.name} connected to ${cfg.hubUrl}; node MCP at ${agent.mcpUrl}`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    agent.stop().finally(() => process.exit(0));
  });
}
