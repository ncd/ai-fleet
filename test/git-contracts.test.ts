import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Fleet } from '../src/sim/fleet.ts';
import { Store } from '../src/hub/store.ts';
import { GIT_BASE_WAIT } from '../src/hub/hub.ts';
import { applyGitClaim, sanitizeGitClaim, type WorkspaceRow } from '../src/hub/git-guard.ts';
import { isSafeRefName, isSha, isValidBaseRef, isValidFleetBranch, normalizeRepo, repoScopeGap, taskBranch } from '../src/shared/git.ts';
import { NodeAgent } from '../src/agent/agent.ts';
import { McpClient, McpCallError } from '../src/shared/mcp.ts';
import { sleep } from '../src/shared/http.ts';

// O8a: Git contracts, schema and scope checks. No Git operation (beyond `git check-ref-format`
// for cross-checking the validator), no GitHub, no credentials. Nothing here clones or pushes.
const rejects = (p: Promise<unknown>, code: string, msg?: RegExp) => assert.rejects(p, (e: unknown) => e instanceof McpCallError && e.code === code && (!msg || msg.test(e.message)));
const SHA1 = (c: string) => c.repeat(40);
const SHA256 = (c: string) => c.repeat(64);
const APP = 'github.com/acme/app';
const LIB = 'github.com/acme/lib';
const PY = 'run python3 -c "print(1)"\n';

describe('O8a validators (pure)', () => {
  it('normalizes repos to github.com/<owner>/<name> and refuses everything else', () => {
    assert.equal(normalizeRepo('github.com/Acme/App'), APP);
    assert.equal(normalizeRepo('GitHub.com/acme/my.repo_1-x'), 'github.com/acme/my.repo_1-x');
    for (const bad of ['https://github.com/acme/app', 'git@github.com:acme/app', 'github.com/acme/app.git', 'github.com.evil.com/acme/app',
      'evil.com/github.com/acme', 'github.com/acme', 'github.com/acme/app/extra', 'github.com/acme/..', 'github.com/../app', 'github.com/-acme/app',
      'github.com/acme--x/app', 'github.com/acme/ap p', 'user:pw@github.com/acme/app', 'github.com:443/acme/app', 'gіthub.com/acme/app' /* cyrillic i */,
      `github.com/${'a'.repeat(40)}/app`, `github.com/acme/${'a'.repeat(101)}`, '', 42, null]) {
      assert.equal(normalizeRepo(bad), null, String(bad));
    }
  });

  it('builds and validates fleet branches only as fleet/<job uuid>/<task uuid>', () => {
    const job = randomUUID();
    const task = randomUUID();
    assert.equal(taskBranch(job, task), `fleet/${job}/${task}`);
    assert.ok(isValidFleetBranch(`fleet/${job}/${task}`));
    assert.throws(() => taskBranch('job-1', task));
    for (const bad of ['main', 'refs/heads/main', `fleet/${job}`, `fleet/${job}/${task}/x`, `fleet/${job}/build`, `fleet/../${task}`, `fleet/${job}/${task}.lock`,
      `feature/${job}/${task}`, `fleet/${job.toUpperCase()}/${task}`, `fleet/${job}/${task} `]) {
      assert.ok(!isValidFleetBranch(bad), bad);
    }
  });

  it('ref-name rules agree with `git check-ref-format` on adversarial inputs', () => {
    const cases = ['main', 'feature/x', 'a..b', 'a/.hidden', 'a/b.lock', 'a//b', 'a@{1}', 'a b', 'a~1', 'a^', 'a:b', 'a?', 'a*', 'a[b', 'a\\b', '-flag', 'x/-y', 'trailing.', 'trailing/', '@', 'ok-name_1.2'];
    for (const c of cases) {
      let gitOk = true;
      try { execFileSync('git', ['check-ref-format', `refs/heads/${c}`], { stdio: 'ignore' }); } catch { gitOk = false; }
      const ours = isSafeRefName(`refs/heads/${c}`);
      assert.ok(!ours || gitOk, `${c}: our validator accepts what git rejects`);
      if (['main', 'feature/x', 'ok-name_1.2'].includes(c)) assert.ok(ours, c);
    }
  });

  it('accepts SHA-1 and SHA-256 object ids, and branch names or full SHAs as base refs', () => {
    assert.ok(isSha(SHA1('a')) && isSha(SHA256('b')));
    for (const bad of ['a'.repeat(39), 'a'.repeat(41), 'A'.repeat(40), 'g'.repeat(40), 'a'.repeat(63), '', null]) assert.ok(!isSha(bad), String(bad));
    assert.ok(isValidBaseRef('main') && isValidBaseRef('release/1.2') && isValidBaseRef(SHA1('c')) && isValidBaseRef(SHA256('d')));
    for (const bad of ['main..x', '@{-1}', '-x', 'a b', '', 'x'.repeat(201)]) assert.ok(!isValidBaseRef(bad), bad);
  });

  it('scope = job grant ∩ installation ∩ node allowlist; any missing or empty scope refuses', () => {
    const all = { job: [APP], installation: [APP], nodes: [APP] };
    assert.equal(repoScopeGap(APP, all), null);
    assert.equal(repoScopeGap(APP, { ...all, job: undefined }), 'job grant');
    assert.equal(repoScopeGap(APP, { ...all, job: [] }), 'job grant');
    assert.equal(repoScopeGap(APP, { ...all, installation: [] }), 'GitHub installation');
    assert.equal(repoScopeGap(APP, { ...all, installation: undefined }), 'GitHub installation');
    assert.equal(repoScopeGap(APP, { ...all, nodes: [] }), 'node allowlist');
    assert.equal(repoScopeGap(LIB, all), 'job grant');
  });
});

