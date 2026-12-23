import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { checkCredentialFile } from './agent/git/credential.ts';
import { checkAiLauncher, type LocalPolicy } from './agent/policy.ts';
import { doctor, type Check, type Level } from './hub/doctor.ts';
import { ATTESTATION_FILE, readAttestations } from './hub/github/attestation.ts';
import { githubConfigFromEnv } from './hub/github/keyfile.ts';
import { normalizeRepo, type RepoId } from './shared/git.ts';

/**
 * DF-2: one offline preflight for dogfooding on a repo (`npm run dogfood:check`). Covers the Hub
 * (from the environment, like `hub doctor`) and one node (its agent config). It makes no network
 * call, creates or changes nothing, and never puts a secret value into a finding.
 */

export interface DogfoodInput {
  env: Record<string, string | undefined>;
  /** Parsed agent config JSON; undefined when it was not given, is missing or does not parse. */
  agentConfig?: unknown;
  repo: string;
  tailscale?: string | null;
}

const check = (level: Level, name: string, detail: string): Check => ({ level, check: name, detail });
const expand = (p: string) => (p.startsWith('~/') ? path.join(homedir(), p.slice(2)) : p);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function dogfoodChecks(input: DogfoodInput): Check[] {
  const repo = normalizeRepo(input.repo);
  if (!repo) return [check('crit', 'repo', 'the repo must be github.com/<owner>/<name>')];
  return [
    ...doctor({ env: input.env, tailscale: input.tailscale }),
    ...githubChecks(input.env),
    attestationCheck(input.env, repo),
    ...nodeChecks(input.agentConfig, repo),
  ];
}

function githubChecks(env: DogfoodInput['env']): Check[] {
  try {
    if (githubConfigFromEnv(env)) return [];
  } catch {
    return []; // a partial or invalid configuration is already a crit of `doctor`
  }
  return [check('crit', 'github integration', 'off: Git tasks cannot resolve base_sha without it; set FLEET_GITHUB_APP_KEY_FILE, FLEET_GITHUB_APP_ID and FLEET_GITHUB_INSTALLATION_ID')];
}

function attestationCheck(env: DogfoodInput['env'], repo: RepoId): Check {
  const name = 'repo attestation';
  const hint = `run: npm run hub -- attest-ruleset --repo ${repo} --ruleset <id> (then confirm with --confirm-no-bypass --updated-at <value>)`;
  try {
    const mine = readAttestations(path.join(path.resolve(env.FLEET_DATA_DIR ?? '.fleet'), ATTESTATION_FILE))
      .filter((a) => normalizeRepo(a.repo) === repo);
    if (!mine.length) return check('crit', name, `no ruleset attestation for ${repo}; ${hint}`);
    return check('ok', name, `${repo}: ${mine.map((a) => `ruleset ${a.rulesetId} attested at ${a.attestedAt}`).join(', ')}`);
  } catch (err) {
    return check('crit', name, `${(err as Error).message}; ${hint}`);
  }
}

function nodeChecks(config: unknown, repo: RepoId): Check[] {
  if (!isObject(config) || !isObject(config.policy)) {
    return [check('crit', 'agent config', 'missing, not valid JSON, or without a policy object; pass --agent-config <path>')];
  }
  const policy = config.policy;
  const git = isObject(policy.git) ? policy.git : {};
  const out: Check[] = [];

  const entry = list(git.repos).filter(isObject).find((r) => normalizeRepo(r.repo) === repo);
  if (!entry) out.push(check('crit', 'node repo', `policy.git.repos does not list ${repo}`));
  else if (entry.access !== 'push-fleet') out.push(check('crit', 'node repo', `${repo} must have access "push-fleet" in policy.git.repos`));
  else out.push(check('ok', 'node repo', `${repo} (push-fleet)`));
  // The override URL may embed something private: never echo it.
  if (entry?.remote !== undefined) out.push(check('warn', 'node remote', `${repo} has a remote override; Git does not use the default GitHub URL`));

  // Not expanded: the agent uses this path as written, so `~/` must fail here too.
  const credential = git.credentialFile;
  if (typeof credential !== 'string') out.push(check('crit', 'git credential', 'policy.git.credentialFile is not set'));
  else {
    try {
      checkCredentialFile(credential);
      out.push(check('ok', 'git credential', `${credential} (private, one token)`));
    } catch (err) {
      out.push(check('crit', 'git credential', (err as Error).message));
    }
  }

  out.push(list(policy.agents).includes('claude-code')
    ? check('ok', 'node agents', 'claude-code allowed')
    : check('crit', 'node agents', 'policy.agents must include "claude-code"'));
  out.push(isolationCheck(policy.aiLauncher as LocalPolicy['aiLauncher'], policy.aiIsolation));

  const roots = list(policy.workspaceRoots);
  if (!roots.length) out.push(check('crit', 'workspace root', 'policy.workspaceRoots is empty'));
  for (const raw of roots) {
    const root = typeof raw === 'string' ? expand(raw) : '';
    const found = root !== '' && existsSync(root) && statSync(root).isDirectory();
    out.push(check(found ? 'ok' : 'crit', 'workspace root', found ? root : `${root || '(not a string)'} is not an existing directory`));
  }

  const tokenFile = typeof config.tokenFile === 'string' ? expand(config.tokenFile) : '';
  if (tokenFile && existsSync(tokenFile)) out.push(check('ok', 'enrollment', `node token file ${tokenFile} exists`));
  else if (tokenFile && typeof config.enrollCode === 'string' && config.enrollCode) out.push(check('ok', 'enrollment', 'enrollCode set; the node enrolls on first start'));
  else out.push(check('crit', 'enrollment', 'not enrolled: tokenFile must exist, or set enrollCode'));
  return out;
}

/**
 * The agent itself refuses to start without a launcher and uidProbe here (verifyAiIsolation, TG17),
 * unless the owner waived it (`aiIsolation: 'owner-waived'`, DF-8): then it starts, with a warning.
 */
function isolationCheck(launcher: LocalPolicy['aiLauncher'], waiver: unknown): Check {
  const name = 'ai isolation';
  const refusal = 'the agent currently refuses to start with a Git credential and claude-code';
  if (waiver !== undefined && waiver !== 'owner-waived') return check('crit', name, `policy.aiIsolation must be "owner-waived" when set (the agent refuses to start)`);
  try {
    if (!checkAiLauncher(launcher)) {
      if (waiver === 'owner-waived') return check('warn', name, 'aiIsolation: owner-waived (D19 waiver, DF-8): AI CLIs run as the agent\'s own OS user and can read the node\'s Git credential');
      return check('crit', name, `no aiLauncher: ${refusal} (D19/TG17); set up the fleet-ai user (DG-B2, runbook-macos-isolation.md), or set aiIsolation: "owner-waived"`);
    }
  } catch (err) {
    return check('crit', name, (err as Error).message);
  }
  if (!launcher!.uidProbe) return check('crit', name, `aiLauncher has no uidProbe (${refusal} without it)`);
  return check('ok', name, 'AI runs as a separate OS user (DG-B2)');
}
