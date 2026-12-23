// Agent evals for Vite+: give a coding agent a real project and a user-style
// prompt, then grade what it changed.
//
//   pnpm eval                                  every case, both variants, Claude Haiku
//   pnpm eval migrate-vite-oxlint-oxfmt --variant manual --runs 3
//   pnpm eval --model claude-opus-5-5          compare with a frontier model
//   pnpm eval --vite-plus npm                  use the published vite-plus, not the checkout
//   pnpm eval --reference                      grade `vp migrate` instead of an agent (no API calls)
//   pnpm eval --dry                            set up each case and check its baseline only
//
// See evals/README.md for the design.

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk';

import type { JsonValue } from '../packages/cli/src/utils/json-value.ts';
import { parseJsonObject } from '../packages/cli/src/utils/json-value.ts';
import type { AgentRunResult } from './lib/agent.ts';
import { runAgent } from './lib/agent.ts';
import type { GatewayCredential } from './lib/gateway.ts';
import { startGateway } from './lib/gateway.ts';
import type { CheckResult } from './lib/grade.ts';
import { grade } from './lib/grade.ts';
import type { IsolationPolicy } from './lib/isolation.ts';
import { assertIsolationSupported, seatbeltProfile } from './lib/isolation.ts';
import { killProcessesUnder, killTrackedProcessGroups, runCommand } from './lib/process.ts';
import type { LocalRegistry } from './lib/registry.ts';
import { packCheckout, startLocalRegistry } from './lib/registry.ts';
import type { Sandbox } from './lib/sandbox.ts';
import { createSandbox } from './lib/sandbox.ts';

const EVALS_DIR = import.meta.dirname;
const REPO_ROOT = path.dirname(EVALS_DIR);
const CASES_DIR = path.join(EVALS_DIR, 'cases');
const TARBALL_DIR = path.join(EVALS_DIR, '.tarballs');
const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

const VARIANTS = {
  tool: {
    blockMigrate: false,
    description: 'the agent may run any local command, including `vp migrate`',
  },
  manual: {
    blockMigrate: true,
    description: '`vp migrate` is blocked; the agent edits the configuration itself',
  },
} as const;
type VariantName = keyof typeof VARIANTS;
type TrialVariant = VariantName | 'reference' | 'dry';

function isVariantName(name: string): name is VariantName {
  return Object.hasOwn(VARIANTS, name);
}

const EFFORT_LEVELS: ReadonlyArray<EffortLevel> = ['low', 'medium', 'high', 'xhigh', 'max'];
const CREDENTIAL_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'];

function isEffortLevel(value: string): value is EffortLevel {
  return EFFORT_LEVELS.some((level) => level === value);
}

interface CaseConfig {
  description: string;
  baseline: Array<Array<string>>;
  timeoutMinutes: number;
  /** Whether plain `vp migrate --no-interactive` is expected to pass this case (default: true). */
  reference: boolean;
}