describe('O8a transition guard (pure)', () => {
  const base = SHA1('b');
  const ws = (over: Partial<WorkspaceRow> = {}): WorkspaceRow => ({ repo: APP, branch: `fleet/${randomUUID()}/${randomUUID()}`, state: 'pending', base_sha: base, head_sha: null, ...over });
  const claim = (w: WorkspaceRow, d: Record<string, unknown>) => {
    const c = sanitizeGitClaim({ repo: w.repo, branch: w.branch, ...d });
    if ('error' in c) return { refused: c.error };
    return applyGitClaim(w, c);
  };

  it('allows only pending → workspace_ready → local_committed → publish_claimed (and new commits after a claim)', () => {
    let w = ws();
    const step = (d: Record<string, unknown>) => {
      const r = claim(w, d);
      assert.ok(!('refused' in r), JSON.stringify(r));
      w = { ...w, state: (r as any).state, head_sha: (r as any).headSha };
      return w.state;
    };
    assert.equal(step({ kind: 'workspace', baseSha: base }), 'workspace_ready');
    assert.equal(step({ kind: 'commit', parentSha: base, headSha: SHA1('1') }), 'local_committed');
    assert.equal(step({ kind: 'commit', parentSha: SHA1('1'), headSha: SHA1('2') }), 'local_committed');
    assert.equal(step({ kind: 'push', headSha: SHA1('2') }), 'publish_claimed');
    assert.equal(step({ kind: 'commit', parentSha: SHA1('2'), headSha: SHA256('3') }), 'local_committed');
    assert.equal(step({ kind: 'sync' }), 'local_committed', 'informational kinds never transition');
  });

  it('refuses out-of-order, replayed and stale claims', () => {
    const ready = ws({ state: 'workspace_ready' });
    const committed = ws({ state: 'local_committed', head_sha: SHA1('1') });
    assert.deepEqual(claim(ws(), { kind: 'workspace', baseSha: SHA1('c') }), { refused: 'base_sha_mismatch' });
    assert.deepEqual(claim(ws({ base_sha: null }), { kind: 'workspace', baseSha: base }), { refused: 'base_sha_mismatch' });
    assert.deepEqual(claim(ready, { kind: 'workspace', baseSha: base }), { refused: 'workspace_claim_in_state_workspace_ready' });
    assert.deepEqual(claim(ws(), { kind: 'commit', parentSha: base, headSha: SHA1('1') }), { refused: 'commit_claim_in_state_pending' });
    assert.deepEqual(claim(committed, { kind: 'commit', parentSha: base, headSha: SHA1('1') }), { refused: 'parent_mismatch' }, 'replayed first commit');
    assert.deepEqual(claim(ready, { kind: 'commit', parentSha: base, headSha: base }), { refused: 'empty_commit' });
    assert.deepEqual(claim(ready, { kind: 'commit', headSha: SHA1('1') }), { refused: 'commit_without_shas' });
    assert.deepEqual(claim(ready, { kind: 'push', headSha: SHA1('1') }), { refused: 'push_claim_in_state_workspace_ready' });
    assert.deepEqual(claim(committed, { kind: 'push', headSha: SHA1('9') }), { refused: 'head_mismatch' }, 'stale push');
    assert.deepEqual(claim(ws({ state: 'publish_claimed', head_sha: SHA1('1') }), { kind: 'push', headSha: SHA1('1') }), { refused: 'push_claim_in_state_publish_claimed' }, 'replayed push');
    for (const state of ['remote_published', 'reviewed', 'merged', 'failed', 'abandoned'] as const) {
      assert.ok('refused' in claim(ws({ state, head_sha: SHA1('1') }), { kind: 'commit', parentSha: SHA1('1'), headSha: SHA1('2') }), state);
    }
  });

  it('never lets a node claim a verified state, choose the branch, or smuggle content', () => {
    const w = ws();
    for (const kind of ['remote_published', 'publish_unverified', 'reviewed', 'merged', 'failed_state', 'published']) {
      assert.deepEqual(claim(w, { kind }), { refused: 'unknown_kind' }, kind);
    }
    assert.deepEqual(applyGitClaim(w, { kind: 'workspace', repo: APP, branch: 'main', baseSha: base }), { refused: 'branch_mismatch' });
    assert.deepEqual(applyGitClaim(w, { kind: 'workspace', repo: LIB, branch: w.branch, baseSha: base }), { refused: 'repo_mismatch' });
    const c = sanitizeGitClaim({ kind: 'push', repo: APP, branch: w.branch, headSha: SHA1('1'), state: 'merged', content: 'secret', token: 'ghp_x', diff: '+++' });
    assert.deepEqual(Object.keys(c).sort(), ['branch', 'headSha', 'kind', 'repo']);
    assert.deepEqual(sanitizeGitClaim({ kind: 'commit', repo: APP, branch: w.branch, headSha: 'nope' }), { error: 'bad_headSha' });
    assert.deepEqual(sanitizeGitClaim({ kind: 'commit', repo: 'https://github.com/acme/app', branch: w.branch }), { error: 'bad_repo_or_branch' });
  });
});

