import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { GitHubClient } from '../src/hub/github/client.ts';
import { checkMainRuleset, RulesetMonitor } from '../src/hub/github/ruleset.ts';
import { ATTESTATION_FILE, AttestationError, fileAttestationLookup, NO_BYPASS, previewAttestation, readAttestations, writeAttestation, type RulesetAttestation } from '../src/hub/github/attestation.ts';
import { doctor } from '../src/hub/doctor.ts';
import { Hub } from '../src/hub/hub.ts';
import { GitHubIntegration } from '../src/hub/github/integration.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';

// DG-D23B (G2RO-F2): GitHub hides `bypass_actors` from a read-only App (seen on real GitHub in
// G2-ro). An owner attestation bound to the ruleset's `updated_at` stands in for that one field;
// everything else in D23 is still verified on GitHub, and any change or doubt fails closed.
const REPO = 'github.com/acme/app';
const rule = (type: string, ruleset_id: number) => ({ type, ruleset_id, ruleset_source_type: 'Repository', ruleset_source: 'acme/app' });
const T0 = '2026-12-22T07:00:00Z';
const T1 = '2026-12-22T09:30:00Z';
/** A ruleset as a read-only App sees it on real GitHub: no `bypass_actors` field. */
const hidden = (id: number, over: Record<string, unknown> = {}) => ({ id, name: `rs${id}`, target: 'branch', enforcement: 'active', current_user_can_bypass: 'never', updated_at: T0, ...over });
const attestation = (over: Partial<RulesetAttestation> = {}): RulesetAttestation => ({ repo: REPO, rulesetId: 1, updatedAt: T0, attestedAt: '2026-12-22T08:00:00Z', owner: 'owner@example.invalid', statement: NO_BYPASS, ...over });