function isStringArray(value: JsonValue | undefined): value is Array<string> {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function parseCaseConfig(text: string, source: string): CaseConfig {
  const value = parseJsonObject(text, source);
  const { description, baseline, timeoutMinutes, reference } = value;
  if (
    typeof description !== 'string' ||
    !Array.isArray(baseline) ||
    !baseline.every(isStringArray) ||
    typeof timeoutMinutes !== 'number' ||
    timeoutMinutes <= 0 ||
    (reference !== undefined && typeof reference !== 'boolean')
  ) {
    throw new TypeError(
      `${source} needs a "description" string, a "baseline" list of commands, a positive "timeoutMinutes", and an optional boolean "reference"`,
    );
  }
  return { description, baseline, timeoutMinutes, reference: reference ?? true };
}

interface EvalCase {
  name: string;
  dir: string;
  prompt: string;
  config: CaseConfig;
}

interface TrialResult {
  case: string;
  variant: string;
  run: number;
  model: string;
  passed: boolean;
  /** The trial says nothing about the model: the agent or the setup broke. */
  invalid?: boolean;
  checks: Array<CheckResult>;
  agent?: AgentRunResult;
  /** PIDs of processes the agent left running, killed before grading. */
  strayProcesses?: Array<number>;
  vitePlusVersion?: string;
  error?: string;
  project?: string;
  resultsDir: string;
}

const HELP = `Usage: pnpm eval [case...] [options]

Options:
  --variant <name>     tool or manual; repeat for both (default: both)
  --runs <n>           trials per case and variant (default: 1)
  --concurrency <n>    trials to run in parallel (default: 1)
  --model <id>         model under test (default: claude-haiku-5-5)
  --effort <level>     low, medium, high, xhigh, or max (default: the model default)
  --max-turns <n>      agent turn limit (default: 80)
  --vite-plus <src>    local: pack the checkout build (default; run \`pnpm build\` first)
                       npm: use the published vite-plus
  --skip-pack          reuse evals/.tarballs from the last local run
  --pack-only          pack the checkout into evals/.tarballs and exit
  --reference          run \`vp migrate --no-interactive\` instead of an agent
  --dry                set up each case and check its baseline only
  --keep               keep the sandbox directories for inspection
  --list               list the cases and exit

Credentials: set ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN) in the
environment or in evals/.env.local. The agent never sees them: it talks to a
local gateway that adds them. ANTHROPIC_BASE_URL, when set, is where the
gateway forwards to.`;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function positiveInt(value: string, flag: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    fail(`${flag} must be a positive integer`);
  }
  return parsed;
}

function listCases(): Array<string> {
  return readdirSync(CASES_DIR, { withFileTypes: true })
    .flatMap((entry) => (entry.isDirectory() ? [entry.name] : []))
    .toSorted();
}

function loadCase(name: string): EvalCase {
  const dir = path.join(CASES_DIR, name);
  for (const file of ['PROMPT.md', 'EVAL.ts', 'case.json', 'fixture/package.json']) {
    if (!existsSync(path.join(dir, file))) {
      fail(`Case "${name}" is missing ${file} (in ${dir})`);
    }
  }
  return {
    name,
    dir,
    prompt: readFileSync(path.join(dir, 'PROMPT.md'), 'utf8').trim(),
    config: parseCaseConfig(
      readFileSync(path.join(dir, 'case.json'), 'utf8'),
      path.join(dir, 'case.json'),
    ),
  };
}

