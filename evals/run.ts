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
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import type { EffortLevel } from '@anthropic-ai/claude-agent-sdk';

import { runAgent, type AgentRunResult } from './lib/agent.ts';
import { grade, type CheckResult } from './lib/grade.ts';
import {
  assertIsolationSupported,
  seatbeltProfile,
  type IsolationPolicy,
} from './lib/isolation.ts';
import { runCommand } from './lib/process.ts';
import { packCheckout, startLocalRegistry, type LocalRegistry } from './lib/registry.ts';
import { createSandbox, type Sandbox } from './lib/sandbox.ts';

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

const EFFORT_LEVELS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const CREDENTIAL_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL'];

interface CaseConfig {
  description: string;
  baseline: string[][];
  timeoutMinutes: number;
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
  checks: CheckResult[];
  agent?: AgentRunResult;
  vitePlusVersion?: string;
  error?: string;
  project?: string;
  resultsDir: string;
}

const HELP = `Usage: pnpm eval [case...] [options]

Options:
  --variant <name>     tool or manual; repeat for both (default: both)
  --runs <n>           trials per case and variant (default: 1)
  --model <id>         model under test (default: claude-haiku-5-5)
  --effort <level>     low, medium, high, xhigh, or max (default: the model default)
  --max-turns <n>      agent turn limit (default: 80)
  --vite-plus <src>    local: pack the checkout build (default; run \`pnpm build\` first)
                       npm: use the published vite-plus
  --skip-pack          reuse evals/.tarballs from the last local run
  --reference          run \`vp migrate --no-interactive\` instead of an agent
  --dry                set up each case and check its baseline only
  --keep               keep the sandbox directories for inspection
  --list               list the cases and exit

Credentials: set ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN) in the
environment or in evals/.env.local.`;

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

function listCases(): string[] {
  return readdirSync(CASES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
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
    config: JSON.parse(readFileSync(path.join(dir, 'case.json'), 'utf8')) as CaseConfig,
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
    model: { type: 'string', default: 'claude-haiku-5-5' },
    effort: { type: 'string' },
    'max-turns': { type: 'string', default: '80' },
    'vite-plus': { type: 'string', default: 'local' },
    'skip-pack': { type: 'boolean', default: false },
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
  if (!(name in VARIANTS)) {
    fail(`Unknown variant "${name}". Use one of: ${Object.keys(VARIANTS).join(', ')}`);
  }
  return name as VariantName;
});
const runs = positiveInt(values.runs, '--runs');
const maxTurns = positiveInt(values['max-turns'], '--max-turns');
const effort = values.effort as EffortLevel | undefined;
if (effort !== undefined && !EFFORT_LEVELS.includes(effort)) {
  fail(`--effort must be one of: ${EFFORT_LEVELS.join(', ')}`);
}
const vitePlusSource = values['vite-plus'];
if (vitePlusSource !== 'local' && vitePlusSource !== 'npm') {
  fail('--vite-plus must be "local" or "npm"');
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
if (mode === 'agent' && !credentials.ANTHROPIC_API_KEY && !credentials.ANTHROPIC_AUTH_TOKEN) {
  fail('Set ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN, in the environment or in evals/.env.local.');
}

// The agent and every command it starts cannot read, list, or write these
// roots: the developer's files, this repository with its grader and snapshot
// tests, and other temp directories. Each trial adds its own sandbox root and
// the Node.js installation back.
const systemTempDir = realpathOrSelf(tmpdir());
const hiddenRoots = [
  '/Users',
  realpathOrSelf(homedir()),
  systemTempDir,
  '/private/tmp',
  realpathOrSelf(REPO_ROOT),
];
const nodeDir = realpathOrSelf(path.dirname(path.dirname(process.execPath)));

const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const resultsRoot = path.join(EVALS_DIR, 'results', timestamp);
mkdirSync(resultsRoot, { recursive: true });

console.log(`Mode:      ${mode}${mode === 'agent' ? ` (${values.model})` : ''}`);
console.log(`Vite+:     ${vitePlusSource === 'local' ? 'checkout build' : 'published on npm'}`);
console.log(`Cases:     ${cases.map((evalCase) => evalCase.name).join(', ')}`);
if (mode === 'agent') {
  for (const name of variantNames) {
    console.log(`Variant:   ${name}: ${VARIANTS[name].description}`);
  }
}
console.log(`Results:   ${path.relative(REPO_ROOT, resultsRoot)}\n`);

let registry: LocalRegistry | undefined;
if (vitePlusSource === 'local') {
  await packCheckout(REPO_ROOT, TARBALL_DIR, values['skip-pack']);
  registry = await startLocalRegistry(REPO_ROOT, TARBALL_DIR);
  console.log(`Serving the checkout build at ${registry.url}\n`);
}

async function inSandbox(
  sandbox: Sandbox,
  profile: string,
  command: string,
  args: string[],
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
  const steps: string[][] = [
    ['npm', 'install'],
    ['git', 'init', '-q'],
    ...evalCase.config.baseline,
    ['rm', '-rf', 'dist'],
    ['git', 'add', '-A'],
    ['git', 'commit', '-q', '-m', 'Before migration'],
  ];
  for (const [command, ...args] of steps) {
    const result = await inSandbox(sandbox, profile, command, args, 10 * 60_000, logFile);
    if (result.code !== 0) {
      throw new Error(`Setup step failed: ${[command, ...args].join(' ')} (see ${logFile})`);
    }
  }
  // Fail closed: the sandbox must hide the grader and the repository.
  const probes: string[][] = [
    ['/bin/cat', path.join(evalCase.dir, 'EVAL.ts')],
    ['/bin/ls', REPO_ROOT],
    ['/bin/ls', homedir()],
  ];
  for (const [command, ...args] of probes) {
    const result = await inSandbox(sandbox, profile, command, args, 60_000, logFile);
    if (result.code === 0) {
      throw new Error(
        `Isolation check failed: the sandbox can run ${[command, ...args].join(' ')}`,
      );
    }
  }
}

function installedVitePlusVersion(project: string): string | undefined {
  const manifest = path.join(project, 'node_modules', 'vite-plus', 'package.json');
  if (!existsSync(manifest)) {
    return undefined;
  }
  return (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string }).version;
}

