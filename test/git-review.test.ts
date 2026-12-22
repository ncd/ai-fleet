import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../src/sim/fleet.ts';
import { GitHubClient } from '../src/hub/github/client.ts';
import { BaseResolver } from '../src/hub/github/resolve.ts';
import { PushVerifier } from '../src/hub/github/verifier.ts';
import { PrCiPoller } from '../src/hub/github/pulls.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { GitServer } from './support/git-server.ts';

// O8f-1: SHA-bound review approvals in the Inbox; a branch move makes a review stale.
const APP = 'github.com/acme/app';

describe('O8F-1 SHA-bound review approvals', () => {
  let git: GitServer;
  let gh: FakeGitHub;
  let f: Fleet;
  let client: GitHubClient;
  let job: string;
  let clock = Date.now();
  const ws = (id: string) => ({ ...f.hub.store.get<any>('SELECT state, remote_head_sha, reviewed_sha, review_approval_id, branch FROM git_workspaces WHERE task_id = ?', id)! });
  const reviews = async () => (await f.owner.call<any[]>('approval_list', { jobId: job })).filter((a) => a.requestedBy === 'hub:review');
  /** A Git task published by the node and verified on GitHub. */
  const verified = async (file: string) => {
    const t = await f.owner.call<any>('task_create', { jobId: job, title: `write ${file}`, kind: 'execution', spec: { prompt: `write ${file}\n<<<\n${file}\n>>>\n` },
      git: { repo: APP, baseRef: 'main', publish: 'branch' } });
    await new BaseResolver(f.hub).run(f.tenantId, client);
    await f.waitFor(async () => (await f.owner.call<any>('task_get', { taskId: t.id })).status === 'completed' || null, 'task', 20_000);
    clock = f.hub.store.get<any>('SELECT updated_at FROM git_workspaces WHERE task_id = ?', t.id).updated_at + 5_000;
    assert.equal((await new PushVerifier(f.hub, () => clock).run(f.tenantId, client)).published, 1);
    return t.id as string;
  };

  before(async () => {
    git = await GitServer.start({ anonymousPush: true });
    git.createRepo('acme/app');
    const keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
    gh.addInstallation(77, 'acme', ['acme/app']);
    client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url });
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'g', policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: git.gitUrl('acme/app') }] } } }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([APP]), Date.now(), Date.now());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
    job = (await f.owner.call('job_create', { title: 'review', allowedRepos: [APP] })).id;
  });
  after(async () => {
    await f.teardown();
    await gh.stop();
    await git.stop();
  });

  it('asks for a review of the exact verified SHA; approving marks exactly that SHA reviewed; a replay is refused', async () => {
    const id = await verified('one.txt');
    const sha = ws(id).remote_head_sha;
    const [r] = await reviews();
    assert.equal(r.taskId, id);
    assert.deepEqual(r.options.map((o: any) => o.id), [`approve-${sha}`, 'changes']);
    assert.match(r.question, new RegExp(`branch ${ws(id).branch.replace(/\//g, '\\/')}`));
    assert.equal(ws(id).review_approval_id, r.id);
    assert.deepEqual(f.hub.openReviews(f.tenantId), [], 'one review per head');
    // O8f-2: the review carries the verified Git view with SHA-bound links.
    assert.equal(r.git.links.compare, `https://github.com/acme/app/compare/${r.git.diffBaseSha}...${sha}`);
    assert.match(r.git.links.pr, /\/compare\/main\.\.\.fleet\/.+\?expand=1$/);
    // A job token can never answer it (owner only).
    await f.owner.call('approval_answer', { approvalId: r.id, choices: [`approve-${sha}`] });
    assert.deepEqual([ws(id).state, ws(id).reviewed_sha], ['reviewed', sha]);
    await assert.rejects(f.owner.call('approval_answer', { approvalId: r.id, choices: [`approve-${sha}`] }), /approval is answered/);
  });

  it('a push to the branch on GitHub makes the review stale and asks again for the new SHA', async () => {
    const id = await verified('two.txt');
    const old = ws(id).remote_head_sha;
    const first = (await reviews()).find((a) => a.taskId === id);
    // The owner (or anyone with access) pushes a fixup to the task branch on GitHub.
    const moved = git.commit('acme/app', ws(id).branch, { 'fixup.txt': 'x\n' }, 'fixup');
    clock += 1;
    await new PrCiPoller(f.hub, () => clock).run(f.tenantId, client);
    assert.deepEqual([ws(id).state, ws(id).remote_head_sha, ws(id).reviewed_sha], ['remote_published', moved, null]);
    const again = (await reviews()).filter((a) => a.taskId === id);
    assert.deepEqual(again.map((a) => a.status).sort(), ['cancelled', 'pending']);
    await assert.rejects(f.owner.call('approval_answer', { approvalId: first.id, choices: [`approve-${old}`] }), /approval is cancelled/);
    const fresh = again.find((a) => a.status === 'pending');
    assert.deepEqual(fresh.options[0].id, `approve-${moved}`);
    // "Request changes" changes nothing.
    await f.owner.call('approval_answer', { approvalId: fresh.id, choices: ['changes'], text: 'please rename' });
    assert.equal(ws(id).state, 'remote_published');
  });

  it('a review answered after the head changed (not yet seen by the poller) is refused as stale', async () => {
    const id = await verified('three.txt');
    const r = (await reviews()).find((a) => a.taskId === id && a.status === 'pending');
    f.hub.store.run(`UPDATE git_workspaces SET remote_head_sha = ? WHERE task_id = ?`, 'f'.repeat(40), id);
    await assert.rejects(f.owner.call('approval_answer', { approvalId: r.id, choices: [r.options[0].id] }), /stale_review/);
    assert.equal(ws(id).state, 'remote_published');
    assert.equal((await f.owner.call<any>('approval_get', { approvalId: r.id }).catch(() => null))?.status ?? (await reviews()).find((a) => a.id === r.id).status, 'cancelled');
  });
});