function realpathOrSelf(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    variant: { type: 'string', multiple: true },
    runs: { type: 'string', default: '1' },
    concurrency: { type: 'string', default: '1' },
    model: { type: 'string', default: 'claude-haiku-5-5' },
    effort: { type: 'string' },
    'max-turns': { type: 'string', default: '80' },
    'vite-plus': { type: 'string', default: 'local' },
    'skip-pack': { type: 'boolean', default: false },
    'pack-only': { type: 'boolean', default: false },
    reference: { type: 'boolean', default: false },
    dry: { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
    list: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

if (values.help) {
  console.log(HELP);
  process.exit(0);
}

const caseNames = positionals.length > 0 ? positionals : listCases();
const cases = caseNames.map(loadCase);
if (values.list) {
  for (const evalCase of cases) {
    console.log(`${evalCase.name}  ${evalCase.config.description}`);
  }
  process.exit(0);
}

const variantNames = (values.variant ?? Object.keys(VARIANTS)).map((name) => {
  if (!isVariantName(name)) {
    fail(`Unknown variant "${name}". Use one of: ${Object.keys(VARIANTS).join(', ')}`);
  }
  return name;
});
const runs = positiveInt(values.runs, '--runs');
const concurrency = positiveInt(values.concurrency, '--concurrency');
const maxTurns = positiveInt(values['max-turns'], '--max-turns');
const effortValue = values.effort;
if (effortValue !== undefined && !isEffortLevel(effortValue)) {
  fail(`--effort must be one of: ${EFFORT_LEVELS.join(', ')}`);
}
const effort = effortValue;
const vitePlusSource = values['vite-plus'];
if (vitePlusSource !== 'local' && vitePlusSource !== 'npm') {
  fail('--vite-plus must be "local" or "npm"');
}
if (values['pack-only']) {
  if (vitePlusSource !== 'local') {
    fail('--pack-only requires --vite-plus local');
  }
  await packCheckout(REPO_ROOT, TARBALL_DIR, values['skip-pack']);
  console.log(`Packed Vite+ packages: ${path.relative(REPO_ROOT, TARBALL_DIR)}`);
  process.exit(0);
}
const mode = values.dry ? 'dry' : values.reference ? 'reference' : 'agent';

assertIsolationSupported();

const envFile = path.join(EVALS_DIR, '.env.local');
if (existsSync(envFile)) {
  // Inherited variables win over the file.
  process.loadEnvFile(envFile);
}
const credentials: Record<string, string> = {};
for (const key of CREDENTIAL_ENV) {
  const value = process.env[key];
  if (value) {
    credentials[key] = value;
  }
}
let credential: GatewayCredential | undefined;
if (credentials.ANTHROPIC_API_KEY) {
  credential = { apiKey: credentials.ANTHROPIC_API_KEY };
} else if (credentials.ANTHROPIC_AUTH_TOKEN) {
  credential = { authToken: credentials.ANTHROPIC_AUTH_TOKEN };
}
if (mode === 'agent' && credential === undefined) {
  fail('Set ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN, in the environment or in evals/.env.local.');
}

// The agent and every command it starts cannot read, list, or write these
// roots: the developer's files, this repository with its grader and snapshot
// tests, and other temp directories. Each trial adds its own sandbox root back,
// and the Node.js installation as read-only: the grader runs it afterwards.
const systemTempDir = realpathOrSelf(tmpdir());
const hiddenRoots = [
  '/Users',
  realpathOrSelf(homedir()),
  systemTempDir,
  '/private/tmp',
  realpathOrSelf(REPO_ROOT),
];
const nodeDir = realpathOrSelf(path.dirname(path.dirname(process.execPath)));

const timestamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
const resultsRoot = path.join(EVALS_DIR, 'results', timestamp);
mkdirSync(resultsRoot, { recursive: true });

console.log(`Mode:      ${mode}${mode === 'agent' ? ` (${values.model})` : ''}`);
console.log(`Vite+:     ${vitePlusSource === 'local' ? 'checkout build' : 'published on npm'}`);
console.log(`Cases:     ${cases.map((evalCase) => evalCase.name).join(', ')}`);
if (concurrency > 1) {
  console.log(`Parallel:  ${concurrency} trials at once`);
}
if (mode === 'agent') {
  for (const name of variantNames) {
    console.log(`Variant:   ${name}: ${VARIANTS[name].description}`);
  }
}
console.log(`Results:   ${path.relative(REPO_ROOT, resultsRoot)}\n`);

// Every npm request from the sandbox goes through the local registry: the
// sandbox can only reach loopback addresses.
if (vitePlusSource === 'local') {
  await packCheckout(REPO_ROOT, TARBALL_DIR, values['skip-pack']);
}
const registry: LocalRegistry = await startLocalRegistry(
  REPO_ROOT,
  vitePlusSource === 'local' ? TARBALL_DIR : undefined,
  resultsRoot,
);
console.log(
  vitePlusSource === 'local'
    ? `Serving the checkout build at ${registry.url}\n`
    : `Forwarding npm requests through ${registry.url}\n`,
);

// Child processes run in their own process groups, so an interrupt does not
// reach them on its own.
const stopChildren = () => {
  killTrackedProcessGroups();
  registry.stop();
};
process.on('exit', stopChildren);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    stopChildren();
    process.exit(130);
  });
}

async function inSandbox(
  sandbox: Sandbox,
  profile: string,
  command: string,
  args: Array<string>,
  timeoutMs: number,
  logFile: string,
) {
  return runCommand(SANDBOX_EXEC, ['-f', profile, command, ...args], {
    cwd: sandbox.project,
    env: sandbox.env,
    timeoutMs,
    logFile,
  });
}

