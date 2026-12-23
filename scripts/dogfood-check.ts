/**
 * DF-2: `npm run dogfood:check -- [--agent-config <path>] [--repo github.com/<owner>/<name>]`.
 * Hub settings come from the environment (as for `npm run hub -- doctor`). Exit 1 on any CRIT.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { dogfoodChecks } from '../src/dogfood-check.ts';
import { formatChecks, readTailscale } from '../src/hub/doctor.ts';

let args: { 'agent-config'?: string; repo: string };
try {
  args = parseArgs({ options: { 'agent-config': { type: 'string' }, repo: { type: 'string', default: 'github.com/ncd/ai-fleet' } } }).values as typeof args;
} catch {
  console.error('usage: npm run dogfood:check -- [--agent-config <path>] [--repo github.com/<owner>/<name>]');
  process.exit(2);
}

let agentConfig: unknown;
if (args['agent-config']) {
  try {
    agentConfig = JSON.parse(readFileSync(args['agent-config'], 'utf8'));
  } catch {
    // Reported as a crit; the parse error is not printed (it can quote the file, e.g. an enroll code).
  }
}

const checks = dogfoodChecks({ env: process.env, agentConfig, repo: args.repo, tailscale: await readTailscale() });
console.log(formatChecks(checks));
process.exit(checks.some((c) => c.level === 'crit') ? 1 : 0);