describe('DG-D23B owner attestation of no bypass actors', () => {
  let gh: FakeGitHub;
  let client: GitHubClient;
  let keys: ReturnType<typeof testAppKeys>;
  let dir: string;
  let file: string;
  const setup = (rules: unknown[], rulesets: Record<string, unknown>[]) => {
    gh.setBranchRules('acme/app', 'main', rules);
    for (const r of rulesets) gh.setRuleset('acme/app', r as any);
  };
  const three = (id = 1) => [rule('pull_request', id), rule('non_fast_forward', id), rule('deletion', id)];
  const check = () => checkMainRuleset(client, REPO, Date.now, fileAttestationLookup(file));
  const reason = async () => ((await check()) as any).reason as string;

  before(async () => {
    keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey });
    gh.addInstallation(77, 'acme', ['acme/app', 'acme/other']);
    client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url, timeoutMs: 5000 });
    dir = mkdtempSync(path.join(tmpdir(), 'fleet-attest-'));
    file = path.join(dir, ATTESTATION_FILE);
  });
  after(async () => {
    await gh.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a hidden bypass list needs an attestation of exactly this ruleset version; the rest is still verified on GitHub', async () => {
    rmSync(file, { force: true });
    setup(three(), [hidden(1)]);
    // Without attestation support (as before DG-D23B) and without an attestation: fail closed.
    assert.equal(((await checkMainRuleset(client, REPO)) as any).reason, 'bypass_actors_not_visible');
    assert.equal(await reason(), 'bypass_unattested:ruleset_1');
    // Attestations of other repos or rulesets do not count.
    writeAttestation(file, attestation({ repo: 'github.com/acme/other' }));
    writeAttestation(file, attestation({ rulesetId: 2 }));
    assert.equal(await reason(), 'bypass_unattested:ruleset_1');
    // The owner attests ruleset 1 at the `updated_at` GitHub reports → verified, and labelled as an attestation.
    writeAttestation(file, attestation());
    const ok = await check();
    assert.equal(ok.verified, true);
    assert.deepEqual((ok as any).bypass, [{ rulesetId: 1, source: 'owner_attestation', updatedAt: T0, attestedAt: '2026-12-22T08:00:00Z', owner: 'owner@example.invalid' }]);
    // The attestation never replaces the other D23 checks.
    setup(three(), [hidden(1, { enforcement: 'evaluate' })]);
    assert.equal(await reason(), 'not_enforced:pull_request');
    setup([rule('pull_request', 1), rule('non_fast_forward', 1)], [hidden(1)]);
    assert.equal(await reason(), 'missing_rule:deletion');
    // Two rulesets apply: each needs its own evidence.
    setup([...three(1), rule('deletion', 3)], [hidden(1), hidden(3)]);
    assert.equal(await reason(), 'bypass_unattested:ruleset_3');
  });

  it('any change to the ruleset voids the attestation until the owner attests again', async () => {
    rmSync(file, { force: true });
    writeAttestation(file, attestation());
    setup(three(), [hidden(1)]);
    assert.equal((await check()).verified, true);
    // An edit on GitHub (e.g. someone added a bypass actor) moves `updated_at`.
    setup(three(), [hidden(1, { updated_at: T1 })]);
    assert.equal(await reason(), 'attestation_stale:ruleset_1');
    // A missing or unparsable `updated_at` is never matched.
    setup(three(), [hidden(1, { updated_at: undefined })]);
    assert.equal(await reason(), 'malformed_ruleset');
    // Re-attesting the new version restores it; the old entry is replaced, not kept.
    setup(three(), [hidden(1, { updated_at: T1 })]);
    writeAttestation(file, attestation({ updatedAt: T1, attestedAt: '2026-12-22T09:31:00Z' }));
    assert.equal((await check()).verified, true);
    assert.deepEqual(readAttestations(file).map((a) => a.updatedAt), [T1]);
  });

  it('a deleted or unreadable ruleset, an API error or a damaged attestation file all fail closed', async () => {
    rmSync(file, { force: true });
    writeAttestation(file, attestation());
    // Ruleset deleted: no rules apply to main any more.
    setup([], []);
    assert.equal(await reason(), 'no_ruleset');
    // Rules still name ruleset 4, which cannot be read.
    gh.setBranchRules('acme/app', 'main', three(4));
    assert.equal(await reason(), 'unverifiable:not_found');
    // GitHub errors.
    setup(three(), [hidden(1)]);
    gh.inject(/rulesets\/1$/, { status: 500 }, { times: 1 });
    assert.equal(await reason(), 'unverifiable:server');
    assert.equal((await check()).verified, true, 'recovers once GitHub answers');
    // The attestation file itself: exposed, malformed, a symlink, a forged entry.
    chmodSync(file, 0o644);
    assert.equal(await reason(), 'attestation_file_invalid:ruleset_1');
    chmodSync(file, 0o600);
    const good = readFileSync(file, 'utf8');
    writeFileSync(file, '{ not json', { mode: 0o600 });
    assert.equal(await reason(), 'attestation_file_invalid:ruleset_1');
    writeFileSync(file, JSON.stringify({ version: 1, attestations: [{ ...attestation(), statement: 'trust me' }] }), { mode: 0o600 });
    assert.equal(await reason(), 'attestation_file_invalid:ruleset_1');
    writeFileSync(file, JSON.stringify({ version: 2, attestations: [attestation()] }), { mode: 0o600 });
    assert.equal(await reason(), 'attestation_file_invalid:ruleset_1');
    rmSync(file);
    const real = path.join(dir, 'elsewhere.json');
    writeFileSync(real, good, { mode: 0o600 });
    symlinkSync(real, file);
    assert.equal(await reason(), 'attestation_file_invalid:ruleset_1');
    rmSync(file);
    assert.equal(await reason(), 'bypass_unattested:ruleset_1');
    assert.throws(() => writeAttestation(file, { ...attestation(), owner: '' }), AttestationError);
  });

  it('when GitHub shows the bypass list, the API answer wins over any attestation', async () => {
    rmSync(file, { force: true });
    writeAttestation(file, attestation());
    setup(three(), [{ ...hidden(1), bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }] }]);
    assert.equal(await reason(), 'bypass_actor:RepositoryRole:ruleset_1');
    setup(three(), [{ ...hidden(1), bypass_actors: [] }]);
    const r = await check();
    assert.deepEqual((r as any).bypass, [{ rulesetId: 1, source: 'api' }]);
  });

  it('the publishing gate opens on an attested ruleset and closes again when the ruleset changes', async () => {
    rmSync(file, { force: true });
    writeAttestation(file, attestation());
    setup(three(), [hidden(1)]);
    const changes: string[] = [];
    const m = new RulesetMonitor({ attestations: fileAttestationLookup(file), onChange: (_repo, r) => changes.push(r.verified ? `verified:${(r as any).bypass[0].source}` : (r as any).reason) });
    await m.refresh(client, REPO);
    assert.equal(m.gate(REPO), null);
    setup(three(), [hidden(1, { updated_at: T1 })]);
    await m.refresh(client, REPO);
    assert.match(m.gate(REPO)!, /publishing paused, main ruleset unverified \(attestation_stale:ruleset_1\)/);
    setup([], []);
    await m.refresh(client, REPO);
    assert.match(m.gate(REPO)!, /\(no_ruleset\)/);
    assert.deepEqual(changes, ['verified:owner_attestation', 'attestation_stale:ruleset_1', 'no_ruleset']);
  });

  it('an attestation revoked or damaged while the gate is open closes it at once, without a new GitHub check', async () => {
    rmSync(file, { force: true });
    writeAttestation(file, attestation());
    setup(three(), [hidden(1)]);
    const m = new RulesetMonitor({ attestations: fileAttestationLookup(file) });
    await m.refresh(client, REPO);
    assert.equal(m.gate(REPO), null);
    const calls = gh.requests.length;
    chmodSync(file, 0o644);
    assert.match(m.gate(REPO)!, /attestation invalid_file:ruleset_1/);
    chmodSync(file, 0o600);
    assert.equal(m.gate(REPO), null);
    const kept = readFileSync(file, 'utf8');
    rmSync(file);
    assert.match(m.gate(REPO)!, /attestation unattested:ruleset_1/);
    writeFileSync(file, kept, { mode: 0o600 });
    writeAttestation(file, attestation({ updatedAt: T1 })); // replaced by an entry for another version
    assert.match(m.gate(REPO)!, /attestation stale:ruleset_1/);
    assert.equal(gh.requests.length, calls, 'the gate reads only the local file');
    // An API-verified result does not depend on the file at all.
    setup(three(), [{ ...hidden(1), bypass_actors: [] }]);
    await m.refresh(client, REPO);
    rmSync(file);
    assert.equal(m.gate(REPO), null);
  });

  it('GitHubIntegration passes the attestations to its ruleset monitor (the hub main wiring)', async () => {
    rmSync(file, { force: true });
    writeAttestation(file, attestation());
    setup(three(), [hidden(1)]);
    const hub = new Hub({ dbPath: path.join(dir, 'wiring.db'), masterKey: randomBytes(32) });
    try {
      const withAttest = new GitHubIntegration(hub, { key: () => keys.privateKeyPem, baseUrl: gh.url, attestations: fileAttestationLookup(file) });
      await withAttest.rulesets.refresh(client, REPO);
      assert.equal(withAttest.rulesets.gate(REPO), null);
      const without = new GitHubIntegration(hub, { key: () => keys.privateKeyPem, baseUrl: gh.url });
      await without.rulesets.refresh(client, REPO);
      assert.match(without.rulesets.gate(REPO)!, /bypass_actors_not_visible/);
      const audit = hub.store.all<{ data: string }>(`SELECT data FROM audit WHERE action = 'github.ruleset_verified'`).map((r) => JSON.parse(r.data));
      assert.deepEqual(audit.at(-1).bypass.map((b: any) => b.source), ['owner_attestation'], 'the audit says the evidence was an owner attestation');
    } finally {
      hub.store.db.close();
    }
  });

  it('the preview reads GitHub and refuses what must not be attested', async () => {
    setup(three(), [hidden(1)]);
    const p = await previewAttestation(client, REPO, 1);
    assert.deepEqual(p, { repo: REPO, rulesetId: 1, name: 'rs1', enforcement: 'active', rules: ['deletion', 'non_fast_forward', 'pull_request'], updatedAt: T0, bypassActors: 'hidden' });
    setup(three(), [{ ...hidden(1), bypass_actors: [] }]);
    assert.equal((await previewAttestation(client, REPO, 1)).bypassActors, 'none');
    const refuse = async (re: RegExp) => assert.rejects(previewAttestation(client, REPO, 1), (e: unknown) => e instanceof AttestationError && re.test(e.message));
    setup(three(), [{ ...hidden(1), bypass_actors: [{ actor_type: 'OrganizationAdmin' }] }]);
    await refuse(/has bypass actors on GitHub/);
    setup(three(), [hidden(1, { enforcement: 'disabled' })]);
    await refuse(/not active/);
    setup(three(2), [hidden(1), hidden(2)]);
    await refuse(/does not apply to main/);
    gh.setBranchRules('acme/app', 'main', three(1));
    gh.inject(/rulesets\/1$/, { status: 404 }, { times: 1 });
    await refuse(/could not be read from GitHub \(not_found\)/);
    await assert.rejects(previewAttestation(client, REPO, 0), AttestationError);
    await assert.rejects(previewAttestation(client, 'not a repo', 1), AttestationError);
  });

  it('hub attest-ruleset: shows first, writes 0600 only with --confirm-no-bypass, the owner comes from the Hub', async () => {
    setup(three(), [hidden(1)]);
    const root = mkdtempSync(path.join(tmpdir(), 'fleet-attest-cli-'));
    try {
      const data = path.join(root, 'hub');
      mkdirSync(data, { mode: 0o700 });
      const hub = new Hub({ dbPath: path.join(data, 'hub.db'), masterKey: randomBytes(32) });
      hub.bootstrapTenant('default', 'owner@example.invalid');
      hub.store.db.close();
      const keyDir = path.join(root, 'keys');
      mkdirSync(keyDir, { mode: 0o700 });
      chmodSync(keyDir, 0o700);
      writeFileSync(path.join(keyDir, 'app.pem'), keys.privateKeyPem, { mode: 0o600 });
      const env = { PATH: process.env.PATH!, FLEET_DATA_DIR: data, FLEET_GITHUB_APP_KEY_FILE: path.join(keyDir, 'app.pem'), FLEET_GITHUB_APP_ID: '5', FLEET_GITHUB_INSTALLATION_ID: '77', FLEET_GITHUB_API_URL: gh.url };
      // Async: the fake GitHub runs in this process.
      const run = (args: string[], extra: Record<string, string> = {}) => new Promise<{ status: number | null; out: string }>((resolve) => {
        const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/hub/main.ts', 'attest-ruleset', ...args], { env: { ...env, ...extra } });
        let out = '';
        p.stdout.on('data', (b) => { out += b; });
        p.stderr.on('data', (b) => { out += b; });
        p.on('close', (status) => resolve({ status, out }));
      });
      const target = path.join(data, ATTESTATION_FILE);
      const dry = await run(['--repo', REPO, '--ruleset', '1']);
      assert.equal(dry.status, 2, dry.out);
      assert.match(dry.out, /ruleset 1 "rs1" on github\.com\/acme\/app main: active, rules deletion, non_fast_forward, pull_request, updated_at 2026-12-22T07:00:00Z/);
      assert.match(dry.out, /your statement, checked by you on GitHub, not an API check/);
      assert.match(dry.out, /confirm this exact version: --confirm-no-bypass --updated-at 2026-12-22T07:00:00Z/);
      assert.equal(existsSync(target), false, 'nothing written without --confirm-no-bypass');
      // Confirming without naming the version, or after the ruleset changed, writes nothing.
      const noVersion = await run(['--repo', REPO, '--ruleset', '1', '--confirm-no-bypass']);
      assert.equal(noVersion.status, 1, noVersion.out);
      setup(three(), [hidden(1, { updated_at: T1 })]); // edited on GitHub between preview and confirm
      const moved = await run(['--repo', REPO, '--ruleset', '1', '--confirm-no-bypass', '--updated-at', T0]);
      assert.equal(moved.status, 1, moved.out);
      assert.match(moved.out, /now at updated_at 2026-12-22T09:30:00Z, not the version given/);
      assert.equal(existsSync(target), false, 'a version the owner did not check is never attested');
      setup(three(), [hidden(1)]);
      const ok = await run(['--repo', REPO, '--ruleset', '1', '--confirm-no-bypass', '--updated-at', T0]);
      assert.equal(ok.status, 0, ok.out);
      assert.equal(statSync(target).mode & 0o777, 0o600);
      const [a] = readAttestations(target);
      assert.deepEqual({ ...a, attestedAt: 'x' }, { repo: REPO, rulesetId: 1, updatedAt: T0, attestedAt: 'x', owner: 'owner@example.invalid', statement: NO_BYPASS });
      assert.ok(Date.parse(a!.attestedAt) > Date.now() - 60_000);
      // Refusals: no App config, a ruleset with visible bypass actors.
      const none = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/hub/main.ts', 'attest-ruleset', '--repo', REPO, '--ruleset', '1'], { encoding: 'utf8', env: { PATH: process.env.PATH!, FLEET_DATA_DIR: data } });
      assert.equal(none.status, 1);
      assert.match(none.stderr, /attest-ruleset refused: the GitHub App is not configured/);
      setup(three(), [{ ...hidden(1), bypass_actors: [{ actor_type: 'RepositoryRole' }] }]);
      const present = await run(['--repo', REPO, '--ruleset', '1', '--confirm-no-bypass', '--updated-at', T0]);
      assert.equal(present.status, 1);
      assert.match(present.out, /has bypass actors on GitHub/);
      assert.ok(!present.out.includes('PRIVATE KEY'));
      // doctor lists the attestation and says what it is.
      const d = doctor({ env: { FLEET_DATA_DIR: data } }).find((c) => c.check === 'ruleset attestations')!;
      assert.equal(d.level, 'ok');
      assert.match(d.detail, /1 owner attestation\(s\) of no bypass actors: github\.com\/acme\/app#1 \(owner statements; any ruleset change voids them\)/);
      chmodSync(target, 0o644);
      assert.equal(doctor({ env: { FLEET_DATA_DIR: data } }).find((c) => c.check === 'ruleset attestations')!.level, 'crit');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