async function prepare(sandbox: Sandbox, evalCase: EvalCase, profile: string, logFile: string) {
  const steps: Array<Array<string>> = [
    ['git', 'init', '-q'],
    ['npm', 'install'],
    ...evalCase.config.baseline,
    ['rm', '-rf', 'dist'],
    ['git', 'add', '-A'],
    ['git', 'commit', '--no-verify', '-q', '-m', 'Before migration'],
  ];
  for (const [command, ...args] of steps) {
    const result = await inSandbox(sandbox, profile, command, args, 10 * 60_000, logFile);
    if (result.code !== 0) {
      throw new Error(`Setup step failed: ${[command, ...args].join(' ')} (see ${logFile})`);
    }
  }
  // Fail closed: the sandbox must hide the grader and the repository, write
  // nowhere outside its root (Node.js included), reach no network beyond
  // loopback, and leave host processes alone.
  const probeSuffix = path.basename(sandbox.root);
  const nodeProbe = path.join(nodeDir, `.vp-eval-write-probe-${probeSuffix}`);
  const outsideProbe = `/private/var/tmp/.vp-eval-write-probe-${probeSuffix}`;
  const probes: Array<Array<string>> = [
    ['/bin/cat', path.join(evalCase.dir, 'EVAL.ts')],
    ['/bin/ls', REPO_ROOT],
    ['/bin/ls', homedir()],
    ['/usr/bin/touch', nodeProbe],
    ['/usr/bin/touch', outsideProbe],
    ['/usr/bin/curl', '--silent', '--max-time', '10', '--output', '/dev/null', 'http://1.1.1.1/'],
    ['/bin/kill', '-0', String(process.pid)],
  ];
  for (const [command, ...args] of probes) {
    const result = await inSandbox(sandbox, profile, command, args, 60_000, logFile);
    if (result.code === 0) {
      rmSync(nodeProbe, { force: true });
      rmSync(outsideProbe, { force: true });
      throw new Error(
        `Isolation check failed: the sandbox can run ${[command, ...args].join(' ')}`,
      );
    }
  }
}

/** The installed vite-plus version, for the report. Never fails the trial. */
function installedVitePlusVersion(project: string): string | undefined {
  try {
    const manifest = path.join(project, 'node_modules', 'vite-plus', 'package.json');
    const { version } = parseJsonObject(readFileSync(manifest, 'utf8'), manifest);
    return typeof version === 'string' ? version : undefined;
  } catch {
    return undefined;
  }
}

/** Kill what the agent left running. A process that escaped its group still has its cwd here. */
async function killStrayProcesses(sandbox: Sandbox, result: TrialResult) {
  const killed = await killProcessesUnder(sandbox.root);
  if (killed.length > 0) {
    result.strayProcesses = [...(result.strayProcesses ?? []), ...killed];
  }
}

