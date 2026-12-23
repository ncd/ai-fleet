import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Fleet } from '../src/sim/fleet.ts';
import { GitHubClient } from '../src/hub/github/client.ts';
import { RulesetMonitor } from '../src/hub/github/ruleset.ts';
import { FakeGitHub, testAppKeys } from './support/fake-github.ts';
import { AgentStore } from '../src/agent/state.ts';
import { fixtureGit, GitServer } from './support/git-server.ts';

// O8C-4 (A-21, DG-PUB): every push needs a one-time permit the Hub issues right after a live D23 check.
// Denied or unclear → no push, a wait reason, and a new permit later. Push claims count only with a
// valid, unused permit; the push is still verified on GitHub afterwards (O8d-5, unchanged).
const APP = 'github.com/acme/app';
const CLOSED = 'git: publishing paused, main ruleset unverified (attestation_stale:ruleset_1) (D23)';
const rule = (type: string) => ({ type, ruleset_id: 1, ruleset_source_type: 'Repository', ruleset_source: 'acme/app' });
const SLOW = 'write p.txt\n<<<\np\n>>>\nrun python3 -c "import time; time.sleep(1.5)"\n';

describe('O8C-4 publish permits', () => {
  let git: GitServer;
  let gh: FakeGitHub;
  let client: GitHubClient;
  let f: Fleet;
  let job: string;
  let seed: string;
  let verdict: () => Promise<string | null>;
  const task = (id: string) => f.owner.call<any>('task_get', { taskId: id });
  const ws = (id: string) => f.hub.store.get<any>('SELECT state, head_sha, branch, session_id FROM git_workspaces WHERE task_id = ?', id)!;
  const audits = (action: string, target?: string) => f.hub.store.all<any>(`SELECT data FROM audit WHERE action = ?${target ? ' AND target = ?' : ''}`, ...(target ? [action, target] : [action])).map((r) => JSON.parse(r.data));
  const fleetBranches = () => fixtureGit(path.join(git.root, 'acme/app.git'), ['for-each-ref', '--format=%(refname)', 'refs/heads/fleet']).trim();
  const node = () => f.hub.store.get<any>(`SELECT * FROM nodes WHERE name = 'g'`)!;
  const nodeToken = () => f.agentOptions.get('g')!.token;
  const publishTask = async (prompt = SLOW) => {
    const t = await f.owner.call<any>('task_create', { jobId: job, title: 'pub', kind: 'execution', spec: { prompt }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id);
    f.hub.schedule();
    return t.id as string;
  };
  const until = <T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 30_000) => f.waitFor(async () => (await fn()) || null, what, ms) as Promise<T>;

  /** Publishing attempts that committed and now wait for a permit (D23 closed); then the agent crashes so the test drives the API. */
  const stalled = async (n = 1) => {
    verdict = async () => CLOSED;
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push(await publishTask(`write s${i}.txt\n<<<\ns\n>>>\n`));
    await until(async () => ids.every((id) => audits('git.publish_permit_denied', id).length > 0), 'waiting for permits');
    await f.agents.get('g')!.crash();
    const keep = setInterval(() => f.hub.store.run('UPDATE nodes SET last_seen_at = ?, online = 1 WHERE id = ?', Date.now(), node().id), 20);
    verdict = async () => null;
    const one = (id: string) => { const w = ws(id); return { id, sid: w.session_id as string, head: w.head_sha as string, branch: w.branch as string }; };
    return { all: ids.map(one), stop: async () => { clearInterval(keep); await f.startAgent('g'); for (const id of ids) await f.owner.call('task_cancel', { taskId: id }).catch(() => undefined); } };
  };

  before(async () => {
    git = await GitServer.start({ anonymousPush: true });
    seed = git.createRepo('acme/app');
    const keys = testAppKeys();
    gh = await FakeGitHub.start({ appId: '5', publicKey: keys.publicKey, repoRoot: git.root });
    gh.addInstallation(77, 'acme', ['acme/app']);
    client = new GitHubClient({ appId: '5', installationId: '77', key: () => keys.privateKeyPem, baseUrl: gh.url, timeoutMs: 1_000 });
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'g', policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: git.gitUrl('acme/app') }] } } }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([APP]), Date.now(), Date.now());
    f.hub.setGitPublishVerifier((_t, _r) => verdict());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
    job = (await f.owner.call('job_create', { title: 'permits', allowedRepos: [APP] })).id;
  });
  beforeEach(() => {
    verdict = async () => null;
    f.hub.permitClock = () => Date.now();
  });
  after(async () => {
    await f.teardown();
    await gh.stop();
    await git.stop();
  });

  it('D23 closes while the AI works: no push, a wait reason, then a new permit once D23 holds again', async () => {
    const id = await publishTask();
    await until(async () => (await task(id)).status === 'running', 'running');
    verdict = async () => CLOSED; // e.g. the attested ruleset was edited on GitHub
    const held = await until(async () => { const t = await task(id); return t.waitReason === CLOSED ? t : null; }, 'denied at publish');
    assert.equal(held.status, 'running', 'the local work is not stopped (A-21)');
    assert.equal(ws(id).state, 'local_committed');
    assert.equal(fleetBranches(), '', 'nothing pushed');
    const denials = audits('git.publish_permit_denied', id).length;
    await new Promise((r) => setTimeout(r, 600));
    assert.ok(audits('git.publish_permit_denied', id).length > denials, 'it keeps asking (backoff), never pushing');
    verdict = async () => null;
    const done = await until(async () => { const t = await task(id); return t.status === 'completed' ? t : null; }, 'published');
    assert.equal(done.git.state, 'publish_claimed');
    assert.equal(done.waitReason, null, 'the D23 reason is cleared');
    assert.match(fleetBranches(), /refs\/heads\/fleet\//);
    assert.equal(audits('git.publish_permit_issued', id).length, 1);
  });

  it('scope revoked before the push: denied with the scope reason; revocation (enforceGitScope) ends the retries', async () => {
    const before = fleetBranches();
    const id = await publishTask();
    await until(async () => (await task(id)).status === 'running', 'running');
    f.hub.store.run('UPDATE github_integration SET repos = ?', '[]');
    await until(async () => (await task(id)).waitReason === 'git: repo github.com/acme/app is no longer in the GitHub installation', 'denied by scope');
    assert.equal(fleetBranches(), before, 'nothing pushed');
    try {
    assert.deepEqual(f.hub.enforceGitScope(f.tenantId), [id]);
    await until(async () => f.hub.store.get<any>('SELECT state FROM sessions WHERE id = ?', ws(id).session_id).state === 'cancelled', 'attempt cancelled, retries stopped', 8_000);
    const n = audits('git.publish_permit_denied', id).length;
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(audits('git.publish_permit_denied', id).length, n, 'no more permit requests after cancel');
    assert.equal((await task(id)).status, 'failed');
    } finally {
      f.hub.store.run('UPDATE github_integration SET repos = ?', JSON.stringify([APP]));
    }
  });

  it('GitHub errors and timeouts during the live D23 check fail closed; the push waits until GitHub answers', async () => {
    gh.setBranchRules('acme/app', 'main', [rule('pull_request'), rule('non_fast_forward'), rule('deletion')]);
    gh.setRuleset('acme/app', { id: 1, name: 'main', target: 'branch', enforcement: 'active', bypass_actors: [] });
    const monitor = new RulesetMonitor();
    verdict = async () => { await monitor.refresh(client, APP); return monitor.gate(APP); }; // the integration's live check
    gh.inject(/rulesets\/1$/, { status: 500 }, { times: 2 });
    const id = await publishTask('write e.txt\n<<<\ne\n>>>\n');
    await until(async () => (await task(id)).waitReason?.includes('unverifiable:server'), 'API error → denied');
    gh.inject(/rulesets\/1$/, { hang: true }, { times: 1 });
    await until(async () => (await task(id)).waitReason?.includes('unverifiable:timeout'), 'timeout → denied', 20_000);
    const done = await until(async () => { const t = await task(id); return t.status === 'completed' ? t : null; }, 'published once GitHub answers');
    assert.equal(done.git.state, 'publish_claimed');
    assert.ok(audits('git.publish_permit_denied', id).some((d) => /unverifiable/.test(d.reason)));
  });

  it('a permit expires after 60 s, is single-use, binds head, branch and attempt, and survives no concurrent double use', async () => {
    const st = await stalled(2);
    const [a, b] = st.all as [any, any];
    try {
      const n = node();
      const ask = (sid: string, head: string, branch: string) => f.hub.requestPublishPermit(n, sid, { repo: APP, branch, headSha: head });
      const claim = (sid: string, permit: string, head: string, branch: string) => f.hub.claimWithPermit(n, sid, permit, { repo: APP, branch, headSha: head });
      // Wrong head or branch at request time: refused, not retryable.
      assert.deepEqual(await ask(a.sid, 'f'.repeat(40), a.branch), { denied: 'head_mismatch', retry: false });
      assert.deepEqual(await ask(a.sid, a.head, b.branch), { denied: 'publish_permit_mismatch', retry: false });
      // Expired.
      const p1 = await ask(a.sid, a.head, a.branch) as any;
      assert.equal(p1.expiresInMs, 60_000);
      f.hub.permitClock = () => Date.now() + 61_000;
      assert.deepEqual(claim(a.sid, p1.permitId, a.head, a.branch), { refused: 'publish_permit_expired' });
      assert.equal((await task(a.id)).waitReason, 'git: publish claim refused (publish_permit_expired); the node asks for a new permit');
      f.hub.permitClock = () => Date.now();
      assert.deepEqual(claim(a.sid, p1.permitId, a.head, a.branch), { refused: 'publish_permit_used' }, 'an expired permit is burnt, not reusable');
      // Wrong attempt: A's permit presented for B, and A's permit with another head or branch.
      const p2 = await ask(a.sid, a.head, a.branch) as any;
      assert.deepEqual(claim(b.sid, p2.permitId, b.head, b.branch), { refused: 'publish_permit_wrong_attempt' });
      const p3 = await ask(a.sid, a.head, a.branch) as any;
      assert.deepEqual(claim(a.sid, p3.permitId, b.head, a.branch), { refused: 'publish_permit_mismatch' });
      assert.equal(ws(a.id).state, 'local_committed', 'nothing was claimed');
      // Two claims with the same permit at the same time, over HTTP: exactly one wins.
      const p4 = await ask(a.sid, a.head, a.branch) as any;
      const post = () => fetch(`${f.hubUrl}/node/v1/sessions/${a.sid}/publish-permit/${p4.permitId}/claim`, {
        method: 'POST', headers: { authorization: `Bearer ${nodeToken()}`, 'content-type': 'application/json' }, body: JSON.stringify({ repo: APP, branch: a.branch, headSha: a.head }),
      }).then((r) => r.json());
      const both = await Promise.all([post(), post()]) as any[];
      assert.deepEqual(both.map((x) => x.accepted === true).sort(), [false, true]);
      assert.equal(both.find((x) => !x.accepted).refused, 'publish_permit_used');
      assert.equal(ws(a.id).state, 'publish_claimed');
      // Replay of the consumed permit, and a lost answer: the next request learns it was claimed.
      assert.deepEqual(claim(a.sid, p4.permitId, a.head, a.branch), { refused: 'publish_permit_used' });
      assert.deepEqual(await ask(a.sid, a.head, a.branch), { alreadyClaimed: true });
      // Cancelling B revokes its unused permits.
      const p5 = await ask(b.sid, b.head, b.branch) as any;
      await f.owner.call('task_cancel', { taskId: b.id });
      assert.deepEqual(claim(b.sid, p5.permitId, b.head, b.branch), { refused: 'publish_permit_unknown' });
      assert.equal((await task(b.id)).waitReason, null, 'no stale reason on a cancelled task');
    } finally {
      await st.stop();
    }
  });

  it('everything is checked again after the live D23 call: an attempt cancelled while GitHub answers gets no permit', async () => {
    const st = await stalled();
    const a = st.all[0]!;
    try {
      verdict = async () => { await f.owner.call('task_cancel', { taskId: a.id }); return null; }; // D23 passes, but the attempt is gone meanwhile
      assert.deepEqual(await f.hub.requestPublishPermit(node(), a.sid, { repo: APP, branch: a.branch, headSha: a.head }), { denied: 'attempt_cancelled', retry: false });
      assert.equal(audits('git.publish_permit_issued', a.id).length, 0);
    } finally {
      await st.stop();
    }
  });

  it('a pause while waiting for a permit never pushes; after resume it publishes with a new permit', async () => {
    verdict = async () => CLOSED;
    const id = await publishTask('write q.txt\n<<<\nq\n>>>\n');
    await until(async () => audits('git.publish_permit_denied', id).length > 0, 'waiting');
    const sid = ws(id).session_id;
    await f.owner.call('session_pause', { sessionId: sid });
    await until(async () => f.hub.store.get<any>('SELECT state FROM sessions WHERE id = ?', sid).state === 'paused', 'paused');
    verdict = async () => null;
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(ws(id).state, 'local_committed', 'paused: nothing pushed even though D23 is open');
    assert.equal(audits('git.publish_permit_issued', id).length, 0);
    await f.owner.call('session_resume', { sessionId: sid });
    const done = await until(async () => { const t = await task(id); return t.status === 'completed' ? t : null; }, 'published after resume');
    assert.equal(done.git.state, 'publish_claimed');
  });

  it('a push claim without a permit (the old event path) is refused and changes nothing', async () => {
    const st = await stalled();
    const s = st.all[0]!;
    try {
      const res = await fetch(`${f.hubUrl}/node/v1/events`, {
        method: 'POST', headers: { authorization: `Bearer ${nodeToken()}`, 'content-type': 'application/json' },
        body: JSON.stringify({ events: [{ sessionId: s.sid, seq: 9_999, ts: Date.now(), type: 'git', data: { kind: 'push', repo: APP, branch: s.branch, headSha: s.head } }] }),
      });
      assert.equal(res.status, 200);
      assert.equal(ws(s.id).state, 'local_committed');
      assert.ok(f.hub.store.all<any>(`SELECT data FROM audit WHERE action = 'git.claim_refused' AND target = ?`, s.sid).some((r) => JSON.parse(r.data).reason === 'publish_claim_requires_permit'));
      // A claim with a made-up permit id is refused too.
      assert.deepEqual(f.hub.claimWithPermit(node(), s.sid, 'x'.repeat(32), { repo: APP, branch: s.branch, headSha: s.head }), { refused: 'publish_permit_unknown' });
    } finally {
      await st.stop();
    }
  });

  it('the push succeeds but the Hub never gets the result (or the answer is lost): a new permit, a no-op push, one claim', async () => {
    const real = globalThis.fetch;
    for (const mode of ['request_lost', 'answer_lost'] as const) {
      let faults = 0;
      globalThis.fetch = (async (input: any, init?: any) => {
        if (faults === 0 && /\/publish-permit\/[\w-]+\/claim$/.test(String(input))) {
          faults++;
          if (mode === 'answer_lost') await real(input, init); // the Hub accepts, the node never hears
          throw new TypeError('fetch failed');
        }
        return real(input, init);
      }) as typeof fetch;
      try {
        const id = await publishTask('write l.txt\n<<<\nl\n>>>\n');
        const done = await until(async () => { const t = await task(id); return t.status === 'completed' ? t : null; }, `published (${mode})`);
        assert.equal(faults, 1);
        assert.equal(done.git.state, 'publish_claimed');
        assert.equal(fixtureGit(path.join(git.root, 'acme/app.git'), ['rev-parse', `refs/heads/${done.git.branch}`]).trim(), done.git.headSha, 'the branch on the remote is the claimed head');
        const issued = audits('git.publish_permit_issued', id).length;
        assert.equal(issued, mode === 'request_lost' ? 2 : 1, mode === 'request_lost' ? 'a second permit for the retry' : 'the retry learned it was already claimed');
        assert.equal(f.hub.store.all<any>(`SELECT id FROM events WHERE session_id = ? AND type = 'git' AND json_extract(data,'$.kind') = 'push'`, ws(id).session_id).length, 1, 'claimed once');
      } finally {
        globalThis.fetch = real;
      }
    }
  });

  it('the Hub forgets its permits (restart) between permit and claim: the node asks again and the push counts once', async () => {
    const real = globalThis.fetch;
    let dropped = 0;
    globalThis.fetch = (async (input: any, init?: any) => {
      const m = /\/sessions\/([\w-]+)\/publish-permit\/[\w-]+\/claim$/.exec(String(input));
      if (m && dropped === 0) { dropped++; (f.hub as any).permits.revokeSession(m[1]); } // as after a Hub restart
      return real(input, init);
    }) as typeof fetch;
    try {
      const id = await publishTask('write r.txt\n<<<\nr\n>>>\n');
      const done = await until(async () => { const t = await task(id); return t.status === 'completed' ? t : null; }, 'published after the restart');
      assert.equal(dropped, 1);
      assert.equal(done.git.state, 'publish_claimed');
      assert.equal(audits('git.publish_permit_issued', id).length, 2, 'a new permit after the unknown one');
      assert.ok(f.hub.store.all<any>(`SELECT data FROM audit WHERE action = 'git.claim_refused' AND target = ?`, ws(id).session_id).some((r) => JSON.parse(r.data).reason === 'publish_permit_unknown'));
    } finally {
      globalThis.fetch = real;
    }
  });

  it('R6: a stop of a non-durable node while waiting for a permit still cancels the attempt at once (unchanged)', async () => {
    verdict = async () => CLOSED;
    const id = await publishTask(`write nd.txt\n<<<\nnd\n>>>\n`);
    await until(async () => audits('git.publish_permit_denied', id).length > 0, 'waiting for a permit');
    const sid = ws(id).session_id as string;
    const t0 = Date.now();
    const old = f.agents.get('g')!;
    await old.stop();
    try {
      // As before R6: no waiting at all, the attempt is cancelled locally (the Hub learns from the bye).
      assert.ok(Date.now() - t0 < 5_000, `stop took ${Date.now() - t0} ms`);
      await until(async () => old.sessionState(sid) === 'done', 'cancelled locally');
      const states = f.hub.store.all<any>(`SELECT data FROM events WHERE session_id = ? AND type = 'state' ORDER BY id`, sid).map((r) => JSON.parse(r.data).state);
      assert.ok(!states.includes('paused'), 'no durable state: never paused');
      assert.equal(fleetBranches().includes(ws(id).branch), false, 'nothing pushed');
    } finally {
      await f.startAgent('g');
    }
  });

  it('without a D23 verifier (no GitHub integration) publishing fails closed', async () => {
    f.hub.setGitPublishVerifier(null);
    try {
      const id = await publishTask('write v.txt\n<<<\nv\n>>>\n');
      await until(async () => (await task(id)).waitReason === 'git: publishing paused, the GitHub integration is not active, so the main ruleset cannot be verified (D23)', 'denied');
      assert.equal(ws(id).state, 'local_committed');
      await f.owner.call('task_cancel', { taskId: id });
    } finally {
      f.hub.setGitPublishVerifier((_t, _r) => verdict());
    }
  });
});