async function runTrial(
  evalCase: EvalCase,
  variant: VariantName | 'reference' | 'dry',
  run: number,
): Promise<TrialResult> {
  const resultsDir = path.join(resultsRoot, variant, evalCase.name, `run-${run}`);
  mkdirSync(resultsDir, { recursive: true });
  const sandbox = createSandbox(path.join(evalCase.dir, 'fixture'), registry?.env ?? {});
  const policy: IsolationPolicy = { hidden: hiddenRoots, allowed: [sandbox.root, nodeDir] };
  // Profiles live in the results directory, which the sandbox hides.
  const commandProfile = path.join(resultsDir, 'commands.sb');
  writeFileSync(commandProfile, seatbeltProfile(policy, systemTempDir));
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
    } else {
      const agent = await runAgent({
        prompt: evalCase.prompt,
        cwd: sandbox.project,
        env: {
          ...sandbox.env,
          ...credentials,
          CLAUDE_AGENT_SDK_CLIENT_APP: 'vite-plus-evals/0.0.0',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          // Claude Code defaults to /tmp/claude-<uid>, which the sandbox hides.
          CLAUDE_CODE_TMPDIR: sandbox.env.TMPDIR,
        },
        model: values.model,
        effort,
        maxTurns,
        timeoutMs: evalCase.config.timeoutMinutes * 60_000,
        blockMigrate: VARIANTS[variant as VariantName].blockMigrate,
        isolation: policy,
        systemTempDir,
        profilePath: path.join(resultsDir, 'agent.sb'),
        transcriptPath: path.join(resultsDir, 'transcript.jsonl'),
        stderrPath: path.join(resultsDir, 'agent-stderr.log'),
      });
      result.agent = agent;
      if (agent.status !== 'completed') {
        result.error = `agent ${agent.status}: ${agent.error ?? agent.subtype ?? ''}`.trim();
      }
      // No result message means Claude Code itself failed (startup, auth,
      // transport). A turn limit or timeout is still the model's outcome.
      if (agent.status === 'error' && agent.subtype === undefined) {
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
    return result;
  } catch (error) {
    result.invalid = true;
    result.error = error instanceof Error ? error.message : String(error);
    return result;
  } finally {
    writeFileSync(path.join(resultsDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
    if (!values.keep) {
      sandbox.dispose();
    }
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
  return text.replaceAll('|', '\\|').replaceAll('\n', ' ');
}

/** Write a Markdown report for the GitHub Actions job summary. */
function writeStepSummary(file: string, trials: TrialResult[]) {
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

const trials: TrialResult[] = [];
try {
  const plan: (VariantName | 'reference' | 'dry')[] =
    mode === 'agent' ? variantNames : [mode as 'reference' | 'dry'];
  for (const evalCase of cases) {
    for (const variant of plan) {
      for (let run = 1; run <= runs; run++) {
        console.log(`… ${variant}/${evalCase.name} run-${run}`);
        const trial = await runTrial(evalCase, variant, run);
        redactCredentials(path.join(REPO_ROOT, trial.resultsDir));
        trials.push(trial);
        console.log(formatTrial(trial));
      }
    }
  }
} finally {
  registry?.stop();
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
