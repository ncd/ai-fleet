import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { containsSecret } from '../src/agent/git/checks.ts';

// P2: service templates are well formed, use placeholders only, and hold no secret.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = ['launchd', 'systemd'].flatMap((d) => readdirSync(path.join(root, 'deploy', d)).map((f) => path.join(root, 'deploy', d, f)));
const runbook = readFileSync(path.join(root, 'docs', 'runbook-operations.md'), 'utf8');

describe('P2 service templates', () => {
  it('are well formed', () => {
    assert.equal(files.length, 4);
    for (const f of files.filter((x) => x.endsWith('.plist'))) {
      const lint = spawnSync('plutil', ['-lint', f], { encoding: 'utf8' });
      if (lint.error) assert.match(readFileSync(f, 'utf8'), /^<\?xml[\s\S]*<plist version="1\.0">[\s\S]*<\/plist>\s*$/);
      else assert.equal(lint.status, 0, lint.stdout + lint.stderr);
    }
    for (const f of files.filter((x) => x.endsWith('.service'))) {
      const s = readFileSync(f, 'utf8');
      for (const section of ['[Unit]', '[Service]', '[Install]']) assert.ok(s.includes(section), `${f} ${section}`);
      assert.match(s, /^ExecStart=__NODE__ /m);
    }
  });

  it('hold no secrets or real values, bind via a placeholder, and every placeholder is documented', () => {
    for (const f of files) {
      const s = readFileSync(f, 'utf8');
      assert.equal(containsSecret(s), false, f);
      assert.doesNotMatch(s, /(TOKEN|PASSWORD|SECRET|API_KEY)\w*\s*=|<key>[^<]*(TOKEN|PASSWORD|SECRET|API_KEY)|BEGIN [A-Z ]*KEY|0\.0\.0\.0/i, f);
      assert.doesNotMatch(s, /\/Users\/(?!fleet-node)[a-z]|I7\d+/, `${f}: no personal paths`);
      for (const p of s.match(/__[A-Z_]+__/g) ?? []) assert.ok(runbook.includes(`\`${p}\``), `${p} documented`);
    }
    assert.match(readFileSync(path.join(root, 'deploy/systemd/ai-fleet-hub.service'), 'utf8'), /ExecStartPre=.*main\.ts doctor/, 'doctor gates the Hub');
    assert.doesNotMatch(readFileSync(path.join(root, 'deploy/systemd/ai-fleet-agent.service'), 'utf8'), /^NoNewPrivileges=yes/m, 'the agent may need sudo for the AI launcher');
  });
});
