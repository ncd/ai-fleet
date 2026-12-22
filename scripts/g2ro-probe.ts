/**
 * G2-ro read-only probe (plan-g2ro.md R-2; T2, T3, T10, T11, T16). Test tooling, no product change.
 *
 *   FLEET_GITHUB_APP_KEY_FILE=… FLEET_GITHUB_APP_ID=… FLEET_GITHUB_INSTALLATION_ID=… \
 *     node scripts/g2ro-probe.ts --repo github.com/<owner>/<name> [--out <evidence.json>]
 *
 * Uses the Hub's own GitHubClient and key-file provider (same fail-closed rules). Every request goes
 * through a guard: GET only, plus the one installation-token POST; any other method or origin is
 * refused before it leaves the process. Prints only check results, SHAs, ids, permission names and
 * field types: never the key, a JWT or a token. Exit 0 = every check passed, 1 = a check failed,
 * 2 = refused to run (configuration).
 */
import { writeFileSync } from 'node:fs';
import { GitHubClient, READ_PERMISSIONS, repoPath } from '../src/hub/github/client.ts';
import { AppKeyError, appKeyFileProvider, githubConfigFromEnv, readAppKeyFile } from '../src/hub/github/keyfile.ts';
import { checkMainRuleset } from '../src/hub/github/ruleset.ts';
import { isSha, normalizeRepo } from '../src/shared/git.ts';

export interface ProbeCheck { name: string; ok: boolean; detail: string }
export interface ProbeRequest { method: string; path: string; status: number }
export interface ProbeReport { ok: boolean; repo: string; at: string; checks: ProbeCheck[]; requests: ProbeRequest[]; rateLimitRemainingMin: number | null }

const TOKEN_PATH = /^\/app\/installations\/\d+\/access_tokens$/;

/** A fetch that only lets GETs (and the token POST) to one origin through, and records them. */
export function guardedFetch(origin: string, inner: typeof fetch, log: ProbeRequest[], seen: { granted?: unknown; selection?: unknown; rate: number[] }): typeof fetch {
  return async (input, init) => {
    const u = new URL(String(input));
    const method = String(init?.method ?? 'GET').toUpperCase();
    const isToken = method === 'POST' && TOKEN_PATH.test(u.pathname);
    if (u.origin !== origin) throw new Error(`probe guard: refused a request to another origin`);
    if (method !== 'GET' && !isToken) throw new Error(`probe guard: refused ${method}`);
    const res = await inner(input, init);
    log.push({ method, path: u.pathname, status: res.status });
    const rate = Number(res.headers.get('x-ratelimit-remaining'));
    if (Number.isFinite(rate) && res.headers.has('x-ratelimit-remaining')) seen.rate.push(rate);
    if (isToken && res.ok) {
      const body = (await res.clone().json().catch(() => null)) as { permissions?: unknown; repository_selection?: unknown } | null;
      seen.granted = body?.permissions;
      seen.selection = body?.repository_selection;
    }
    return res;
  };
}

const typeOf = (v: unknown) => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);
const at = (o: unknown, path: string): unknown => path.split('.').reduce<unknown>((x, k) => (x && typeof x === 'object' ? (x as Record<string, unknown>)[k] : undefined), o);

/** Field paths and expected types; returns the mismatches (types only, never values). */
function shape(o: unknown, expect: Record<string, string>): string[] {
  return Object.entries(expect).flatMap(([p, t]) => {
    const got = p === '.' ? typeOf(o) : typeOf(at(o, p));
    return got === t ? [] : [`${p}: ${got} (expected ${t})`];
  });
}

