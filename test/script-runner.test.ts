import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ScriptRunnerDriver, parseScript, splitArgs } from '../src/agent/drivers/script-runner.ts';
import type { ArtifactReport, DriverContext } from '../src/agent/driver.ts';

// REAL-PROCESS tests: the driver spawns the real `python3` on this machine. No AI, no network.
const HELLO = 'write hello.py\n<<<\nprint("Hello, World!")\n>>>\nrun python3 hello.py\n';

function ctxFor(script: string, opts: { workspace?: string; checkpoint?: unknown; stop?: () => 'pause' | 'cancel' | null } = {}) {
  const workspace = opts.workspace ?? path.join(mkdtempSync(path.join(tmpdir(), 'fleet-sr-')), 'ws');
  const seen = { progress: [] as { text: string; data?: Record<string, unknown> }[], artifacts: [] as ArtifactReport[], checkpoints: [] as unknown[] };
  const ctx: DriverContext = {
    sessionId: 's1', mode: 'node_subscription', spec: { agent: 'script-runner', workspace, prompt: script }, checkpoint: opts.checkpoint,
    access: { baseUrl: '', headers: {}, env: {}, viaHub: false }, fetch,
    progress: (text, data) => seen.progress.push({ text, data }), usage: () => {}, artifact: (a) => seen.artifacts.push(a),
    saveCheckpoint: (cp) => seen.checkpoints.push(cp), stopRequested: opts.stop ?? (() => null), pauseReason: () => 'user',
  };
  return { ctx, seen, workspace };
}
const driver = (o: Partial<ConstructorParameters<typeof ScriptRunnerDriver>[0]> = {}) => new ScriptRunnerDriver({ allowedCommands: ['python3'], ...o });

describe('script-runner: parsing (no processes)', () => {
  it('parses write blocks and run lines; rejects prose (it is not an AI)', () => {
    assert.deepEqual(parseScript(HELLO), [
      { kind: 'write', path: 'hello.py', content: 'print("Hello, World!")\n' },
      { kind: 'run', argv: ['python3', 'hello.py'] },
    ]);
    assert.throws(() => parseScript('Please write a hello world program'), /not an AI/);
    assert.throws(() => parseScript('write a.py\nprint(1)'), /expected "<<<"/);
    assert.throws(() => parseScript('write a.py\n<<<\nprint(1)\n'), /missing ">>>"/);
    assert.deepEqual(splitArgs(`python3 greet.py --name "AI Fleet" 'x y'`), ['python3', 'greet.py', '--name', 'AI Fleet', 'x y']);
  });
});

