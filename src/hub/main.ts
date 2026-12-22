/**
 * Hub entry point.
 *   FLEET_HUB_HOST              bind address (default 127.0.0.1; use the node's Tailscale IP for the tailnet)
 *   FLEET_HUB_PORT              default 7700
 *   FLEET_DATA_DIR              default ./.fleet (hub.db, master.key, owner.token — all 0600)
 *   FLEET_UPSTREAM_ANTHROPIC    hub_api gateway upstream (default https://api.anthropic.com)
 *   FLEET_BOOTSTRAP_EMAIL       first run only: create a tenant + owner, write the owner token to owner.token
 *   FLEET_NODE_TIMEOUT_MS / FLEET_LOST_AFTER_MS / FLEET_TICK_MS   optional timing overrides
 *   FLEET_UI_DIR                PWA directory served at /app/ (empty string disables)
 *   FLEET_EXT_HUB_API=1         enable the dormant mode B extension (Hub-owned API keys + gateway); off by default
 *   FLEET_GITHUB_APP_KEY_FILE / FLEET_GITHUB_APP_ID / FLEET_GITHUB_INSTALLATION_ID
 *                               the read-only GitHub App (all three or none; the key is a 0600 PEM file,
 *                               see docs/runbook-operations.md). Invalid → the Hub refuses to start.
 *   FLEET_GITHUB_API_URL / FLEET_GITHUB_TENANT   optional API origin (tests) and tenant to bind
 * `doctor` (npm run hub -- doctor): check the configuration above without starting (P1).
 * `backup <file>`, `restore-check <file>`, `retention --days N [--apply]`: database maintenance (P3).
 * `attest-ruleset --repo github.com/<o>/<r> --ruleset <id> [--confirm-no-bypass --updated-at <value>]`: the owner
 *   attests that a `main` ruleset has no bypass actors (DG-D23B; GitHub hides them from the read-only App).
 *   Reads GitHub only. Without the confirm flags it shows the ruleset version and changes nothing; the
 *   confirmation must repeat that exact `updated_at`, so a ruleset edited in between is never attested.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { Hub } from './hub.ts';

// P1: `doctor` only reads the configuration (it creates nothing) and exits 1 on a critical finding.
if (process.argv[2] === 'doctor') {
  const { doctor, formatChecks, readTailscale } = await import('./doctor.ts');
  const checks = doctor({ env: process.env, tailscale: await readTailscale() });
  console.log(formatChecks(checks));
  process.exit(checks.some((c) => c.level === 'crit') ? 1 : 0);
}

// P3: maintenance commands on the database (no server started).
if (['backup', 'restore-check', 'retention'].includes(process.argv[2] ?? '')) {
  const m = await import('./maintenance.ts');
  const db = path.join(path.resolve(process.env.FLEET_DATA_DIR ?? '.fleet'), 'hub.db');
  const [cmd, arg] = [process.argv[2], process.argv[3]];
  try {
    if (cmd === 'backup') {
      if (!arg) throw new Error('usage: npm run hub -- backup <file>');
      const r = m.backup(db, arg);
      console.log(`[hub] backup written to ${path.resolve(arg)} (${r.bytes} bytes, 0600). Keep master.key with it, separately.`);
    } else if (cmd === 'restore-check') {
      if (!arg) throw new Error('usage: npm run hub -- restore-check <file>');
      const r = m.restoreCheck(arg);
      console.log(JSON.stringify(r, null, 2));
      process.exit(r.ok ? 0 : 1);
    } else {
      const i = process.argv.indexOf('--days');
      const r = m.retention(db, Number(i > 0 ? process.argv[i + 1] : NaN), process.argv.includes('--apply'));
      console.log(`[hub] retention: ${r.events} event(s) of ${r.sessions} ended session(s)${r.applied ? ' deleted' : ' would be deleted (dry run; add --apply)'}`);
    }
    process.exit(0);
  } catch (err) {
    console.error(`[hub] ${cmd} failed: ${(err as Error).message}`);
    process.exit(1);
  }
}

// O8d-2b/O8d-10b: the GitHub App configuration is checked before anything is created (fail closed).
const { AppKeyError, githubConfigFromEnv, readAppKeyFile, appKeyFileProvider } = await import('./github/keyfile.ts');
const { ATTESTATION_FILE, AttestationError, fileAttestationLookup, previewAttestation, writeAttestation, NO_BYPASS } = await import('./github/attestation.ts');

// DG-D23B: owner attestation of a ruleset with no bypass actors (no server started).
if (process.argv[2] === 'attest-ruleset') {
  const argv = process.argv.slice(3);
  const arg = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  try {
    const cfg = githubConfigFromEnv(process.env);
    if (!cfg) throw new AttestationError('the GitHub App is not configured (FLEET_GITHUB_APP_KEY_FILE, FLEET_GITHUB_APP_ID, FLEET_GITHUB_INSTALLATION_ID)');
    readAppKeyFile(cfg.keyFile);
    const repo = arg('--repo');
    const rulesetId = Number(arg('--ruleset'));
    if (!repo || !arg('--ruleset')) throw new AttestationError('usage: npm run hub -- attest-ruleset --repo github.com/<owner>/<name> --ruleset <id> [--confirm-no-bypass --updated-at <value shown by the preview>]');
    const data = path.resolve(process.env.FLEET_DATA_DIR ?? '.fleet');
    if (!existsSync(path.join(data, 'hub.db'))) throw new AttestationError(`no Hub database in ${data}; start the Hub once first`);
    // The attesting owner is the tenant owner recorded in the Hub (not a free-text argument).
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(data, 'hub.db'), { readOnly: true });
    const owners = (cfg.tenantId
      ? db.prepare("SELECT email FROM users WHERE role = 'owner' AND tenant_id = ?").all(cfg.tenantId)
      : db.prepare("SELECT email FROM users WHERE role = 'owner'").all()) as { email: string }[];
    db.close();
    if (owners.length !== 1) throw new AttestationError(owners.length ? 'several owners: set FLEET_GITHUB_TENANT' : 'no owner in the Hub database');
    const { GitHubClient } = await import('./github/client.ts');
    const client = new GitHubClient({ appId: cfg.appId, installationId: cfg.installationId, key: appKeyFileProvider(cfg.keyFile), baseUrl: cfg.baseUrl });
    const p = await previewAttestation(client, repo, rulesetId);
    console.log(`[hub] ruleset ${p.rulesetId} "${p.name}" on ${p.repo} main: ${p.enforcement}, rules ${p.rules.join(', ')}, updated_at ${p.updatedAt}`);
    if (p.bypassActors === 'none') {
      console.log('[hub] GitHub shows this ruleset has no bypass actors: no attestation needed.');
      process.exit(0);
    }
    console.log('[hub] GitHub does not show bypass actors to the read-only App. An attestation is your statement, checked by you on GitHub, not an API check.');
    console.log('[hub] It stays valid only while the ruleset is unchanged (same updated_at); any change, deletion or failed check blocks publishing.');
    if (!argv.includes('--confirm-no-bypass')) {
      console.log('[hub] nothing written. Now check on GitHub: Settings → Rules → Rulesets → this ruleset → Bypass list is empty.');
      console.log(`[hub] Then confirm this exact version: --confirm-no-bypass --updated-at ${p.updatedAt}`);
      process.exit(2);
    }
    // The confirmation names the version the owner checked; an edit in between moves updated_at.
    if (arg('--updated-at') !== p.updatedAt) {
      throw new AttestationError(`the ruleset is now at updated_at ${p.updatedAt}, not the version given with --updated-at; it changed or the value is wrong. Check the bypass list again and confirm the current version`);
    }
    const file = path.join(data, ATTESTATION_FILE);
    writeAttestation(file, { repo: p.repo, rulesetId: p.rulesetId, updatedAt: p.updatedAt, attestedAt: new Date().toISOString(), owner: owners[0]!.email, statement: NO_BYPASS });
    console.log(`[hub] attested by ${owners[0]!.email}; written to ${file} (0600)`);
    process.exit(0);
  } catch (err) {
    console.error(`[hub] attest-ruleset refused: ${err instanceof AttestationError || err instanceof AppKeyError ? err.message : 'unexpected error'}`);
    process.exit(1);
  }
}
let githubCfg: ReturnType<typeof githubConfigFromEnv> = null;
try {
  githubCfg = githubConfigFromEnv(process.env);
  if (githubCfg) readAppKeyFile(githubCfg.keyFile);
} catch (err) {
  console.error(`[hub] refusing to start: ${err instanceof AppKeyError ? err.message : 'the GitHub App configuration is invalid'}`);
  process.exit(1);
}

const dataDir = path.resolve(process.env.FLEET_DATA_DIR ?? '.fleet');
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const keyFile = path.join(dataDir, 'master.key');
if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32).toString('base64'), { mode: 0o600 });

const hub = new Hub({
  dbPath: path.join(dataDir, 'hub.db'),
  masterKey: Buffer.from(readFileSync(keyFile, 'utf8').trim(), 'base64'),
  host: process.env.FLEET_HUB_HOST ?? '127.0.0.1',
  port: Number(process.env.FLEET_HUB_PORT ?? 7700),
  // Optional timing overrides (the live demo uses a short heartbeat timeout).
  ...(process.env.FLEET_NODE_TIMEOUT_MS ? { nodeTimeoutMs: Number(process.env.FLEET_NODE_TIMEOUT_MS) } : {}),
  ...(process.env.FLEET_LOST_AFTER_MS ? { lostAfterMs: Number(process.env.FLEET_LOST_AFTER_MS) } : {}),
  ...(process.env.FLEET_TICK_MS ? { tickMs: Number(process.env.FLEET_TICK_MS) } : {}),
  extHubApi: process.env.FLEET_EXT_HUB_API === '1',
  upstreams: { anthropic: process.env.FLEET_UPSTREAM_ANTHROPIC ?? 'https://api.anthropic.com' },
  // LIVE PWA at /app/ (set FLEET_UI_DIR= to disable).
  uiDir: process.env.FLEET_UI_DIR === '' ? undefined : path.resolve(process.env.FLEET_UI_DIR ?? path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..', 'ui')),
});

const email = process.env.FLEET_BOOTSTRAP_EMAIL;
if (email && !hub.store.get('SELECT id FROM tenants LIMIT 1')) {
  const { token } = hub.bootstrapTenant('default', email);
  const tokenFile = path.join(dataDir, 'owner.token');
  writeFileSync(tokenFile, token, { mode: 0o600 });
  console.log(`[hub] bootstrapped owner ${email}; token written to ${tokenFile}`);
}

let github: { start(): void; stop(): Promise<void> } | null = null;
if (githubCfg) {
  const { GitHubIntegration, bindInstallation } = await import('./github/integration.ts');
  let tenant: string;
  try {
    tenant = bindInstallation(hub, githubCfg);
  } catch (err) {
    console.error(`[hub] refusing to start: GitHub integration: ${(err as Error).message}`);
    process.exit(1);
  }
  const integration = new GitHubIntegration(hub, {
    key: appKeyFileProvider(githubCfg.keyFile), baseUrl: githubCfg.baseUrl,
    attestations: fileAttestationLookup(path.join(dataDir, ATTESTATION_FILE)),
  });
  github = integration;
  console.log(`[hub] GitHub read integration configured (app ${githubCfg.appId}, installation ${githubCfg.installationId}, tenant ${tenant})`);
} else {
  console.log('[hub] GitHub read integration off (no FLEET_GITHUB_APP_KEY_FILE)');
}

const url = await hub.start();
github?.start();
console.log(`[hub] listening on ${url} (MCP: ${url}/mcp)`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    (github?.stop() ?? Promise.resolve()).catch(() => undefined).then(() => hub.stop()).finally(() => process.exit(0));
  });
}