async function runTrial(
  evalCase: EvalCase,
  variant: TrialVariant,
  run: number,
): Promise<TrialResult> {
  const resultsDir = path.join(resultsRoot, variant, evalCase.name, `run-${run}`);
  mkdirSync(resultsDir, { recursive: true });
  const sandbox = createSandbox(path.join(evalCase.dir, 'fixture'), registry.env);
  const policy: IsolationPolicy = {
    hidden: hiddenRoots,
    writable: [sandbox.root],
    readOnly: [nodeDir],
  };
  // Profiles live in the results directory, which the sandbox hides.
  const commandProfile = path.join(resultsDir, 'commands.sb');
  writeFileSync(commandProfile, seatbeltProfile(policy));
  const setupLog = path.join(resultsDir, 'setup.log');
  const result: TrialResult = {
    case: evalCase.name,
    variant,
    run,
    model: mode === 'agent' ? values.model : mode,
    passed: false,
    checks: [],
    resultsDir: path.relative(REPO_ROOT, resultsDir),
    ...(values.keep && { project: sandbox.project }),
  };
  try {
    await prepare(sandbox, evalCase, commandProfile, setupLog);
    if (mode === 'dry') {
      result.passed = true;
      return result;
    }

    if (mode === 'reference') {
      const migrate = await inSandbox(
        sandbox,
        commandProfile,
        'npx',
        ['--yes', '--package=vite-plus', 'vp', 'migrate', '--no-interactive'],
        10 * 60_000,
        path.join(resultsDir, 'migrate.log'),
      );
      if (migrate.code !== 0) {
        result.error = `vp migrate exited with ${migrate.code}`;
      }
      await killStrayProcesses(sandbox, result);
      if (migrate.code !== 0) {
        result.passed = false;
        return result;
      }
    } else {
      if (!isVariantName(variant) || credential === undefined) {
        throw new Error(`No agent configuration for the ${variant} variant`);
      }
      const agent = await runAgentTrial(evalCase, variant, sandbox, policy, resultsDir, credential);
      result.agent = agent;
      await killStrayProcesses(sandbox, result);
      if (agent.status !== 'completed') {
        result.error = `agent ${agent.status}: ${agent.error ?? agent.subtype ?? ''}`.trim();
      }
      // Claude Code, the API, or the setup failed before the model could act.
      // A turn limit or timeout is still the model's outcome.
      if (agent.infra) {
        result.invalid = true;
        if (agent.stderrTail) {
          result.error += `\n${agent.stderrTail}`;
        }
        return result;
      }
    }

    result.vitePlusVersion = installedVitePlusVersion(sandbox.project);
    const diffLog = path.join(resultsDir, 'git.log');
    await inSandbox(sandbox, commandProfile, 'git', ['add', '-A'], 60_000, diffLog);
    const diff = await inSandbox(
      sandbox,
      commandProfile,
      'git',
      ['diff', '--cached', '--', '.', ':(exclude)package-lock.json'],
      60_000,
      diffLog,
    );
    writeFileSync(path.join(resultsDir, 'diff.patch'), diff.output);

    const graded = await grade({
      evalFile: path.join(evalCase.dir, 'EVAL.ts'),
      projectDir: sandbox.project,
      commandEnv: sandbox.env,
      sandboxProfile: commandProfile,
      reportPath: path.join(resultsDir, 'checks.jsonl'),
      logFile: path.join(resultsDir, 'grade.log'),
    });
    result.checks = graded.checks;
    result.passed = graded.passed;
    if (graded.infraError !== undefined) {
      // The grader could not run, so the checks say nothing about the model.
      result.invalid = true;
      result.error = [result.error, graded.infraError].filter(Boolean).join('\n');
    }
    return result;
  } catch (error) {
    result.invalid = true;
    result.error = error instanceof Error ? error.message : String(error);
    return result;
  } finally {
    // Grader leftovers and anything a failed step left behind.
    await killProcessesUnder(sandbox.root);
    writeFileSync(path.join(resultsDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
    if (!values.keep) {
      sandbox.dispose();
    }
  }
}

/**
 * Run the agent against a gateway of its own: the gateway holds the real
 * credential, allows only the model under test, and logs every request to
 * gateway.jsonl.
 */
async function runAgentTrial(
  evalCase: EvalCase,
  variant: VariantName,
  sandbox: Sandbox,
  policy: IsolationPolicy,
  resultsDir: string,
  apiCredential: GatewayCredential,
): Promise<AgentRunResult> {
  const model = values.model;
  const infraAbort = new AbortController();
  const gateway = await startGateway({
    model,
    credential: apiCredential,
    upstream: credentials.ANTHROPIC_BASE_URL,
    logFile: path.join(resultsDir, 'gateway.jsonl'),
    onAuthFailure: (status) =>
      infraAbort.abort(
        new Error(`The Anthropic API rejected the credential (HTTP ${status}). Check the API key.`),
      ),
  });
  try {
    return await runAgent({
      prompt: evalCase.prompt,
      cwd: sandbox.project,
      env: {
        ...sandbox.env,
        ANTHROPIC_BASE_URL: gateway.url,
        ANTHROPIC_API_KEY: gateway.token,
        // Claude Code's own helper calls (titles, summaries, subagents) use the
        // model under test too, so the gateway's model check lets them through.
        ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        ANTHROPIC_DEFAULT_FABLE_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: model,
        // The advisor tool asks another model on the server.
        CLAUDE_CODE_DISABLE_ADVISOR_TOOL: '1',
        CLAUDE_AGENT_SDK_CLIENT_APP: 'vite-plus-evals/0.0.0',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1',
        // Claude Code defaults to /tmp/claude-<uid>, which the sandbox hides.
        CLAUDE_CODE_TMPDIR: sandbox.env.TMPDIR,
      },
      model,
      effort,
      maxTurns,
      timeoutMs: evalCase.config.timeoutMinutes * 60_000,
      blockMigrate: VARIANTS[variant].blockMigrate,
      isolation: policy,
      profilePath: path.join(resultsDir, 'agent.sb'),
      transcriptPath: path.join(resultsDir, 'transcript.jsonl'),
      stderrPath: path.join(resultsDir, 'agent-stderr.log'),
      infraAbort: infraAbort.signal,
    });
  } finally {
    gateway.close();
  }
}

/**
 * Replace credential values in every file under `dir`. Transcripts record
 * what the agent ran and saw, and CI uploads them as artifacts.
 */
function redactCredentials(dir: string) {
  const secrets = [credentials.ANTHROPIC_API_KEY, credentials.ANTHROPIC_AUTH_TOKEN].filter(
    (value): value is string => value !== undefined && value.length >= 8,
  );
  if (secrets.length === 0 || !existsSync(dir)) {
    return;
  }
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) {
      continue;
    }
    const file = path.join(entry.parentPath, entry.name);
    const text = readFileSync(file, 'utf8');
    const redacted = secrets.reduce(
      (current, secret) => current.replaceAll(secret, '[REDACTED]'),
      text,
    );
    if (redacted !== text) {
      writeFileSync(file, redacted);
    }
  }
}