describe('script-runner: real python3 execution', () => {
  it('writes the file, runs python3, streams output and reports generated files with sha256', async () => {
    const { ctx, seen, workspace } = ctxFor(HELLO);
    const out = await driver().run(ctx);
    assert.equal(out.kind, 'completed');
    assert.match(out.kind === 'completed' ? out.summary : '', /Hello, World!/);
    assert.ok(seen.progress.some((p) => p.data?.action === 'output' && p.text === 'Hello, World!'));
    const art = seen.artifacts.find((a) => a.path === 'hello.py')!;
    const onDisk = readFileSync(path.join(workspace, 'hello.py'));
    assert.equal(art.sha256, createHash('sha256').update(onDisk).digest('hex'));
    assert.equal(Buffer.from(art.content!, 'base64').toString(), 'print("Hello, World!")\n');
    assert.deepEqual(seen.checkpoints.at(-1), { turn: 2, done: 0 });
  });

  it('a follow-up turn runs in the same workspace and reports only new/changed files', async () => {
    const first = ctxFor(HELLO);
    await driver().run(first.ctx);
    const follow = ctxFor('', { workspace: first.workspace, checkpoint: { turn: 2, done: 0 } });
    follow.ctx.input = 'write greet.py\n<<<\nimport sys\nopen("output.txt","w").write("Hello, " + sys.argv[1] + "\\n")\nprint("wrote output.txt")\n>>>\nrun python3 greet.py "AI Fleet"\n';
    const out = await driver().run(follow.ctx);
    assert.equal(out.kind, 'completed');
    assert.deepEqual(follow.seen.artifacts.map((a) => a.path).sort(), ['greet.py', 'output.txt']);
    assert.equal(readFileSync(path.join(first.workspace, 'output.txt'), 'utf8'), 'Hello, AI Fleet\n');
  });

  it('refuses commands outside the local policy, before running anything', async () => {
    const { ctx } = ctxFor('run bash -c "echo pwned"');
    const out = await driver().run(ctx);
    assert.equal(out.kind, 'failed');
    assert.match(out.kind === 'failed' ? out.error : '', /command not allowed by local policy: bash/);
    const abs = await driver().run(ctxFor('run /usr/bin/python3 -V').ctx);
    assert.match(abs.kind === 'failed' ? abs.error : '', /not allowed/);
  });

  it('confines files to the workspace: no .., no absolute paths, no symlinks', async () => {
    for (const p of ['../escape.py', '/tmp/abs.py', 'a/../../x.py']) {
      const out = await driver().run(ctxFor(`write ${p}\n<<<\nx\n>>>\n`).ctx);
      assert.equal(out.kind, 'failed', p);
    }
    const { ctx, workspace } = ctxFor('write link/evil.py\n<<<\nx\n>>>\n');
    await import('node:fs/promises').then((fs) => fs.mkdir(workspace, { recursive: true }));
    symlinkSync(tmpdir(), path.join(workspace, 'link'));
    const out = await driver().run(ctx);
    assert.match(out.kind === 'failed' ? out.error : '', /symlinks are not allowed/);
    assert.ok(!existsSync(path.join(tmpdir(), 'evil.py')));
  });

  it('kills runs that exceed the timeout and caps output', async () => {
    const slow = await driver({ runTimeoutMs: 400 }).run(ctxFor('run python3 -c "import time; time.sleep(5)"').ctx);
    assert.match(slow.kind === 'failed' ? slow.error : '', /timeout after 400 ms/);
    const loud = ctxFor('run python3 -c "print(\'x\' * 100000)"');
    const out = await driver({ maxOutputBytes: 1000 }).run(loud.ctx);
    assert.equal(out.kind, 'completed');
    assert.ok(loud.seen.progress.some((p) => p.text.includes('[output truncated]')));
  });

  it('children get a minimal environment: agent secrets are not inherited', async () => {
    process.env.FLEET_TEST_SECRET = 'should-not-leak-123';
    process.env.ANTHROPIC_API_KEY = 'sk-should-not-leak';
    try {
      const { ctx, seen } = ctxFor('run python3 -c "import os; print(sorted(os.environ))"');
      await driver().run(ctx);
      const printed = seen.progress.filter((p) => p.data?.action === 'output').map((p) => p.text).join('');
      assert.ok(!printed.includes('FLEET_TEST_SECRET') && !printed.includes('ANTHROPIC_API_KEY'), printed);
      assert.ok(printed.includes('PATH'));
    } finally {
      delete process.env.FLEET_TEST_SECRET;
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it('resumes from a checkpoint without redoing completed actions; pauses between actions', async () => {
    const script = 'write a.py\n<<<\nprint("A")\n>>>\nrun python3 a.py\nwrite b.py\n<<<\nprint("B")\n>>>\nrun python3 b.py\n';
    let calls = 0;
    const paused = await driver().run(ctxFor(script, { stop: () => (++calls > 2 ? 'pause' : null) }).ctx);
    assert.deepEqual(paused.kind === 'paused' ? paused.checkpoint : null, { turn: 1, done: 2 });
    const resumed = ctxFor(script, { checkpoint: { turn: 1, done: 2 } });
    const out = await driver().run(resumed.ctx);
    assert.equal(out.kind, 'completed');
    const ran = resumed.seen.progress.filter((p) => p.data?.action === 'run').map((p) => p.text);
    assert.deepEqual(ran, ['run python3 b.py'], 'only the remaining actions ran');
  });
});
