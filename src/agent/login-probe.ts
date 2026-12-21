import { spawn } from 'node:child_process';
import { scrubbedEnv } from './drivers/claude-code.ts';

/**
 * Subscription login check for mode A (node-owned Claude Max/Pro login), done ON the node.
 * Runs `claude auth status --json` — a local status query: no model call, no quota.
 * Only four non-secret fields are kept; email, organization and anything else are dropped,
 * so the Hub learns "logged in with a subscription" and never who or with what credential.
 */
export interface LoginStatus {
  loggedIn: boolean;
  /** e.g. "claude.ai" (subscription login), "oauth_token", "api_key" — as reported by the CLI. */
  authMethod: string | null;
  /** e.g. "max", "pro", "team" — null when not a subscription. */
  plan: string | null;
  apiProvider: string | null;
  /** Mode A is allowed only with a verified subscription login. */
  eligible: boolean;
  checkedAt: number;
  error?: string;
}

/** Accept only the CLI's own subscription login (observed: authMethod "claude.ai"). */
export const SUBSCRIPTION_AUTH_METHODS = ['claude.ai'];

export function parseAuthStatus(stdout: string, now = Date.now()): LoginStatus {
  let raw: any;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return { loggedIn: false, authMethod: null, plan: null, apiProvider: null, eligible: false, checkedAt: now, error: 'unparseable auth status' };
  }
  const str = (v: unknown) => (typeof v === 'string' && v.length <= 32 && /^[\w.-]+$/.test(v) ? v : null);
  const loggedIn = raw?.loggedIn === true;
  const authMethod = str(raw?.authMethod);
  const plan = str(raw?.subscriptionType);
  return {
    loggedIn, authMethod, plan, apiProvider: str(raw?.apiProvider),
    eligible: loggedIn && authMethod !== null && SUBSCRIPTION_AUTH_METHODS.includes(authMethod),
    checkedAt: now,
  };
}

export interface ProbeOptions {
  bin: string;
  binArgs?: string[];
  /** Profile selector only, e.g. { CLAUDE_CONFIG_DIR: "~/.claude-personal" }. */
  env?: Record<string, string>;
  timeoutMs?: number;
}

export function probeClaudeLogin(o: ProbeOptions): Promise<LoginStatus> {
  return new Promise((resolve) => {
    const fail = (error: string): LoginStatus => ({ loggedIn: false, authMethod: null, plan: null, apiProvider: null, eligible: false, checkedAt: Date.now(), error });
    const child = spawn(o.bin, [...(o.binArgs ?? []), 'auth', 'status', '--json'], { env: scrubbedEnv(o.env ?? {}), stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(fail('timeout')); }, o.timeoutMs ?? 10_000);
    child.stdout.on('data', (d) => { if (out.length < 64_000) out += d; });
    child.on('error', (err) => { clearTimeout(timer); resolve(fail(`cannot run ${o.bin}: ${err.message}`)); });
    child.on('close', () => { clearTimeout(timer); resolve(parseAuthStatus(out.trim())); });
  });
}