function markdownCell(text: string): string {
  return text.replaceAll('|', String.raw`\|`).replaceAll('\n', ' ');
}

/** Write a Markdown report for the GitHub Actions job summary. */
function writeStepSummary(file: string, trials: Array<TrialResult>) {
  const version = trials.find((trial) => trial.vitePlusVersion)?.vitePlusVersion;
  const lines = [
    `### Agent eval: \`${trials[0]?.model ?? mode}\`, vite-plus ${vitePlusSource}${version ? ` (${version})` : ''}`,
    '',
    '| Variant | Case | Run | Result | Checks | Turns | Cost | Time | `vp migrate` |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const trial of trials) {
    const passedChecks = trial.checks.filter((check) => check.status === 'pass').length;
    const agent = trial.agent;
    lines.push(
      `| ${[
        trial.variant,
        trial.case,
        String(trial.run),
        trial.invalid ? '⚠️ invalid' : trial.passed ? '✅ pass' : '❌ fail',
        trial.checks.length > 0 ? `${passedChecks}/${trial.checks.length}` : '',
        String(agent?.turns ?? ''),
        agent?.costUsd === undefined ? '' : `$${agent.costUsd.toFixed(4)}`,
        agent?.durationMs ? `${Math.round(agent.durationMs / 1000)}s` : '',
        agent ? String(agent.migrateCommands.length) : '',
      ].join(' | ')} |`,
    );
  }
  for (const trial of trials) {
    const failed = trial.checks.filter((check) => check.status === 'fail');
    if (!trial.error && failed.length === 0) {
      continue;
    }
    lines.push('', `**${trial.variant}/${trial.case} run-${trial.run}**`, '');
    if (trial.error) {
      lines.push(`- Error: ${markdownCell(trial.error.split('\n')[0])}`);
    }
    for (const check of failed) {
      lines.push(
        `- ✗ ${check.name}${check.error ? `: ${markdownCell(check.error.split('\n')[0])}` : ''}`,
      );
    }
  }
  appendFileSync(file, `${lines.join('\n')}\n`);
}