describe('O8a schema', () => {
  it('creates git_workspaces and github_integration (schema only, no key column) idempotently', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'o8a-'));
    const file = path.join(dir, 'hub.db');
    new Store(file).close();
    const s = new Store(file); // second open: idempotent
    const cols = (t: string) => s.all<{ name: string }>(`PRAGMA table_info(${t})`).map((c) => c.name);
    for (const c of ['base_sha', 'head_sha', 'remote_head_sha', 'diff_base_sha', 'branch', 'state', 'publish']) assert.ok(cols('git_workspaces').includes(c), c);
    assert.deepEqual(cols('github_integration').filter((c) => /key|secret|token|pem/i.test(c)), [], 'no credential column');
    assert.throws(() => s.run(`INSERT INTO git_workspaces (id, tenant_id, job_id, task_id, repo, branch, base_ref, publish, state, created_at, updated_at) VALUES ('w','t','j','k','r','b','main','none','approved',1,1)`), /CHECK/);
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('O8a Hub: scope, branch, dispatch gate, capabilities', () => {
  let f: Fleet;
  const install = (repos: string[], tenant = () => f.tenantId) => f.hub.store.run(
    `INSERT OR REPLACE INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, tenant(), 'app-test', 'inst-test', JSON.stringify(repos), Date.now(), Date.now());
  const gitTask = (jobId: string, git: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    f.owner.call<any>('task_create', { jobId, title: 'git task', kind: 'execution', spec: { prompt: PY }, git, ...extra });

  before(async () => {
    f = await Fleet.create({ mode: 'node_subscription', nodes: [
      { name: 'git-node', policy: { git: { repos: [{ repo: 'github.com/Acme/App', access: 'push-fleet' }, { repo: LIB, access: 'read' }, { repo: 'github.com/acme/notinstalled', access: 'read' }] } } },
      { name: 'plain' },
    ] });
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.name === 'git-node')?.git, 'git capabilities');
  });
  after(async () => f.teardown());

  it('nodes report only canonical repos and access; a forged hello is sanitized (no credentials stored)', async () => {
    const caps = await f.owner.call<any[]>('fleet_capabilities');
    const g = caps.find((n) => n.name === 'git-node').git;
    assert.deepEqual(g.repos, [{ repo: APP, access: 'push-fleet' }, { repo: LIB, access: 'read' }, { repo: 'github.com/acme/notinstalled', access: 'read' }]);
    assert.match(g.version ?? '', /^\d+\.\d+/, 'git --version probed');
    assert.equal(caps.find((n) => n.name === 'plain').git, null);

    const token = f.agent('plain').opts.token;
    const canary = 'ghp_CANARYCANARYCANARY0123456789';
    await fetch(`${f.hubUrl}/node/v1/hello`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'plain', sessions: [], capabilities: {
      agents: ['script-runner'], modes: ['node_subscription'], localAccounts: [], maxConcurrency: 1,
      git: { version: '2.49.0', token: canary, repos: [{ repo: `https://${canary}@github.com/acme/app`, access: 'push-fleet' }, { repo: APP, access: 'admin', path: '/Users/x' }, { repo: LIB, access: 'read', key: canary }] },
    } }) });
    const forged = (await f.owner.call<any[]>('fleet_capabilities', { nodeId: f.nodeIds.get('plain') }))[0].git;
    assert.deepEqual(forged, { version: '2.49.0', repos: [{ repo: LIB, access: 'read' }] });
    assert.ok(!f.hubDbContains(canary), 'no credential-looking value stored');
    await f.restartAgent('plain');
  });

  it('every Git task needs an explicit job grant; installation and node scopes must also cover the repo', async () => {
    install([APP, LIB]);
    const noGrant = (await f.owner.call('job_create', { title: 'no grant' })).id;
    await rejects(gitTask(noGrant, { repo: APP, baseRef: 'main' }), 'repo_not_allowed', /job grant/);
    const empty = (await f.owner.call('job_create', { title: 'empty grant', allowedRepos: [] })).id;
    await rejects(gitTask(empty, { repo: APP, baseRef: 'main' }), 'repo_not_allowed', /job grant/);
    const job = (await f.owner.call('job_create', { title: 'granted', allowedRepos: [APP, LIB, 'github.com/acme/notinstalled', 'github.com/acme/nodeless'] })).id;
    await rejects(gitTask(job, { repo: 'github.com/acme/elsewhere', baseRef: 'main' }), 'repo_not_allowed', /job grant/);
    await rejects(gitTask(job, { repo: 'github.com/acme/notinstalled', baseRef: 'main' }), 'repo_not_allowed', /GitHub installation/);
    install([APP, LIB, 'github.com/acme/nodeless']);
    await rejects(gitTask(job, { repo: 'github.com/acme/nodeless', baseRef: 'main' }), 'repo_not_allowed', /node allowlist/);
    await rejects(gitTask(job, { repo: LIB, baseRef: 'main', publish: 'branch' }), 'repo_not_allowed', /node allowlist/); // publishing needs push-fleet
    await rejects(f.owner.call('job_create', { title: 'bad', allowedRepos: ['https://github.com/acme/app'] }), 'invalid_spec');

    // Another tenant: no installation at all → refused even with a grant and a matching node.
    const other = f.hub.bootstrapTenant('neighbour', 'n@example.com');
    const oc = new McpClient(`${f.hubUrl}/mcp`, other.token);
    const oj = (await oc.call('job_create', { title: 'theirs', allowedRepos: [APP] })).id;
    await rejects(oc.call('task_create', { jobId: oj, title: 'x', kind: 'execution', spec: { prompt: PY }, git: { repo: APP, baseRef: 'main' } }), 'repo_not_allowed', /GitHub installation/);
  });

  it('the Hub builds the branch; callers cannot set it or inject SessionSpec.git', async () => {
    const job = (await f.owner.call('job_create', { title: 'branch', allowedRepos: [APP] })).id;
    for (const extra of [{ branch: 'main' }, { branch: `fleet/${job}/x` }, { ref: 'refs/heads/main' }]) {
      await rejects(gitTask(job, { repo: APP, baseRef: 'main', ...extra }), 'invalid_spec', /not accepted/);
    }
    for (const baseRef of ['main..evil', '@{-1}', '-x', 'a b']) await rejects(gitTask(job, { repo: APP, baseRef }), 'invalid_spec', /baseRef/);
    const t = await gitTask(job, { repo: 'github.com/ACME/App', baseRef: 'main' });
    assert.equal(t.git.branch, `fleet/${job}/${t.id}`);
    assert.equal(t.git.repo, APP);
    // SessionSpec.git cannot come from tool input, neither via task_create.spec nor session_create.
    const forged = { repo: APP, branch: 'main', baseSha: SHA1('f'), publish: 'branch' };
    const plain = await f.owner.call<any>('task_create', { jobId: job, title: 'plain', kind: 'execution', spec: { prompt: PY, git: forged } });
    assert.equal(plain.spec.git, undefined);
    assert.equal(plain.git, null);
    const local = f.hub.localAccountId(f.tenantId);
    const s = await f.owner.call<any>('session_create', { accountId: local, spec: { agent: 'script-runner', workspace: 'w', prompt: PY, git: forged } });
    assert.equal(s.spec.git, undefined);
    await f.waitState(s.id, ['completed', 'failed']);
  });

  it('a Git task never gets a session without a valid Hub-resolved base SHA', async () => {
    const job = (await f.owner.call('job_create', { title: 'gate', allowedRepos: [APP] })).id;
    const t = await gitTask(job, { repo: APP, baseRef: 'main' });
    const other = await f.owner.call<any>('task_create', { jobId: job, title: 'non-git', kind: 'execution', spec: { prompt: PY } });
    await sleep(300);
    const waiting = await f.owner.call<any>('task_get', { taskId: t.id });
    assert.deepEqual([waiting.status, waiting.session, waiting.waitReason, waiting.git.state, waiting.git.baseSha], ['queued', null, GIT_BASE_WAIT, 'pending', null]);
    assert.deepEqual(f.hub.store.all('SELECT id FROM sessions WHERE task_id = ?', t.id), []);
    assert.equal((await f.waitFor(async () => { const x = await f.owner.call<any>('task_get', { taskId: other.id }); return x.status === 'completed' ? x : null; }, 'non-git task')).status, 'completed', 'other tasks are unaffected');
    // A malformed SHA written by a bug still does not dispatch.
    for (const bad of ['not-a-sha', 'a'.repeat(39), SHA1('A')]) {
      f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', bad, t.id);
      f.hub.schedule();
      await sleep(100);
      assert.deepEqual(f.hub.store.all('SELECT id FROM sessions WHERE task_id = ?', t.id), [], bad);
    }
  });

  it('with a valid base SHA (as O8d will set it) the scope is re-checked, and the node refuses to run Git in O8a', async () => {
    const job = (await f.owner.call('job_create', { title: 'later', allowedRepos: [APP] })).id;
    const t = await gitTask(job, { repo: APP, baseRef: 'main', publish: 'branch' });
    install([LIB]); // the installation lost the repo
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', SHA1('a'), t.id);
    f.hub.schedule();
    await f.waitFor(async () => (await f.owner.call<any>('task_get', { taskId: t.id })).waitReason?.includes('no longer in the GitHub installation'), 'scope re-check');
    assert.deepEqual(f.hub.store.all('SELECT id FROM sessions WHERE task_id = ?', t.id), []);
    install([APP, LIB]);
    f.hub.schedule();
    const done = await f.waitFor(async () => { const x = await f.owner.call<any>('task_get', { taskId: t.id }); return x.status === 'failed' ? x : null; }, 'node refuses');
    assert.equal(done.session.nodeId, f.nodeIds.get('git-node'), 'placed only on a node whose allowlist has push-fleet for the repo');
    assert.match(done.error, /^git_engine_unavailable/);
    const spec = JSON.parse(f.hub.store.get<{ spec: string }>('SELECT spec FROM sessions WHERE id = ?', done.session.id)!.spec);
    assert.deepEqual(spec.git, { repo: APP, branch: `fleet/${job}/${t.id}`, baseSha: SHA1('a'), publish: 'branch' });
  });

  it('job tokens use the job grant ∩ their own grant; a token without allowedRepos gets no Git', async () => {
    const job = (await f.owner.call('job_create', { title: 'token', allowedRepos: [APP, LIB] })).id;
    const bare = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(job));
    await rejects(bare.call('task_create', { jobId: job, title: 'x', kind: 'execution', spec: { prompt: PY }, git: { repo: APP, baseRef: 'main' } }), 'repo_not_allowed', /job grant/);
    const scoped = new McpClient(`${f.hubUrl}/mcp`, f.hub.issueJobToken(job, { allowedRepos: [LIB] }));
    await rejects(scoped.call('task_create', { jobId: job, title: 'x', kind: 'execution', spec: { prompt: PY }, git: { repo: APP, baseRef: 'main' } }), 'repo_not_allowed', /job grant/);
    const ok = await scoped.call<any>('task_create', { jobId: job, title: 'x', kind: 'execution', spec: { prompt: PY }, git: { repo: LIB, baseRef: 'main' } });
    assert.equal(ok.git.state, 'pending');
    // orchestrate stores allowedRepos in the job grant (its token is derived from it).
    const o = await f.owner.call<any>('orchestrate', { goal: 'g', agent: 'scripted', allowedRepos: ['github.com/Acme/App'] });
    assert.deepEqual(o.job.grant.allowedRepos, [APP]);
    await f.owner.call('job_cancel', { jobId: o.job.id });
  });
});