// O8C-4 R5: an agent stop or restart while a session waits for a permit. Needs a durable node: without
// a state directory a graceful stop cancels running sessions instead of pausing them.
describe('O8C-4 publish permits across an agent stop or restart', () => {
  let git: GitServer;
  let f: Fleet;
  let job: string;
  let seed: string;
  let verdict: () => Promise<string | null>;
  const task = (id: string) => f.owner.call<any>('task_get', { taskId: id });
  const ws = (id: string) => f.hub.store.get<any>('SELECT state, head_sha, branch, session_id FROM git_workspaces WHERE task_id = ?', id)!;
  const session = (sid: string) => f.hub.store.get<any>('SELECT state, pause_reason FROM sessions WHERE id = ?', sid);
  const audits = (action: string, target: string) => f.hub.store.all<any>('SELECT data FROM audit WHERE action = ? AND target = ?', action, target).map((r) => JSON.parse(r.data));
  const fleetBranches = () => fixtureGit(path.join(git.root, 'acme/app.git'), ['for-each-ref', '--format=%(refname)', 'refs/heads/fleet']).trim();
  const stateEvents = (sid: string) => f.hub.store.all<any>(`SELECT data FROM events WHERE session_id = ? AND type = 'state' ORDER BY id`, sid).map((r) => JSON.parse(r.data));
  const pushClaims = (sid: string) => f.hub.store.all<any>(`SELECT id FROM events WHERE session_id = ? AND type = 'git' AND json_extract(data,'$.kind') = 'push'`, sid).length;
  const until = <T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 30_000) => f.waitFor(async () => (await fn()) || null, what, ms) as Promise<T>;
  /** A publishing task that committed and now waits for a permit because D23 is closed. */
  const waiting = async (file: string) => {
    verdict = async () => CLOSED;
    const t = await f.owner.call<any>('task_create', { jobId: job, title: 'pub', kind: 'execution', spec: { prompt: `write ${file}\n<<<\n${file}\n>>>\n` }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id);
    f.hub.schedule();
    await until(async () => (await task(t.id)).waitReason === CLOSED, 'waiting for a permit');
    assert.equal(ws(t.id).state, 'local_committed');
    return { id: t.id as string, sid: ws(t.id).session_id as string };
  };
  const published = async (id: string, sid: string) => {
    const done = await until(async () => { const t = await task(id); return t.status === 'completed' ? t : null; }, 'published');
    assert.equal(done.git.state, 'publish_claimed');
    assert.equal(done.waitReason, null);
    assert.equal(fixtureGit(path.join(git.root, 'acme/app.git'), ['rev-parse', `refs/heads/${done.git.branch}`]).trim(), done.git.headSha, 'the claimed head is on the remote');
    assert.equal(pushClaims(sid), 1, 'exactly one accepted claim');
    return done;
  };

  before(async () => {
    git = await GitServer.start({ anonymousPush: true });
    seed = git.createRepo('acme/app');
    f = await Fleet.create({ mode: 'node_subscription', nodes: [{ name: 'd', durable: true, policy: { git: { repos: [{ repo: APP, access: 'push-fleet', remote: git.gitUrl('acme/app') }] } } }] });
    f.hub.store.run(`INSERT INTO github_integration (tenant_id, app_id, installation_id, repos, created_at, updated_at) VALUES (?,?,?,?,?,?)`, f.tenantId, '5', '77', JSON.stringify([APP]), Date.now(), Date.now());
    f.hub.setGitPublishVerifier((_t, _r) => verdict());
    await f.waitFor(async () => (await f.owner.call<any[]>('fleet_capabilities')).find((n) => n.git), 'git caps');
    job = (await f.owner.call('job_create', { title: 'permits', allowedRepos: [APP] })).id;
  });
  beforeEach(() => {
    verdict = async () => null;
  });
  after(async () => {
    await f.teardown();
    await git.stop();
  });

  it('an agent stop while waiting for a permit pauses the session and never pushes; after start it publishes with a new permit', async () => {
    const { id, sid } = await waiting('s.txt');
    await f.agents.get('d')!.stop();
    let restarted = false;
    try {
      // The stop reports paused(recovery) with its checkpoint; the Hub wants it running again (resuming).
      const paused = stateEvents(sid).find((e) => e.state === 'paused');
      assert.equal(paused?.reason, 'recovery', 'paused by the stop, not cancelled');
      assert.ok(paused.checkpoint, 'with its checkpoint');
      assert.ok(!stateEvents(sid).some((e) => e.state === 'cancelled' || e.state === 'failed'));
      assert.ok(['paused', 'resuming'].includes(session(sid).state), `Hub session ${session(sid).state}`);
      verdict = async () => null; // D23 holds again while the agent is down: still nothing may push
      await new Promise((r) => setTimeout(r, 600));
      assert.equal(fleetBranches(), '', 'stopped: nothing pushed');
      assert.equal(ws(id).state, 'local_committed');
      assert.equal(audits('git.publish_permit_issued', id).length, 0);
      await f.startAgent('d');
      restarted = true;
      await published(id, sid);
      assert.equal(audits('git.publish_permit_issued', id).length, 1, 'a new permit after the start');
    } finally {
      if (!restarted) await f.startAgent('d'); // keep the next test independent of a failure here
    }
  });

  it('an agent restart while D23 stays closed keeps waiting without a push; once D23 holds it publishes with a new permit', async () => {
    const before = fleetBranches();
    const { id, sid } = await waiting('r.txt');
    await f.restartAgent('d');
    assert.equal(stateEvents(sid).find((e) => e.state === 'paused')?.reason, 'recovery', 'paused by the restart, not cancelled');
    const denials = audits('git.publish_permit_denied', id).length;
    await until(async () => audits('git.publish_permit_denied', id).length > denials, 'asks again after the restart');
    assert.equal((await task(id)).waitReason, CLOSED);
    assert.equal(fleetBranches(), before, 'restarted, D23 closed: nothing pushed');
    assert.deepEqual([ws(id).state, ws(id).session_id], ['local_committed', sid], 'the same attempt resumes');
    assert.equal(audits('git.publish_permit_issued', id).length, 0);
    verdict = async () => null;
    const done = await published(id, sid);
    assert.match(fleetBranches(), new RegExp(`refs/heads/${done.git.branch}`));
    assert.equal(audits('git.publish_permit_issued', id).length, 1);
  });
  /** Failure cleanup: stop the current agent if it still runs, then start a fresh one. */
  const freshAgent = async () => {
    const a = f.agents.get('d') as any;
    if (a?.running) await a.stop();
    await f.startAgent('d');
  };
  /** Read the durable agent's own state file (the agent is stopped, so the store is closed). */
  const stored = (sid: string) => {
    const st = new AgentStore(f.stateDir('d'));
    try { return st.loadSessions().find((x) => x.id === sid); } finally { st.close(); }
  };
  /** A D23 check the test controls: pending until released, like a GitHub call that takes its full 45 s. */
  const slowCheck = () => {
    let release!: (v: string | null) => void;
    let entered = 0;
    verdict = () => { entered++; return new Promise<string | null>((r) => { release = r; }); };
    return { entered: () => entered, release: (v: string | null) => release(v) };
  };

  it('R6: a stop during a slow live D23 check ends it at once and stores paused(recovery) before closing; nothing pushes', async () => {
    const check = slowCheck();
    const t = await f.owner.call<any>('task_create', { jobId: job, title: 'pub', kind: 'execution', spec: { prompt: 'write slow.txt\n<<<\nslow\n>>>\n' }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id);
    f.hub.schedule();
    await until(async () => check.entered() > 0, 'the Hub is inside the live D23 check');
    const sid = ws(t.id).session_id as string;
    const before = fleetBranches();
    const t0 = Date.now();
    await f.agents.get('d')!.stop();
    let started = false;
    try {
      assert.ok(Date.now() - t0 < 3_000, `stop waited ${Date.now() - t0} ms for the D23 check`);
      const local = stored(sid);
      assert.deepEqual([local?.state, local?.pauseReason], ['paused', 'recovery'], 'the pause is in the state file');
      assert.ok(local?.checkpoint, 'with its checkpoint');
      assert.equal(stateEvents(sid).filter((e) => e.state === 'paused').at(-1)?.reason, 'recovery', 'and reached the Hub before stop returned');
      check.release(null); // GitHub answers late, D23 holds: the Hub issues a permit nobody holds any more
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(fleetBranches(), before, 'stopped: nothing pushed');
      assert.equal(ws(t.id).state, 'local_committed');
      verdict = async () => null;
      await f.startAgent('d');
      started = true;
      await published(t.id, sid);
    } finally {
      if (!started) { verdict = async () => null; await freshAgent(); }
    }
  });

  it('R6: a D23 check that errors, then a stop: paused(recovery) is stored, no push; after restart it publishes', async () => {
    verdict = async () => { throw new Error('github 502'); };
    const t = await f.owner.call<any>('task_create', { jobId: job, title: 'pub', kind: 'execution', spec: { prompt: 'write err.txt\n<<<\nerr\n>>>\n' }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
    f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id);
    f.hub.schedule();
    await until(async () => /verification error/.test((await task(t.id)).waitReason ?? ''), 'denied: verification error');
    const sid = ws(t.id).session_id as string;
    const before = fleetBranches();
    await f.agents.get('d')!.stop();
    let started = false;
    try {
      assert.deepEqual([stored(sid)?.state, stored(sid)?.pauseReason], ['paused', 'recovery']);
      assert.equal(fleetBranches(), before, 'nothing pushed');
      assert.equal(audits('git.publish_permit_issued', t.id).length, 0);
      verdict = async () => null;
      await f.startAgent('d');
      started = true;
      await published(t.id, sid);
      assert.equal(audits('git.publish_permit_issued', t.id).length, 1);
    } finally {
      if (!started) { verdict = async () => null; await freshAgent(); }
    }
  });

  it('R6: a session that misses the stop deadline is stored as paused(recovery) by stop() and its late outcome is ignored', async () => {
    const opts = f.agentOptions.get('d')!;
    opts.stopWaitMs = 300;
    await f.restartAgent('d');
    let started = false;
    try {
      verdict = async () => null;
      // A long step the driver cannot interrupt: the session is still running when the deadline passes.
      const t = await f.owner.call<any>('task_create', { jobId: job, title: 'pub', kind: 'execution', spec: { prompt: 'write late.txt\n<<<\nlate\n>>>\nrun python3 -c "import time; time.sleep(5)"\n' }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
      f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id);
      f.hub.schedule();
      await until(async () => (await task(t.id)).status === 'running' && ws(t.id).session_id, 'running');
      const sid = ws(t.id).session_id as string;
      await until(async () => f.hub.store.get<any>(`SELECT 1 AS x FROM events WHERE session_id = ? AND type = 'progress' AND data LIKE '%write late.txt%'`, sid), 'inside the long step');
      const before = fleetBranches();
      const t0 = Date.now();
      await f.agents.get('d')!.stop();
      const took = Date.now() - t0;
      assert.ok(took < 2_500, `stop is bounded by stopWaitMs, not the 5 s step (took ${took} ms)`);
      assert.deepEqual([stored(sid)?.state, stored(sid)?.pauseReason], ['paused', 'recovery'], 'stored as paused by stop() itself');
      assert.deepEqual(stored(sid)?.checkpoint, { turn: 1, done: 1 }, 'the checkpoint from before the long step (a normal finish would store a later one)');
      const n = stateEvents(sid).length;
      await new Promise((r) => setTimeout(r, 5_500)); // the step ends and the driver reports late
      assert.equal(stateEvents(sid).length, n, 'the late outcome is ignored');
      assert.deepEqual([stored(sid)?.state, stored(sid)?.pauseReason], ['paused', 'recovery']);
      assert.equal(fleetBranches(), before, 'nothing pushed after the stop');
      delete opts.stopWaitMs;
      await f.startAgent('d');
      started = true;
      await published(t.id, sid);
    } finally {
      delete opts.stopWaitMs;
      if (!started) await freshAgent();
    }
  });
  it('R6: a stop whose deadline passes during a Git commit waits the commit out, so its claim is kept and the resume publishes', async () => {
    const opts = f.agentOptions.get('d')!;
    opts.stopWaitMs = 300;
    await f.restartAgent('d');
    let started = false;
    try {
      verdict = async () => CLOSED; // no push before the stop either way
      const agent = f.agents.get('d')! as any;
      const engine = agent.gitEngine();
      const real = engine.afterTurn.bind(engine);
      let inCommit = false;
      engine.afterTurn = async (...a: unknown[]) => { inCommit = true; await new Promise((r) => setTimeout(r, 1_500)); return real(...a); };
      const t = await f.owner.call<any>('task_create', { jobId: job, title: 'pub', kind: 'execution', spec: { prompt: 'write commit.txt\n<<<\nc\n>>>\n' }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
      f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id);
      f.hub.schedule();
      await until(async () => inCommit, 'inside the commit');
      const sid = ws(t.id).session_id as string;
      const t0 = Date.now();
      await agent.stop();
      assert.ok(Date.now() - t0 >= 1_000, `the commit was waited out past stopWaitMs (took ${Date.now() - t0} ms)`);
      assert.equal(ws(t.id).state, 'local_committed', 'the commit claim reached the Hub');
      assert.equal(stored(sid)?.state, 'paused');
      delete opts.stopWaitMs;
      verdict = async () => null;
      await f.startAgent('d');
      started = true;
      await published(t.id, sid);
    } finally {
      delete opts.stopWaitMs;
      verdict = async () => null;
      if (!started) await freshAgent();
    }
  });
  it('R6: a stop during prepare keeps the workspace claim and never starts the AI; a stop during a push still delivers its claim', async () => {
    const opts = f.agentOptions.get('d')!;
    opts.stopWaitMs = 300; // prepare (800 ms) outlasts the deadline: it must be waited out anyway
    await f.restartAgent('d');
    delete opts.stopWaitMs; // the next agent (started below) uses the default
    const agent = f.agents.get('d')! as any;
    const driver = opts.drivers['script-runner']! as any;
    const realRun = driver.run.bind(driver);
    const ran: string[] = [];
    driver.run = (ctx: any) => { ran.push(ctx.sessionId); return realRun(ctx); };
    const engine = agent.gitEngine();
    const realPrepare = engine.prepare.bind(engine);
    let inPrepare = false;
    engine.prepare = async (...a: unknown[]) => { inPrepare = true; await new Promise((r) => setTimeout(r, 800)); return realPrepare(...a); };
    let started = false;
    try {
      const t = await f.owner.call<any>('task_create', { jobId: job, title: 'pub', kind: 'execution', spec: { prompt: 'write prep.txt\n<<<\np\n>>>\n' }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
      f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id);
      f.hub.schedule();
      await until(async () => inPrepare, 'inside prepare');
      const sid = ws(t.id).session_id as string;
      await agent.stop();
      assert.equal(ws(t.id).state, 'workspace_ready', 'the workspace claim reached the Hub');
      assert.ok(!ran.includes(sid), 'the AI (driver) was never started');
      assert.equal(stored(sid)?.state, 'paused');
      await f.startAgent('d');
      started = true;
      await published(t.id, sid);
      assert.ok(ran.includes(sid), 'the resumed attempt ran the driver');
    } finally {
      driver.run = realRun;
      if (!started) await freshAgent();
    }
    // A push in flight when stop() comes, past the deadline: the push and its claim are waited out.
    opts.stopWaitMs = 300;
    await f.restartAgent('d');
    delete opts.stopWaitMs;
    const a2 = f.agents.get('d')! as any;
    const e2 = a2.gitEngine();
    const realPublish = e2.publish.bind(e2);
    let inPush = false;
    e2.publish = async (...a: unknown[]) => { inPush = true; await new Promise((r) => setTimeout(r, 800)); return realPublish(...a); };
    // The claim answer is slow too: it must be waited for even though the deadline has long passed.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: any, init?: any) => {
      if (String(input).endsWith('/claim')) await new Promise((r) => setTimeout(r, 500));
      return realFetch(input, init);
    }) as typeof fetch;
    started = false;
    try {
      const t = await f.owner.call<any>('task_create', { jobId: job, title: 'pub', kind: 'execution', spec: { prompt: 'write push.txt\n<<<\nq\n>>>\n' }, git: { repo: APP, baseRef: 'main', publish: 'branch' } });
      f.hub.store.run('UPDATE git_workspaces SET base_sha = ? WHERE task_id = ?', seed, t.id);
      f.hub.schedule();
      await until(async () => inPush, 'inside the push');
      const sid = ws(t.id).session_id as string;
      await a2.stop();
      assert.equal(ws(t.id).state, 'publish_claimed', 'the claim after the push was delivered before exit');
      assert.equal(pushClaims(sid), 1);
      globalThis.fetch = realFetch;
      await f.startAgent('d');
      started = true;
    } finally {
      globalThis.fetch = realFetch;
      if (!started) await freshAgent();
    }
  });
});
