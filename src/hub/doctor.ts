import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { ATTESTATION_FILE, readAttestations } from './github/attestation.ts';
import { AppKeyError, githubConfigFromEnv, readAppKeyFile } from './github/keyfile.ts';

/**
 * P1: `npm run hub -- doctor`. Read-only checks of a Hub's configuration before it serves:
 * bind address safety (loopback or tailnet only), file permissions of the data dir, master key,
 * database and owner token, and risky flags. Makes no network call except an optional local
 * `tailscale status --json`, and never creates or changes a file.
 */

export type Level = 'ok' | 'warn' | 'crit';
export interface Check { level: Level; check: string; detail: string }
export type BindClass = 'loopback' | 'tailnet' | 'private' | 'any' | 'public' | 'hostname';

const v4 = (ip: string) => ip.split('.').map(Number);

export function classifyBind(host: string): BindClass {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost') return 'loopback';
  const kind = isIP(h);
  if (kind === 0) return 'hostname';
  if (h === '0.0.0.0' || h === '::') return 'any';
  if (kind === 4) {
    const [a, b] = v4(h) as [number, number];
    if (a === 127) return 'loopback';
    if (a === 100 && b >= 64 && b <= 127) return 'tailnet'; // 100.64.0.0/10 (Tailscale CGNAT range)
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)) return 'private';
    return 'public';
  }
  if (h === '::1') return 'loopback';
  if (h.startsWith('fd7a:115c:a1e0:')) return 'tailnet';
  if (/^f[cd]/.test(h) || h.startsWith('fe80:')) return 'private';
  return 'public';
}

export function bindCheck(host: string): Check {
  const c = classifyBind(host);
  const detail = `FLEET_HUB_HOST=${host} (${c})`;
  if (c === 'loopback' || c === 'tailnet') return { level: 'ok', check: 'bind', detail };
  if (c === 'any') return { level: 'crit', check: 'bind', detail: `${detail}: listens on every interface; bind 127.0.0.1 or the node's Tailscale IP` };
  if (c === 'public') return { level: 'crit', check: 'bind', detail: `${detail}: a public address; the Hub must not be reachable from the internet` };
  return { level: 'warn', check: 'bind', detail: `${detail}: reachable from the local network; prefer the Tailscale IP` };
}

function fileCheck(name: string, file: string, opts: { mode: number; required: boolean }): Check {
  if (!existsSync(file)) return { level: opts.required ? 'crit' : 'ok', check: name, detail: opts.required ? `${file} is missing` : `${file} not present` };
  const st = lstatSync(file);
  if (st.isSymbolicLink()) return { level: 'crit', check: name, detail: `${file} is a symlink` };
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return { level: 'crit', check: name, detail: `${file} is owned by another user` };
  const mode = st.mode & 0o777;
  if (mode & ~opts.mode) return { level: 'crit', check: name, detail: `${file} is ${mode.toString(8)}; it must be ${opts.mode.toString(8)} or stricter` };
  return { level: 'ok', check: name, detail: `${file} (${mode.toString(8)})` };
}

export interface DoctorInput {
  env: Record<string, string | undefined>;
  /** Local `tailscale status --json` output, or null when unavailable. */
  tailscale?: string | null;
}

