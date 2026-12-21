import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { NodeResources, NodeTool } from '../shared/types.ts';

/** `<cmd> --version` → "3.12.16" (or null). argv only, never a shell; bounded time and output. */
export type ToolProbe = (command: string) => Promise<string | null>;

export const defaultToolProbe: ToolProbe = (command) =>
  new Promise((resolve) => {
    execFile(command, ['--version'], { timeout: 3000, maxBuffer: 64 * 1024, env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }, windowsHide: true },
      (err, stdout, stderr) => {
        if (err && !stdout && !stderr) return resolve(null);
        resolve(parseVersion(`${stdout}\n${stderr}`));
      });
  });

export function parseVersion(text: string): string | null {
  const m = text.match(/\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.]+)?/);
  return m ? m[0].slice(0, 64) : null;
}

/**
 * Only the commands this node's local policy already allows are probed — never arbitrary
 * binaries. The reported name is the command's basename (no local paths leave the node).
 */
export async function probeTools(commands: string[], probe: ToolProbe): Promise<NodeTool[]> {
  const out: NodeTool[] = [];
  for (const cmd of commands.slice(0, 50)) {
    const name = path.basename(cmd);
    if (!/^[A-Za-z0-9._+-]{1,64}$/.test(name)) continue;
    const version = await probe(cmd).catch(() => null);
    out.push({ name, version });
  }
  return out;
}

export function localResources(labels: Record<string, string> = {}): NodeResources {
  return {
    os: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    memMb: Math.round(os.totalmem() / (1024 * 1024)),
    labels: { ...labels },
  };
}