describe('O8a Hub: Git event claims (forged and replayed)', () => {
  let f: Fleet;
  let job: string;
  let taskId: string;
  let sessionId: string;
  let branch: string;
  let seq = 100;
  const base = SHA1('b');
  const post = (token: string, data: Record<string, unknown>, s = sessionId, n = ++seq) => fetch(`${f.hubUrl}/node/v1/events`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ events: [{ sessionId: s, seq: n, type: 'git', data: { repo: APP, branch, ...data }, ts: Date.now() }] }),
  }).then((r) => r.json());
  const ws = () => ({ ...f.hub.store.get<any>('SELECT state, head_sha FROM git_workspaces WHERE task_id = ?', taskId)! });
  const refusals = () => f.hub.store.all<{ data: string }>(`SELECT data FROM audit WHERE action = 'git.claim_refused'`).map((r) => JSON.parse(r.data).reason);

  before(async () => {
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'git-node', policy: { git: { repos: [{ repo: APP, access: 'push-fleet' }] } } }, { name: 'other' }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, 'a', 'i', JSON.stringify([APP]), Date.now(), Date.now());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.name === 'git-node')?.git, 'git caps');
    job = (await f.owner.call('job_create', { title: 'claims', allowedRepos: [APP] })).id;
    const t = await f.owner.call<any>('task_create', { jobId: job, title: 'g', kind: 'execution', spec: { prompt: PY }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
    taskId = t.id;
    branch = t.git.branch;
    // A live attempt on git-node, as O8b will create once a node can run Git (no Git runs here).
    sessionId = randomUUID();
    const now = Date.now();
    f.hub.store.run(`INSERT INTO sessions (id, tenant_id, created_by, account_id, mode, node_id, state, desired, spec, created_at, updated_at, task_id) VALUES (?,?,?,?,'node_subscription',?,'running','running',?,?,?,?)`,
      sessionId, f.tenantId, f.userId, f.hub.localAccountId(f.tenantId), f.nodeIds.get('git-node')!, JSON.stringify({ agent: 'script-runner', workspace: 'w', prompt: PY }), now, now, taskId);
    f.hub.store.run('UPDATE tasks SET current_session_id = ?, status = ? WHERE id = ?', sessionId, 'running', taskId);
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', base, taskId);
  });
  after(async () => f.teardown());

  it('accepts the claim chain from the current attempt, refuses forged, replayed and stale claims', async () => {
    const node = f.agent('git-node').opts.token;
    await post(node, { kind: 'workspace', baseSha: base });
    assert.equal(ws().state, 'workspace_ready');
    await post(node, { kind: 'commit', parentSha: base, headSha: SHA1('1') });
    assert.deepEqual(ws(), { state: 'local_committed', head_sha: SHA1('1') });
    // Replay with a NEW seq: the chain refuses it (parent is no longer the head).
    await post(node, { kind: 'commit', parentSha: base, headSha: SHA1('1') });
    await post(node, { kind: 'commit', parentSha: SHA1('1'), headSha: SHA1('2') });
    await post(node, { kind: 'push', headSha: SHA1('1') }); // stale push
    await post(node, { kind: 'push', headSha: SHA1('2'), state: 'merged', remoteHeadSha: SHA1('2') }); // extra fields ignored
    assert.deepEqual(ws(), { state: 'publish_claimed', head_sha: SHA1('2') });
    await post(node, { kind: 'push', headSha: SHA1('2') }); // replayed push
    // Verified states can never come from a node.
    for (const kind of ['remote_published', 'reviewed', 'merged']) assert.equal((await post(node, { kind, headSha: SHA1('2') })).accepted, 0, kind);
    await post(node, { kind: 'commit', parentSha: SHA1('2'), headSha: SHA1('3') }, sessionId, ++seq);
    const r = ws();
    assert.deepEqual(r, { state: 'local_committed', head_sha: SHA1('3') });
    assert.ok(!['remote_published', 'publish_unverified', 'reviewed', 'merged'].includes(r.state));
    // A node-chosen branch, the same seq twice (deduplicated), another node, another tenant.
    await post(node, { kind: 'push', headSha: SHA1('3'), branch: 'main' });
    const dupSeq = ++seq;
    assert.equal((await post(node, { kind: 'push', headSha: SHA1('3') }, sessionId, dupSeq)).accepted, 1);
    assert.equal((await post(node, { kind: 'push', headSha: SHA1('3') }, sessionId, dupSeq)).accepted, 0, 'same (session, seq) is a duplicate');
    assert.equal((await post(f.agent('other').opts.token, { kind: 'commit', parentSha: SHA1('3'), headSha: SHA1('4') })).accepted, 0, 'not the node holding the attempt');
    const neighbour = f.hub.bootstrapTenant('n', 'n@example.com');
    const { code } = await new McpClient(`${f.hubUrl}/mcp`, neighbour.token).call<any>('fleet_enrollment_code_create');
    const foreign = await NodeAgent.enroll(f.hubUrl, code, 'foreign');
    assert.equal((await post(foreign.token, { kind: 'commit', parentSha: SHA1('3'), headSha: SHA1('4') })).accepted, 0, 'another tenant');
    assert.deepEqual(ws(), { state: 'publish_claimed', head_sha: SHA1('3') });
    assert.deepEqual(refusals(), ['parent_mismatch', 'head_mismatch', 'push_claim_in_state_publish_claimed', 'branch_mismatch']);
    assert.equal(f.hub.store.all(`SELECT id FROM audit WHERE action = 'git.event_rejected'`).length, 3, 'unknown kinds rejected and audited');
    assert.ok(!JSON.stringify(f.hub.store.all(`SELECT data FROM events WHERE type = 'git'`)).includes('remoteHeadSha'), 'only sanitized claims are stored');
  });

  it('claims from an attempt that is not current or not live are refused', async () => {
    const node = f.agent('git-node').opts.token;
    f.hub.store.run(`UPDATE sessions SET state = 'failed' WHERE id = ?`, sessionId);
    await post(node, { kind: 'commit', parentSha: SHA1('3'), headSha: SHA1('5') });
    f.hub.store.run(`UPDATE sessions SET state = 'running' WHERE id = ?`, sessionId);
    f.hub.store.run('UPDATE tasks SET current_session_id = NULL WHERE id = ?', taskId);
    await post(node, { kind: 'commit', parentSha: SHA1('3'), headSha: SHA1('5') });
    assert.deepEqual(ws(), { state: 'publish_claimed', head_sha: SHA1('3') });
    assert.deepEqual(refusals().slice(-2), ['attempt_not_live', 'not_the_current_attempt']);
  });
});

