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
 *   "localAccounts": { "claude-main": { "provider": "anthropic" } },
 *   "labels": { "docker": "true" }, "network": "unknown"
 * }
 * O8a: `policy.git.repos` = [{ "repo": "github.com/<owner>/<name>", "access": "read" | "push-fleet" }] — the
 * node's own repo allowlist. It names repos only: no URL, path, key or token is accepted anywhere.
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
import { probeClaudeLogin } from './login-probe.ts';
import { spawn } from 'node:child_process';
import { applyLauncher, checkAiLauncher, type LocalPolicy } from './policy.ts';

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
  /** Advertised to the Hub for capability-based placement (O1). */
  labels?: Record<string, string>;
  network?: 'unrestricted' | 'none' | 'unknown';
}

const expand = (p: string) => (p.startsWith('~/') ? path.join(homedir(), p.slice(2)) : p);
// Subcommands: `auth-status <config>` (check CLI logins, no quota) · `login <config> --ref <localRef>`.
const sub = ['auth-status', 'login'].includes(process.argv[2] ?? '') ? process.argv[2] : null;
const configPath = sub ? process.argv[3] : process.argv[2];
if (!configPath) {
  console.error('usage: npm run agent -- [auth-status|login] <config.json> [--ref <localRef>]');
  process.exit(2);
}
const cfg = JSON.parse(readFileSync(configPath, 'utf8')) as AgentConfig;
// O8b2-1: AI CLIs (sessions and login probes) run through the policy's launcher, if any.
const claudeCli = (() => {
  const raw = cfg.drivers?.['claude-code'] ?? {};
  const launcher = checkAiLauncher(cfg.policy.aiLauncher);
  const gid = cfg.policy.aiLauncher?.gid;
  return { ...raw, ...applyLauncher({ bin: raw.bin ?? 'claude', binArgs: raw.binArgs }, launcher),
    ...(launcher && gid !== undefined ? { isolation: { root: expand(cfg.policy.workspaceRoots[0]!), gid, launcherArgc: launcher.length - 1 } } : {}) };
})();
const profileEnv = (a: LocalAccount) => Object.fromEntries(Object.entries(a.env ?? {}).map(([k, v]) => [k, expandPath(v)]));
function expandPath(p: string): string { return p.startsWith('~/') ? path.join(homedir(), p.slice(2)) : p; }

if (sub === 'auth-status') {
  // Local status query only (no model call, no quota). Prints non-secret fields; never email or tokens.
  for (const [ref, acc] of Object.entries(cfg.localAccounts ?? {})) {
    if (acc.provider !== 'anthropic') continue;
    const st = await probeClaudeLogin({ bin: claudeCli.bin, binArgs: claudeCli.binArgs, env: profileEnv(acc) });
    console.log(`${ref}: ${JSON.stringify(st)}`);
  }
  process.exit(0);
}
if (sub === 'login') {
  // Interactive: the owner signs in on THIS machine; the credential stays in the CLI's own store.
  const i = process.argv.indexOf('--ref');
  const ref = i >= 0 ? process.argv[i + 1]! : Object.keys(cfg.localAccounts ?? {})[0]!;
  const acc = cfg.localAccounts?.[ref];
  if (!acc) { console.error(`unknown local account ${ref}`); process.exit(2); }
  const child = spawn(claudeCli.bin ?? 'claude', [...(claudeCli.binArgs ?? []), 'auth', 'login'], { stdio: 'inherit', env: { ...process.env, ...profileEnv(acc) } });
  child.on('close', (code) => process.exit(code ?? 1));
  await new Promise(() => {});
}
// Environment overrides (used by the Docker image; one image, many nodes). Never credentials.
if (process.env.FLEET_HUB_URL) cfg.hubUrl = process.env.FLEET_HUB_URL;
if (process.env.FLEET_NODE_NAME) cfg.name = process.env.FLEET_NODE_NAME;
if (process.env.FLEET_ENROLL_CODE) cfg.enrollCode = process.env.FLEET_ENROLL_CODE;
const tokenFile = expand(cfg.tokenFile);
cfg.policy.workspaceRoots = cfg.policy.workspaceRoots.map(expand);
// Profile selectors like CLAUDE_CONFIG_DIR="~/.claude-personal" must reach the CLI expanded, or it
// would silently run with a different (default) login.
for (const acc of Object.values(cfg.localAccounts ?? {})) {
  if (acc.env) acc.env = Object.fromEntries(Object.entries(acc.env).map(([k, v]) => [k, expand(v)]));
}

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
  labels: cfg.labels,
  network: cfg.network,
  stateDir: expand(cfg.stateDir ?? `~/.local/state/ai-fleet/${cfg.name}`),
  // Mode A: verify each CLI subscription login on this node (no quota) and report it in hello.
  loginProbe: (_ref, acc) => acc.provider === 'anthropic'
    ? probeClaudeLogin({ bin: claudeCli.bin, binArgs: claudeCli.binArgs, env: profileEnv(acc) })
    : Promise.resolve({ loggedIn: true, authMethod: 'none', plan: null, eligible: true, checkedAt: Date.now() }),
  drivers: {
    'claude-code': new ClaudeCodeDriver(claudeCli),
    scripted: new ScriptedDriver(),
    'script-runner': new ScriptRunnerDriver({ allowedCommands: cfg.policy.commands ?? [] }),
  },
});
// Handlers go in before start(): a signal's default action ends Node without the `exit` event, and the
// `exit` hook of git/run.ts must run to kill detached Git process groups (O8C-4 R1). Before start() has
// returned, exit at once (the hook still runs); otherwise stop gracefully first. A repeat within 1 s is the
// same request (one Ctrl-C under `npm run` arrives twice: terminal group + npm forwarding); a later one
// forces the exit.
let started = false;
let stopAt = 0;
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) {
  process.on(sig, () => {
    if (!started) process.exit(0);
    if (stopAt) {
      if (Date.now() - stopAt > 1000) process.exit(0);
      return;
    }
    stopAt = Date.now();
    agent.stop().finally(() => process.exit(0));
  });
}
await agent.start();
started = true;
console.log(`[agent] ${cfg.name} connected to ${cfg.hubUrl}; node MCP at ${agent.mcpUrl}`);