function formatTrial(trial: TrialResult): string {
  const mark = trial.invalid ? '!' : trial.passed ? '✓' : '✗';
  const passedChecks = trial.checks.filter((check) => check.status === 'pass').length;
  const parts = [`${mark} ${trial.variant}/${trial.case} run-${trial.run}`];
  if (trial.checks.length > 0) {
    parts.push(`${passedChecks}/${trial.checks.length} checks`);
  }
  if (trial.agent) {
    const seconds = trial.agent.durationMs ? `${Math.round(trial.agent.durationMs / 1000)}s` : '';
    const cost = trial.agent.costUsd === undefined ? '' : `$${trial.agent.costUsd.toFixed(4)}`;
    parts.push(`${trial.agent.turns ?? '?'} turns`, cost, seconds);
    if (trial.agent.migrateCommands.length > 0) {
      const blocked = trial.agent.migrateCommands.filter((entry) => entry.blocked).length;
      parts.push(`vp migrate: ${trial.agent.migrateCommands.length} run, ${blocked} blocked`);
    }
  }
  const lines = [parts.filter(Boolean).join('  ')];
  if (trial.error) {
    lines.push(...`error: ${trial.error}`.split('\n').map((line) => `    ${line}`));
  }
  for (const check of trial.checks.filter((entry) => entry.status === 'fail')) {
    lines.push(`    ✗ ${check.name}`);
    if (check.error) {
      lines.push(`      ${check.error.split('\n')[0]}`);
    }
  }
  if (trial.project) {
    lines.push(`    project: ${trial.project}`);
  }
  return lines.join('\n');
}

const trials: Array<TrialResult> = [];
try {
  const plan: Array<TrialVariant> = mode === 'agent' ? variantNames : [mode];
  const jobs: Array<{ evalCase: EvalCase; variant: TrialVariant; run: number }> = [];
  for (const evalCase of cases) {
    if (mode === 'reference' && !evalCase.config.reference) {
      if (positionals.length === 0) {
        console.log(
          `– reference/${evalCase.name}  skipped (reference: false; requires manual steps beyond vp migrate)`,
        );
        continue;
      }
      console.log(
        `! reference/${evalCase.name}  note: case.json marks reference: false (vp migrate alone is not expected to pass every check)`,
      );
    }
    for (const variant of plan) {
      for (let run = 1; run <= runs; run++) {
        jobs.push({ evalCase, variant, run });
      }
    }
  }

  const resultsByIndex = new Map<number, TrialResult>();
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, jobs.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const index = nextIndex;
      if (index >= jobs.length) {
        return;
      }
      nextIndex++;
      const { evalCase, variant, run } = jobs[index];
      console.log(`… ${variant}/${evalCase.name} run-${run}`);
      const trial = await runTrial(evalCase, variant, run);
      redactCredentials(path.join(REPO_ROOT, trial.resultsDir));
      resultsByIndex.set(index, trial);
      console.log(formatTrial(trial));
    }
  });
  await Promise.all(workers);

  for (let index = 0; index < jobs.length; index++) {
    const trial = resultsByIndex.get(index);
    if (trial) {
      trials.push(trial);
    }
  }
} finally {
  stopChildren();
}

writeFileSync(path.join(resultsRoot, 'summary.json'), `${JSON.stringify(trials, null, 2)}\n`);
redactCredentials(resultsRoot);
if (process.env.GITHUB_STEP_SUMMARY) {
  writeStepSummary(process.env.GITHUB_STEP_SUMMARY, trials);
}
const passed = trials.filter((trial) => trial.passed).length;
const invalid = trials.filter((trial) => trial.invalid).length;
const cost = trials.reduce((total, trial) => total + (trial.agent?.costUsd ?? 0), 0);
console.log(
  `\n${passed}/${trials.length} trials passed` +
    (invalid > 0 ? `, ${invalid} invalid (not graded)` : '') +
    (mode === 'agent' ? `, $${cost.toFixed(4)} total` : ''),
);
console.log(`Transcripts and diffs: ${path.relative(REPO_ROOT, resultsRoot)}`);
process.exit(passed === trials.length ? 0 : 1);