describe('O8a node: allowlist enforcement before any work', () => {
  it('refuses repo, access, branch and base SHA violations; an allowed Git assignment fails (no engine in O8a)', async () => {
    const f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'n', policy: { git: { repos: [{ repo: APP, access: 'push-fleet' }, { repo: LIB, access: 'read' }] } } }] });
    try {
      const agent = f.agent('n') as any;
      const job = randomUUID();
      const okBranch = `fleet/${job}/${randomUUID()}`;
      const result = (git: Record<string, unknown>) => {
        const sid = randomUUID();
        agent.handle({ id: Math.floor(Math.random() * 1e9), type: 'start', assignment: { sessionId: sid, mode: 'node_subscription', provider: 'local', accountId: 'x',
          spec: { agent: 'script-runner', workspace: 'w', prompt: PY, git: { repo: APP, branch: okBranch, baseSha: SHA1('a'), publish: 'none', ...git } } } });
        return agent.outbox.find((e: any) => e.sessionId === sid && e.type === 'state')?.data;
      };
      assert.deepEqual(result({ repo: 'github.com/acme/other' }), { state: 'rejected', reason: 'policy:repo' });
      assert.deepEqual(result({ repo: LIB, publish: 'branch' }), { state: 'rejected', reason: 'policy:repo_access' });
      for (const branch of ['main', 'fleet/x/y', `fleet/${job}/build`, `fleet/${job}/${randomUUID()}/../main`]) assert.deepEqual(result({ branch }), { state: 'rejected', reason: 'policy:branch' }, branch);
      assert.deepEqual(result({ baseSha: 'HEAD' }), { state: 'rejected', reason: 'policy:base_sha' });
      assert.deepEqual(result({}), { state: 'failed', error: 'git_engine_unavailable: Git workspaces arrive in O8b' });
      assert.throws(() => new NodeAgent({ ...f.agentOptions.get('n')!, policy: { ...f.agentOptions.get('n')!.policy, git: { repos: [{ repo: 'https://github.com/acme/app', access: 'read' }] } } }), /invalid policy.git.repos/);
    } finally {
      await f.teardown();
    }
  });
});