export async function runProbe(o: { repo: string; keyFile: string; appId: string; installationId: string; baseUrl: string; fetch?: typeof fetch }): Promise<ProbeReport> {
  const repo = normalizeRepo(o.repo);
  if (!repo) throw new Error('--repo must be github.com/<owner>/<name>');
  const requests: ProbeRequest[] = [];
  const seen: { granted?: unknown; selection?: unknown; rate: number[] } = { rate: [] };
  const client = new GitHubClient({ appId: o.appId, installationId: o.installationId, key: appKeyFileProvider(o.keyFile), baseUrl: o.baseUrl,
    fetch: guardedFetch(new URL(o.baseUrl).origin, o.fetch ?? fetch, requests, seen) });
  const checks: ProbeCheck[] = [];
  const check = async (name: string, fn: () => Promise<string>) => {
    try {
      checks.push({ name, ok: true, detail: await fn() });
    } catch (err) {
      const e = err as Error & { code?: string };
      checks.push({ name, ok: false, detail: `${e.code ? `${e.code}: ` : ''}${e.message}`.slice(0, 300) });
    }
  };
  const fail = (m: string): never => { throw new Error(m); };
  const [, owner, name] = repo.split('/');

  // T2 + T3: the token is minted by the first request; then the installation scope.
  await check('installation_repos (T3)', async () => {
    const r = await client.get<{ repositories?: { full_name?: unknown }[] }>('/installation/repositories?per_page=100');
    const names = (r.data.repositories ?? []).map((x) => `github.com/${String(x.full_name).toLowerCase()}`);
    if (names.length !== 1 || names[0] !== repo) fail(`installation must cover exactly ${repo}; it covers ${names.length} repo(s)${names.includes(repo) ? ' including it' : ''}`);
    return `exactly ${repo}`;
  });
  await check('token_permissions (T2)', async () => {
    const g = seen.granted as Record<string, unknown> | undefined;
    if (!g || typeof g !== 'object') fail('no token permissions observed');
    const wanted = Object.entries(READ_PERMISSIONS).sort().map(([k, v]) => `${k}:${v}`).join(',');
    const got = Object.entries(g!).sort().map(([k, v]) => `${k}:${String(v)}`).join(',');
    if (Object.values(g!).some((v) => v !== 'read')) fail(`ABORT: a non-read permission was granted (${got})`);
    if (got !== wanted) fail(`granted ${got}; expected ${wanted}`);
    if (seen.selection !== 'selected') fail(`repository_selection is ${String(seen.selection)}; expected selected`);
    return `${got}; repository_selection=selected`;
  });

  let main = '';
  await check('main_ref (T5 shape)', async () => {
    const r = (await client.get<unknown>(repoPath(repo, 'git/ref/heads', 'main'))).data;
    const bad = shape(r, { ref: 'string', 'object.sha': 'string', 'object.type': 'string' });
    if (bad.length) fail(bad.join('; '));
    main = String(at(r, 'object.sha'));
    if (at(r, 'ref') !== 'refs/heads/main' || at(r, 'object.type') !== 'commit' || !isSha(main)) fail('unexpected ref values');
    return `main=${main}`;
  });

  // T10: the raw rule and ruleset shapes, then the Hub's own D23 check.
  await check('ruleset_shapes (T10)', async () => {
    const rules = (await client.get<unknown>(repoPath(repo, 'rules/branches', 'main'))).data;
    if (!Array.isArray(rules) || !rules.length) fail(`rules for main: ${typeOf(rules)}${Array.isArray(rules) ? ' (empty)' : ''}`);
    const bad = (rules as unknown[]).flatMap((x, i) => shape(x, { type: 'string', ruleset_id: 'number' }).map((m) => `rules[${i}].${m}`));
    const ids = [...new Set((rules as { ruleset_id: number }[]).map((x) => x.ruleset_id))];
    for (const id of ids) {
      const rs = (await client.get<unknown>(repoPath(repo, 'rulesets', String(id)))).data;
      bad.push(...shape(rs, { id: 'number', enforcement: 'string', bypass_actors: 'array' }).map((m) => `rulesets/${id}.${m}`));
    }
    if (bad.length) fail(bad.join('; '));
    return `rule types ${[...new Set((rules as { type: string }[]).map((x) => x.type))].sort().join(',')}; ruleset ids ${ids.join(',')}`;
  });
  await check('ruleset_d23 (T10)', async () => {
    const r = await checkMainRuleset(client, repo);
    if (!r.verified) return fail(`unverified: ${r.reason}`);
    return `verified; rulesets ${r.rulesetIds.join(',')}`;
  });

  // T11: the shapes the verifier, poller, merge verifier and details reader read.
  await check('compare_shape (T11)', async () => {
    if (!isSha(main)) fail('no main SHA');
    const r = (await client.get<unknown>(repoPath(repo, 'compare', `${main}...${main}`))).data;
    const bad = shape(r, { status: 'string', 'merge_base_commit.sha': 'string', ahead_by: 'number', behind_by: 'number', files: 'array', commits: 'array' });
    if (bad.length) fail(bad.join('; '));
    if (at(r, 'status') !== 'identical' || at(r, 'merge_base_commit.sha') !== main) fail(`compare main...main: status ${String(at(r, 'status'))}`);
    return 'status, merge_base_commit.sha, ahead_by, behind_by, files[], commits[]';
  });
  await check('commit_shape (T11)', async () => {
    const r = (await client.get<unknown>(repoPath(repo, 'commits', main))).data;
    const bad = shape(r, { sha: 'string', 'commit.author.name': 'string', 'commit.author.email': 'string' });
    if (bad.length) fail(bad.join('; '));
    if (at(r, 'sha') !== main) fail('commit sha differs from the request');
    return 'sha, commit.author.{name,email}';
  });
  await check('pulls_shape (T11)', async () => {
    const r = (await client.get<unknown>(`${repoPath(repo, 'pulls')}?head=${encodeURIComponent(`${owner}:main`)}&state=all&per_page=10`)).data;
    if (!Array.isArray(r)) fail(`pulls: ${typeOf(r)} (expected array)`);
    const bad = (r as unknown[]).flatMap((p, i) => shape(p, { number: 'number', state: 'string', 'head.ref': 'string', 'head.sha': 'string' }).map((m) => `[${i}].${m}`));
    if (bad.length) fail(bad.join('; '));
    return `array (${(r as unknown[]).length} for head ${owner}:main)`;
  });
  await check('check_runs_shape (T11)', async () => {
    const r = (await client.get<unknown>(`${repoPath(repo, 'commits', main, 'check-runs')}?per_page=100`)).data;
    const bad = shape(r, { check_runs: 'array' });
    const runs = (at(r, 'check_runs') as unknown[] | undefined) ?? [];
    bad.push(...runs.flatMap((c, i) => shape(c, { name: 'string', status: 'string' }).map((m) => `check_runs[${i}].${m}`)));
    if (bad.length) fail(bad.join('; '));
    return `check_runs[] (${runs.length})`;
  });

  // T16: request discipline.
  await check('request_discipline (T16)', async () => {
    const posts = requests.filter((r) => r.method !== 'GET');
    if (posts.some((r) => r.method !== 'POST' || !TOKEN_PATH.test(r.path)) || posts.length > 2) fail(`unexpected non-GET requests: ${posts.length}`);
    return `${requests.length} request(s): ${requests.length - posts.length} GET, ${posts.length} token POST`;
  });

  const ok = checks.every((c) => c.ok);
  return { ok, repo, at: new Date().toISOString(), checks, requests, rateLimitRemainingMin: seen.rate.length ? Math.min(...seen.rate) : null };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const arg = (k: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
  let cfg;
  try {
    cfg = githubConfigFromEnv(process.env);
    if (!cfg) throw new AppKeyError('set FLEET_GITHUB_APP_KEY_FILE, FLEET_GITHUB_APP_ID and FLEET_GITHUB_INSTALLATION_ID');
    readAppKeyFile(cfg.keyFile);
    if (!arg('--repo')) throw new AppKeyError('usage: --repo github.com/<owner>/<name> [--out <file>]');
  } catch (err) {
    console.error(`[probe] refusing to run: ${err instanceof AppKeyError ? err.message : 'invalid configuration'}`);
    process.exit(2);
  }
  const report = await runProbe({ repo: arg('--repo')!, keyFile: cfg.keyFile, appId: cfg.appId, installationId: cfg.installationId, baseUrl: cfg.baseUrl });
  for (const c of report.checks) console.log(`${c.ok ? '✔' : '✖'} ${c.name}: ${c.detail}`);
  console.log(`${report.ok ? 'PASS' : 'FAIL'} · ${report.requests.length} requests · rate-limit remaining min ${report.rateLimitRemainingMin ?? 'n/a'}`);
  const out = arg('--out');
  if (out) writeFileSync(out, JSON.stringify(report, null, 2), { mode: 0o600 });
  process.exit(report.ok ? 0 : 1);
}
