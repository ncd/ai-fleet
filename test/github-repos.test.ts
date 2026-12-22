import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../src/sim/fleet.ts';
import { GitHubClient } from '../src/hub/github/client.ts';
import { refreshInstallationRepos } from '../src/hub/github/repos.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';

// O8d-3: the installation scope is refreshed from (fake) GitHub; the O8a scope checks follow it.
const APP = 'github.com/acme/app';
const NOWHERE = 'git://127.0.0.1:9/nowhere.git';

describe('O8D-3 installation repo refresh', () => {
  let f: Fleet;
  let gh: FakeGitHub;
  let client: GitHubClient;
  let job: string;
  const scope = () => JSON.parse(f.hub.store.get<{ repos: string }>('SELECT repos FROM github_integration WHERE tenant_id = ?', f.tenantId)!.repos);
  const create = () => f.owner.call<any>('task_create', { jobId: job, title: 'g', kind: 'execution', spec: { prompt: 'run python3 -c "print(1)"\n' }, git: { repo: APP, baseRef: 'main' } });

  before(async () => {
    const keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey });
    gh.addInstallation(77, 'acme', []);
    client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url });
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'g', policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: NOWHERE }] } } }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', '[]', Date.now(), Date.now());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
    job = (await f.owner.call('job_create', { title: 'scope', allowedRepos: [APP] })).id;
  });
  after(async () => {
    await f.teardown();
    await gh.stop();
  });

  it('adds and removes repos from GitHub; the O8a scope checks follow at once', async () => {
    await assert.rejects(create(), /GitHub installation/);
    gh.setRepos(77, ['Acme/App', 'acme/lib']);
    const r = await refreshInstallationRepos(f.hub.store, f.tenantId, client);
    assert.deepEqual(r, { ok: true, repos: ['github.com/acme/app', 'github.com/acme/lib'], added: ['github.com/acme/app', 'github.com/acme/lib'], removed: [] });
    assert.deepEqual(scope(), ['github.com/acme/app', 'github.com/acme/lib']);
    assert.equal((await create()).git.state, 'pending');
    gh.setRepos(77, ['acme/lib']);
    assert.deepEqual((await refreshInstallationRepos(f.hub.store, f.tenantId, client) as any).removed, [APP]);
    await assert.rejects(create(), /GitHub installation/);
    const audits = f.hub.store.all<{ data: string }>(`SELECT data FROM audit WHERE action = 'github.repos_refreshed' ORDER BY id`).map((a) => JSON.parse(a.data));
    assert.equal(audits.length, 2);
    // No change → no audit row.
    await refreshInstallationRepos(f.hub.store, f.tenantId, client);
    assert.equal(f.hub.store.all(`SELECT id FROM audit WHERE action = 'github.repos_refreshed'`).length, 2);
  });

  it('pages through large installations', async () => {
    const many = Array.from({ length: 230 }, (_, i) => `acme/r${String(i).padStart(3, '0')}`);
    gh.setRepos(77, many);
    const r = await refreshInstallationRepos(f.hub.store, f.tenantId, client);
    assert.equal(r.ok && r.repos.length, 230);
    assert.equal(gh.requests.filter((q) => q.path === '/installation/repositories').slice(-3).map((q) => q.query).join(' '), '?per_page=100&page=1 ?per_page=100&page=2 ?per_page=100&page=3');
  });

  it('an error keeps the last good list and records only a code', async () => {
    gh.setRepos(77, ['acme/app']);
    await refreshInstallationRepos(f.hub.store, f.tenantId, client);
    for (const [fault, code] of [[{ status: 502 }, 'server'], [{ malformed: true }, 'malformed'], [{ rateLimit: { retryAfterSec: 9 } }, 'rate_limited']] as const) {
      gh.inject(/^\/installation\/repositories$/, fault as any);
      assert.deepEqual(await refreshInstallationRepos(f.hub.store, f.tenantId, client), { ok: false, code });
      assert.deepEqual(scope(), [APP], 'last good list kept');
    }
    const failed = f.hub.store.all<{ data: string }>(`SELECT data FROM audit WHERE action = 'github.refresh_failed'`).map((a) => JSON.parse(a.data));
    assert.deepEqual(failed.map((d) => d.code), ['server', 'malformed', 'rate_limited']);
    assert.deepEqual(await refreshInstallationRepos(f.hub.store, 'other-tenant', client), { ok: false, code: 'no_integration' });
  });
});
