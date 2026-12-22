import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bindCheck, classifyBind, doctor } from '../src/hub/doctor.ts';

// P1: hub doctor — bind safety, file permissions and risky flags, without starting or changing anything.

describe('P1 hub doctor', () => {
  it('classifies bind addresses: loopback and tailnet ok, LAN warns, any/public critical', () => {
    const cases: [string, string, string][] = [
      ['127.0.0.1', 'loopback', 'ok'], ['localhost', 'loopback', 'ok'], ['::1', 'loopback', 'ok'], ['[::1]', 'loopback', 'ok'],
      ['100.101.102.103', 'tailnet', 'ok'], ['100.64.0.1', 'tailnet', 'ok'], ['fd7a:115c:a1e0::1', 'tailnet', 'ok'],
      ['192.168.1.10', 'private', 'warn'], ['10.0.0.5', 'private', 'warn'], ['172.20.1.1', 'private', 'warn'],
      ['0.0.0.0', 'any', 'crit'], ['::', 'any', 'crit'], ['8.8.8.8', 'public', 'crit'], ['100.128.0.1', 'public', 'crit'], ['2001:db8::1', 'public', 'crit'],
      ['my-mac.local', 'hostname', 'warn'],
    ];
    for (const [host, cls, level] of cases) {
      assert.equal(classifyBind(host), cls, host);
      assert.equal(bindCheck(host).level, level, host);
    }
  });

  it('checks file permissions and flags, and reads the tailnet address', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'doctor-'));
    try {
      const data = path.join(dir, 'data');
      mkdirSync(data, { mode: 0o755 });
      chmodSync(data, 0o755);
      writeFileSync(path.join(data, 'master.key'), Buffer.alloc(32).toString('base64'), { mode: 0o644 });
      writeFileSync(path.join(data, 'hub.db'), '', { mode: 0o600 });
      const checks = doctor({ env: { FLEET_DATA_DIR: data, FLEET_NODE_TIMEOUT_MS: '400', FLEET_EXT_HUB_API: '1', FLEET_BOOTSTRAP_EMAIL: 'x' },
        tailscale: JSON.stringify({ Self: { TailscaleIPs: ['100.90.1.2', 'fd7a:115c:a1e0::2'], DNSName: 'mac.tail1234.ts.net.' } }) });
      const by = (name: string) => checks.find((c) => c.check === name)!;
      assert.equal(by('data dir').level, 'crit');
      assert.match(by('master key').detail, /644.*must be 600/);
      assert.equal(by('hub.db').level, 'ok');
      assert.equal(by('node timeout').level, 'warn');
      assert.equal(by('mode B').level, 'warn');
      assert.equal(by('bootstrap').level, 'warn');
      assert.match(by('tailnet').detail, /100\.90\.1\.2 \(mac\.tail1234\.ts\.net\).*http:\/\/mac\.tail1234\.ts\.net:7700\/app\//);
      assert.equal(by('tailnet').level, 'warn', 'bound to loopback while a tailnet exists: a hint');
      // A healthy setup.
      chmodSync(data, 0o700);
      chmodSync(path.join(data, 'master.key'), 0o600);
      const good = doctor({ env: { FLEET_DATA_DIR: data, FLEET_HUB_HOST: '100.90.1.2' } });
      assert.deepEqual(good.filter((c) => c.level !== 'ok'), []);
      writeFileSync(path.join(data, 'master.key'), 'short', { mode: 0o600 });
      assert.ok(doctor({ env: { FLEET_DATA_DIR: data } }).some((c) => c.check === 'master key' && /32 bytes/.test(c.detail)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the CLI exits 1 on a critical finding and creates nothing', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'doctor-cli-'));
    try {
      const data = path.join(dir, 'never-created');
      const run = (host: string) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/hub/main.ts', 'doctor'],
        { encoding: 'utf8', env: { PATH: process.env.PATH!, FLEET_DATA_DIR: data, FLEET_HUB_HOST: host }, timeout: 20_000 });
      const bad = run('0.0.0.0');
      assert.equal(bad.status, 1, bad.stderr);
      assert.match(bad.stdout, /\[CRIT\] bind: FLEET_HUB_HOST=0\.0\.0\.0 \(any\)/);
      const ok = run('127.0.0.1');
      assert.equal(ok.status, 0, ok.stderr);
      assert.equal(existsSync(data), false, 'doctor created nothing');
      assert.deepEqual(readdirSync(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