describe('O8F-2 SHA-bound GitHub links', () => {
  const B = 'fleet/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222';
  const [base, head] = ['a'.repeat(40), 'b'.repeat(40)];

  it('builds compare and PR links only from verified values', async () => {
    const { gitLinks } = await import('../src/shared/git.ts');
    assert.deepEqual(gitLinks({ repo: 'github.com/Acme/App', branch: B, diffBaseSha: base, remoteHeadSha: head }), {
      compare: `https://github.com/acme/app/compare/${base}...${head}`,
      pr: `https://github.com/acme/app/compare/main...${B}?expand=1`,
    });
    assert.equal(gitLinks({ repo: APP, branch: B, diffBaseSha: base, remoteHeadSha: head, prNumber: 7 }).pr, 'https://github.com/acme/app/pull/7');
    assert.deepEqual(gitLinks({ repo: APP, branch: B, diffBaseSha: null, remoteHeadSha: null }), { compare: null, pr: null }, 'nothing before verification');
    assert.deepEqual(gitLinks({ repo: 'https://evil.example/x', branch: B, diffBaseSha: base, remoteHeadSha: head }), { compare: null, pr: null });
    assert.deepEqual(gitLinks({ repo: APP, branch: 'main', diffBaseSha: base, remoteHeadSha: head }), { compare: null, pr: null });
  });

  it('the Inbox renders them escaped, in a new tab without opener', async () => {
    const { gitLinksRow } = await import(String(new URL('../ui/js/live/inbox.js', import.meta.url)));
    const html = gitLinksRow({ diffBaseSha: base, remoteHeadSha: head, prNumber: 3, prState: 'open', ciState: 'failure',
      links: { compare: `https://github.com/acme/app/compare/${base}...${head}`, pr: 'https://github.com/acme/app/pull/3?x="><script>' } });
    assert.match(html, /href="https:\/\/github\.com\/acme\/app\/compare\/a{40}\.\.\.b{40}" target="_blank" rel="noopener noreferrer">Diff aaaaaaa…bbbbbbb</);
    assert.match(html, />PR #3 \(open\)</);
    assert.match(html, /CI failure/);
    assert.ok(!html.includes('"><script>'), 'escaped');
    assert.equal(gitLinksRow({ links: { compare: null, pr: null } }), '');
  });
});

describe('O8G-2 task_git_details', () => {
  it('owner only, verified tasks only, read through the configured GitHub reader', async () => {
    const git = await GitServer.start();
    const seed = git.createRepo('acme/app');
    const head = git.commit('acme/app', 'main', { 'new.txt': 'n\n', 'README.md': 'changed\n' });
    const keys = testAppKeys();
    const gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
    gh.addInstallation(77, 'acme', ['acme/app']);
    gh.setCheckRuns('acme/app', head, [{ name: 'test', status: 'completed', conclusion: 'success' }]);
    const client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url });
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'g', policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: 'git://127.0.0.1:9/x.git' }] } } }] });
    try {
      f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([APP]), Date.now(), Date.now());
      await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
      const job = (await f.owner.call('job_create', { title: 'details', allowedRepos: [APP] })).id;
      const t = await f.owner.call<any>('task_create', { jobId: job, title: 'x', kind: 'execution', spec: { prompt: 'run python3 -c "print(1)"\n' }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
      await assert.rejects(f.owner.call('task_git_details', { taskId: t.id }), /not verified on GitHub yet/);
      f.hub.store.run(`UPDATE git_workspaces SET state = 'remote_published', base_sha = ?, diff_base_sha = ?, head_sha = ?, remote_head_sha = ? WHERE task_id = ?`, seed, seed, head, head, t.id);
      await assert.rejects(f.owner.call('task_git_details', { taskId: t.id }), /not configured/);
      const { GitDetailsReader } = await import('../src/hub/github/details.ts');
      f.hub.setGitDetailsReader(new GitDetailsReader(() => client));
      const d = await f.owner.call<any>('task_git_details', { taskId: t.id });
      assert.deepEqual(d.files.map((x: any) => [x.filename, x.additions, x.deletions]).sort(), [['README.md', 1, 1], ['new.txt', 1, 0]]);
      assert.deepEqual(d.checkRuns, [{ name: 'test', status: 'completed', conclusion: 'success' }]);
      const n = gh.requests.length;
      await f.owner.call('task_git_details', { taskId: t.id });
      assert.equal(gh.requests.length, n, 'cached');
      // Not a job-token tool.
      const jobClient = new (await import('../src/shared/mcp.ts')).McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(job));
      await assert.rejects(jobClient.call('task_git_details', { taskId: t.id }));
    } finally {
      f.hub.setGitDetailsReader(null);
      await f.teardown();
      await gh.stop();
      await git.stop();
    }
  });
});