/** All checks for the given environment (pure apart from reading file metadata). */
export function doctor(input: DoctorInput): Check[] {
  const env = input.env;
  const out: Check[] = [];
  const host = env.FLEET_HUB_HOST ?? '127.0.0.1';
  const port = Number(env.FLEET_HUB_PORT ?? 7700);
  out.push(bindCheck(host));
  if (!Number.isInteger(port) || port < 1 || port > 65535) out.push({ level: 'crit', check: 'port', detail: `FLEET_HUB_PORT=${env.FLEET_HUB_PORT} is not a port` });
  const dataDir = path.resolve(env.FLEET_DATA_DIR ?? '.fleet');
  out.push(existsSync(dataDir) ? fileCheck('data dir', dataDir, { mode: 0o700, required: true }) : { level: 'warn', check: 'data dir', detail: `${dataDir} does not exist yet (created on first start, 0700)` });
  const keyFile = path.join(dataDir, 'master.key');
  const key = existsSync(dataDir) ? fileCheck('master key', keyFile, { mode: 0o600, required: false }) : null;
  if (key) {
    out.push(key);
    if (existsSync(keyFile) && key.level === 'ok' && Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64').length !== 32) {
      out.push({ level: 'crit', check: 'master key', detail: `${keyFile} is not 32 bytes of base64` });
    }
  }
  for (const f of ['hub.db', 'hub.db-wal', 'hub.db-shm', 'owner.token']) {
    if (existsSync(dataDir)) {
      const c = fileCheck(f, path.join(dataDir, f), { mode: 0o600, required: false });
      if (c.level !== 'ok' || existsSync(path.join(dataDir, f))) out.push(c);
    }
  }
  // DG-D23B: owner attestations of rulesets without bypass actors (an owner statement, not API-verified).
  const attest = path.join(dataDir, ATTESTATION_FILE);
  if (existsSync(dataDir) && existsSync(attest)) {
    try {
      const list = readAttestations(attest);
      out.push({ level: 'ok', check: 'ruleset attestations', detail: `${list.length} owner attestation(s) of no bypass actors: ${list.map((a) => `${a.repo}#${a.rulesetId}`).join(', ') || 'none'} (owner statements; any ruleset change voids them)` });
    } catch (err) {
      out.push({ level: 'crit', check: 'ruleset attestations', detail: `${(err as Error).message}; publishing stays blocked` });
    }
  }
  const timeout = env.FLEET_NODE_TIMEOUT_MS ? Number(env.FLEET_NODE_TIMEOUT_MS) : 45_000;
  if (timeout < 10_000) out.push({ level: 'warn', check: 'node timeout', detail: `FLEET_NODE_TIMEOUT_MS=${timeout}: below 10 s, a graceful agent stop can be reported as lost (T-1)` });
  if (env.FLEET_EXT_HUB_API === '1') out.push({ level: 'warn', check: 'mode B', detail: 'FLEET_EXT_HUB_API=1: the dormant Hub-owned API key extension is enabled' });
  if (env.FLEET_BOOTSTRAP_EMAIL) out.push({ level: 'warn', check: 'bootstrap', detail: 'FLEET_BOOTSTRAP_EMAIL is set; remove it after the first start' });
  if (env.FLEET_UI_DIR !== '' && env.FLEET_UI_DIR && !existsSync(env.FLEET_UI_DIR)) out.push({ level: 'warn', check: 'ui', detail: `FLEET_UI_DIR=${env.FLEET_UI_DIR} does not exist` });
  out.push(githubCheck(env));
  if (input.tailscale) {
    try {
      const st = JSON.parse(input.tailscale) as { Self?: { TailscaleIPs?: string[]; DNSName?: string } };
      const ip = st.Self?.TailscaleIPs?.find((x) => isIP(x) === 4);
      const name = st.Self?.DNSName?.replace(/\.$/, '');
      if (ip) out.push({ level: classifyBind(host) === 'tailnet' ? 'ok' : 'warn', check: 'tailnet', detail: `this node's tailnet address: ${ip}${name ? ` (${name})` : ''}; bind it with FLEET_HUB_HOST=${ip}, then open http://${name ?? ip}:${port}/app/` });
    } catch {
      out.push({ level: 'warn', check: 'tailnet', detail: 'tailscale status could not be read' });
    }
  }
  return out;
}

/** O8d-2b: the GitHub App configuration, with the same rules the Hub applies at start (fail closed). */
export function githubCheck(env: Record<string, string | undefined>): Check {
  try {
    const cfg = githubConfigFromEnv(env);
    if (!cfg) return { level: 'ok', check: 'github', detail: 'GitHub read integration: off (FLEET_GITHUB_APP_KEY_FILE not set)' };
    readAppKeyFile(cfg.keyFile);
    return { level: 'ok', check: 'github', detail: `GitHub read integration: on (app ${cfg.appId}, installation ${cfg.installationId}, ${cfg.baseUrl}; key file ok)` };
  } catch (err) {
    return { level: 'crit', check: 'github', detail: `${err instanceof AppKeyError ? err.message : 'invalid configuration'}; the Hub will refuse to start` };
  }
}

/** The local `tailscale status --json`, or null (no binary, not running, or slow). */
export function readTailscale(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('tailscale', ['status', '--json'], { timeout: 3000, encoding: 'utf8' }, (err, out) => resolve(err ? null : out));
  });
}

export function formatChecks(checks: Check[]): string {
  const tag = { ok: ' ok ', warn: 'WARN', crit: 'CRIT' } as const;
  return checks.map((c) => `[${tag[c.level]}] ${c.check}: ${c.detail}`).join('\n');
}
