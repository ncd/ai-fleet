import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dogfoodChecks } from '../src/dogfood-check.ts';
import { formatChecks } from '../src/hub/doctor.ts';
import { ATTESTATION_FILE, NO_BYPASS, writeAttestation } from '../src/hub/github/attestation.ts';
import { testAppKeys } from './support/fake-github.ts';

// DF-2: the offline dogfood preflight. Everything here is a temp file with dummy values.

const REPO = 'github.com/ncd/ai-fleet';
const TOKEN = 'dummy_token_0123456789abcdefghij';

describe('DF-2 dogfood check', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dogfood-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const data = path.join(dir, 'data');
  const keys = path.join(dir, 'keys');
  const root = path.join(dir, 'ws');
  for (const d of [data, keys, root]) mkdirSync(d, { mode: 0o700 });
  const appKey = path.join(keys, 'app.pem');
  writeFileSync(appKey, testAppKeys().privateKeyPem, { mode: 0o600 });
  const credential = path.join(keys, 'git.token');
  writeFileSync(credential, `${TOKEN}\n`, { mode: 0o600 });
  const nodeToken = path.join(keys, 'node.token');
  writeFileSync(nodeToken, TOKEN, { mode: 0o600 });
  writeAttestation(path.join(data, ATTESTATION_FILE), { repo: REPO, rulesetId: 7, updatedAt: '2026-12-22T07:00:00Z', attestedAt: '2026-12-22T08:00:00Z', owner: 'owner@example.invalid', statement: NO_BYPASS });

  const env = { FLEET_DATA_DIR: data, FLEET_GITHUB_APP_KEY_FILE: appKey, FLEET_GITHUB_APP_ID: '1', FLEET_GITHUB_INSTALLATION_ID: '2' };
  const launcher = { command: ['/usr/bin/sudo', '-n', '-u', 'fleet-ai', '/usr/local/libexec/fleet-ai-launch'], uidProbe: ['/usr/bin/id', '-u'] };
  const config = (policy: object = {}, git: object = {}, top: object = {}) => ({
    tokenFile: nodeToken,
    policy: { agents: ['claude-code'], workspaceRoots: [root], aiLauncher: launcher, ...policy, git: { repos: [{ repo: REPO, access: 'push-fleet' }], credentialFile: credential, ...git } },
    ...top,
  });
  const run = (agentConfig: unknown, extra: Record<string, string | undefined> = {}, repo = REPO) => {
    const checks = dogfoodChecks({ env: { ...env, ...extra }, agentConfig, repo });
    assert.ok(!formatChecks(checks).includes(TOKEN), 'a token value reached the output');
    return checks;
  };
  const at = (level: string, checks: ReturnType<typeof run>) => checks.filter((c) => c.level === level).map((c) => c.check);

  it('a complete setup has no crit and no warn; the repo id is case-insensitive', () => {
    const checks = run(config(), {}, 'github.com/NCD/AI-Fleet');
    assert.deepEqual([at('crit', checks), at('warn', checks)], [[], []], formatChecks(checks));
    assert.match(checks.find((c) => c.check === 'repo attestation')!.detail, /ruleset 7 attested at 2026-12-22T08:00:00Z/);
  });

  it('includes the hub doctor findings, and needs the GitHub integration', () => {
    assert.deepEqual(at('crit', run(config(), { FLEET_HUB_HOST: '0.0.0.0' })), ['bind']);
    const off = { FLEET_GITHUB_APP_KEY_FILE: undefined, FLEET_GITHUB_APP_ID: undefined, FLEET_GITHUB_INSTALLATION_ID: undefined };
    assert.deepEqual(at('crit', run(config(), off)), ['github integration']);
    assert.deepEqual(at('crit', run(config(), { FLEET_GITHUB_APP_ID: undefined })), ['github']);
  });

  it('needs an attestation for this repo', () => {
    const checks = run(config({}, { repos: [{ repo: 'github.com/ncd/other', access: 'push-fleet' }] }), {}, 'github.com/ncd/other');
    assert.deepEqual(at('crit', checks), ['repo attestation']);
    assert.match(checks.find((c) => c.level === 'crit')!.detail, /npm run hub -- attest-ruleset --repo github\.com\/ncd\/other/);
    assert.deepEqual(at('crit', run(config(), { FLEET_DATA_DIR: path.join(dir, 'none') })), ['repo attestation']);
  });

  it('needs a readable agent config', () => {
    for (const bad of [undefined, null, 'text', {}]) assert.deepEqual(at('crit', run(bad)), ['agent config']);
  });

  it('needs the repo with push-fleet, claude-code and existing workspace roots', () => {
    assert.deepEqual(at('crit', run(config({}, { repos: [] }))), ['node repo']);
    assert.deepEqual(at('crit', run(config({}, { repos: [{ repo: REPO, access: 'read' }] }))), ['node repo']);
    assert.deepEqual(at('crit', run(config({ agents: ['script-runner'] }))), ['node agents']);
    assert.deepEqual(at('crit', run(config({ workspaceRoots: [root, path.join(dir, 'gone')] }))), ['workspace root']);
  });

  it('needs a valid private credential file and an enrollment', () => {
    const open = path.join(keys, 'open.token');
    writeFileSync(open, TOKEN);
    chmodSync(open, 0o644);
    for (const credentialFile of [undefined, path.join(keys, 'gone'), open, '~/git.token']) {
      assert.deepEqual(at('crit', run(config({}, { credentialFile }))), ['git credential'], String(credentialFile));
    }
    const gone = path.join(keys, 'gone');
    assert.deepEqual(at('crit', run(config({}, {}, { tokenFile: gone }))), ['enrollment']);
    assert.deepEqual(at('crit', run(config({}, {}, { tokenFile: gone, enrollCode: 'dummy-code' }))), []);
  });

  it('warns on a remote override (never echoed); missing isolation is crit (the agent would refuse to start)', () => {
    const remote = run(config({}, { repos: [{ repo: REPO, access: 'push-fleet', remote: 'https://user:hunter2@example.invalid/r.git' }] }));
    assert.deepEqual([at('crit', remote), at('warn', remote)], [[], ['node remote']]);
    assert.ok(!formatChecks(remote).includes('hunter2'));
    for (const aiLauncher of [undefined, { command: launcher.command }]) {
      const checks = run(config({ aiLauncher }));
      assert.deepEqual([at('crit', checks), at('warn', checks)], [['ai isolation'], []]);
    }
    assert.deepEqual(at('crit', run(config({ aiLauncher: { command: ['sudo'] } }))), ['ai isolation']);
  });

  it('DF-8: the owner waiver is a warn (naming it), an invalid value is crit; a launcher still passes', () => {
    const waived = run(config({ aiLauncher: undefined, aiIsolation: 'owner-waived' }));
    assert.deepEqual([at('crit', waived), at('warn', waived)], [[], ['ai isolation']]);
    assert.match(waived.find((c) => c.check === 'ai isolation')!.detail, /aiIsolation: owner-waived \(D19 waiver/);
    assert.deepEqual(at('crit', run(config({ aiLauncher: undefined, aiIsolation: 'yes' }))), ['ai isolation']);
    const both = run(config({ aiIsolation: 'owner-waived' }));
    assert.deepEqual([at('crit', both), at('warn', both)], [[], []]);
  });
});
