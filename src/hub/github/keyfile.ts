import { createPrivateKey } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import type { KeyProvider } from './client.ts';

/**
 * O8d-2b (DG-KEY = B): the GitHub App private key is a PEM file on the Hub host, named by
 * `FLEET_GITHUB_APP_KEY_FILE`. It never enters the database, an API, an event or a log.
 * - The file: absolute path, a regular file (no symlink), owned by the Hub's user, mode 0600/0400,
 *   at most 16 KiB, an RSA private key.
 * - Its directory: owned by the Hub's user or root, not writable by group or others (nobody else
 *   can swap the key) and closed to others.
 * - Fail closed: any problem refuses to start the integration (and the Hub); the Hub never creates a key.
 * - The provider re-checks and re-reads the file on every use, so rotation is a file swap.
 * Every error names the problem, never the content.
 */

export class AppKeyError extends Error {}

const MAX_BYTES = 16 * 1024;

function stat(file: string, what: string): Stats {
  try {
    return lstatSync(file);
  } catch {
    throw new AppKeyError(`${what} does not exist or cannot be read`);
  }
}

function lstatOrNull(file: string): Stats | null {
  try {
    return lstatSync(file);
  } catch {
    return null;
  }
}

/** Throws AppKeyError unless the key file and its directory pass every rule; returns the PEM. */
export function readAppKeyFile(file: string): string {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw new AppKeyError('FLEET_GITHUB_APP_KEY_FILE must be an absolute path');
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const dir = path.dirname(file);
  const d = stat(dir, 'the key directory');
  if (!d.isDirectory()) throw new AppKeyError('the key directory must be a real directory (not a symlink)');
  if (uid !== null && d.uid !== uid && d.uid !== 0) throw new AppKeyError("the key directory must be owned by the Hub's user or root");
  if ((d.mode & 0o022) !== 0) throw new AppKeyError('the key directory must not be writable by group or others (chmod 700)');
  if ((d.mode & 0o007) !== 0) throw new AppKeyError('the key directory must be closed to others (chmod 700)');
  // One descriptor for the checks and the read (no symlink, no swap in between).
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || (code !== 'ENOENT' && lstatOrNull(file)?.isSymbolicLink())) throw new AppKeyError('the GitHub App key file must be a regular file (not a symlink)');
    throw new AppKeyError(code === 'ENOENT' ? 'the GitHub App key file does not exist or cannot be read' : 'the GitHub App key file cannot be read');
  }
  let pem: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new AppKeyError('the GitHub App key file must be a regular file (not a symlink)');
    if (uid !== null && st.uid !== uid) throw new AppKeyError("the GitHub App key file must be owned by the Hub's user");
    if ((st.mode & 0o077) !== 0) throw new AppKeyError('the GitHub App key file must not be readable by group or others (chmod 600)');
    if (st.size === 0 || st.size > MAX_BYTES) throw new AppKeyError('the GitHub App key file is empty or too large');
    try {
      pem = readFileSync(fd, 'utf8');
    } catch {
      throw new AppKeyError('the GitHub App key file cannot be read');
    }
  } finally {
    closeSync(fd);
  }
  let type: string | undefined;
  try {
    type = createPrivateKey(pem).asymmetricKeyType;
  } catch {
    throw new AppKeyError('the GitHub App key file does not hold a private key');
  }
  if (type !== 'rsa') throw new AppKeyError('the GitHub App key must be an RSA private key');
  return pem;
}

/** A KeyProvider over the file: checked and read on every use, never cached. */
export function appKeyFileProvider(file: string): KeyProvider {
  return () => readAppKeyFile(file);
}

export interface GitHubConfig {
  keyFile: string;
  appId: string;
  installationId: string;
  baseUrl: string;
  /** Tenant to bind; null = the Hub's only tenant. */
  tenantId: string | null;
}

const isLoopback = (host: string) => {
  const h = host.replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || (isIP(h) === 4 && h.startsWith('127.'));
};

/**
 * The integration settings from the Hub's environment:
 *   FLEET_GITHUB_APP_KEY_FILE, FLEET_GITHUB_APP_ID, FLEET_GITHUB_INSTALLATION_ID (all or none),
 *   FLEET_GITHUB_API_URL (default https://api.github.com; plain http only on loopback, for tests),
 *   FLEET_GITHUB_TENANT (optional; default the only tenant).
 * Returns null when none is set (the integration stays off). Throws AppKeyError on a partial or
 * invalid configuration. Does not read the key (see readAppKeyFile).
 */
export function githubConfigFromEnv(env: Record<string, string | undefined>): GitHubConfig | null {
  const keyFile = env.FLEET_GITHUB_APP_KEY_FILE ?? '';
  const appId = env.FLEET_GITHUB_APP_ID ?? '';
  const installationId = env.FLEET_GITHUB_INSTALLATION_ID ?? '';
  if (!keyFile && !appId && !installationId) return null;
  if (!keyFile || !appId || !installationId) throw new AppKeyError('set FLEET_GITHUB_APP_KEY_FILE, FLEET_GITHUB_APP_ID and FLEET_GITHUB_INSTALLATION_ID together');
  if (!/^\d{1,20}$/.test(appId) || !/^\d{1,20}$/.test(installationId)) throw new AppKeyError('FLEET_GITHUB_APP_ID and FLEET_GITHUB_INSTALLATION_ID must be numeric');
  if (!path.isAbsolute(keyFile)) throw new AppKeyError('FLEET_GITHUB_APP_KEY_FILE must be an absolute path');
  const baseUrl = (env.FLEET_GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '');
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    throw new AppKeyError('FLEET_GITHUB_API_URL is not a URL');
  }
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) throw new AppKeyError('FLEET_GITHUB_API_URL must be a bare origin');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopback(u.hostname))) throw new AppKeyError('FLEET_GITHUB_API_URL must be https (plain http only on loopback)');
  return { keyFile, appId, installationId, baseUrl: u.origin, tenantId: env.FLEET_GITHUB_TENANT || null };
}
