import { createWriteStream } from 'node:fs';

import type {
  EffortLevel,
  HookCallback,
  Options,
  SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { query } from '@anthropic-ai/claude-agent-sdk';

import type { IsolationPolicy } from './isolation.ts';
import { createIsolatedSpawner } from './isolation.ts';

export interface AgentRunOptions {
  prompt: string;
  cwd: string;
  /** The complete Claude Code process environment. It must not hold the real API key. */
  env: Record<string, string>;
  model: string;
  effort?: EffortLevel;
  maxTurns: number;
  timeoutMs: number;
  /** The manual variant: deny `vp migrate` and make its code unreadable. */
  blockMigrate: boolean;
  isolation: IsolationPolicy;
  profilePath: string;
  transcriptPath: string;
  stderrPath: string;
  /** Ends the run as an infrastructure failure, for example when the API rejects the key. */
  infraAbort?: AbortSignal;
}

export interface MigrateCommand {
  command: string;
  blocked: boolean;
  /** What stopped it: the Bash hook, or the sandbox (the migrator code was unreadable). */
  blockedBy?: 'hook' | 'sandbox';
}

export interface AgentRunResult {
  status: 'completed' | 'error' | 'timeout';
  /** The run says nothing about the model: Claude Code, the API, or the setup failed. */
  infra?: boolean;
  subtype?: string;
  terminalReason?: string;
  apiErrorStatus?: number;
  error?: string;
  turns?: number;
  costUsd?: number;
  durationMs?: number;
  finalText?: string;
  /** End of the Claude Code stderr, for runs that end in an error. */
  stderrTail?: string;
  migrateCommands: Array<MigrateCommand>;
}

// Shell separators and grouping characters that end one simple command.
const SHELL_BOUNDARIES = new Set([';', '&', '|', '\n', '(', ')', '`']);

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

// Prefix programs that run another command from their arguments.
const EXEC_WRAPPERS = new Set([
  'bunx',
  'command',
  'cross-env',
  'env',
  'exec',
  'nohup',
  'npx',
  'sudo',
  'timeout',
  'vpx',
  'xargs',
]);

// Options of exec wrappers that consume the following word.
const WRAPPER_VALUE_FLAGS = new Set([
  '-c',
  '--call',
  '-p',
  '--package',
  '--prefix',
  '--registry',
  '--userconfig',
  '-w',
  '--workspace',
]);

const SHELL_PROGRAMS = new Set(['bash', 'dash', 'sh', 'zsh']);

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n';
}

/**
 * Split a shell command line into simple commands of words, removing quotes and
 * backslash escapes so quoted text (`git commit -m "... vp migrate"`,
 * `grep -rn "vp migrate" docs`) never looks like a command position.
 */
function shellSegments(command: string): Array<Array<string>> {
  const segments: Array<Array<string>> = [];
  let words: Array<string> = [];
  let current = '';
  let hasWord = false;
  let quote: "'" | '"' | null = null;

  const flushWord = () => {
    if (hasWord) {
      words.push(current);
      current = '';
      hasWord = false;
    }
  };
  const flushSegment = () => {
    flushWord();
    if (words.length > 0) {
      segments.push(words);
      words = [];
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      current += command[i + 1];
      hasWord = true;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasWord = true;
      continue;
    }
    if (ch === '#' && !hasWord) {
      while (i < command.length && command[i] !== '\n') {
        i++;
      }
      flushSegment();
      continue;
    }
    if (isWhitespace(ch)) {
      if (ch === '\n') {
        flushSegment();
      } else {
        flushWord();
      }
      continue;
    }
    if (SHELL_BOUNDARIES.has(ch)) {
      flushSegment();
      continue;
    }
    current += ch;
    hasWord = true;
  }
  flushSegment();
  return segments;
}

function baseName(word: string): string {
  return word.slice(word.lastIndexOf('/') + 1);
}

function isVpProgram(word: string): boolean {
  const base = baseName(word);
  return base === 'vp' || base === 'vite-plus' || base.startsWith('vite-plus@');
}

// Return argv for direct commands and the shell source for npx/npm exec --call.
function skipCommandPrefix(words: ReadonlyArray<string>): Array<string> | string | undefined {
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (ENV_ASSIGNMENT.test(word) || word === '--') {
      i++;
      continue;
    }
    const base = baseName(word);
    if (base === 'npm' || base === 'pnpm' || base === 'bun' || base === 'yarn') {
      // Skip package-manager options before the subcommand, e.g. pnpm --filter web exec.
      i++;
      while (i < words.length && words[i].startsWith('-')) {
        const flag = words[i++];
        if (
          ['-w', '--workspace', '-C', '--prefix', '--filter', '-F', '--dir'].includes(flag) &&
          i < words.length &&
          !['exec', 'run', 'dlx', 'x'].includes(words[i])
        ) {
          i++;
        }
      }
      const subcommand = words[i];
      if (!subcommand) {
        return undefined;
      }
      // pnpm and Yarn also resolve local binaries without an explicit exec.
      if ((base === 'pnpm' || base === 'yarn') && isVpProgram(subcommand)) {
        return words.slice(i);
      }
      if (
        subcommand !== 'exec' &&
        !(base !== 'npm' && (subcommand === 'dlx' || subcommand === 'x'))
      ) {
        return undefined;
      }
      i++;
    } else if (EXEC_WRAPPERS.has(base)) {
      i++;
    } else {
      return words.slice(i);
    }

    while (i < words.length && words[i].startsWith('-') && words[i] !== '-') {
      const flag = words[i++];
      if (flag === '--') {
        break;
      }
      if (base === 'npx' || base === 'npm') {
        if (flag === '-c' || flag === '--call') {
          return words[i];
        }
        if (flag.startsWith('--call=') || flag.startsWith('-c=')) {
          return flag.slice(flag.indexOf('=') + 1);
        }
      }
      if (WRAPPER_VALUE_FLAGS.has(flag) && i < words.length) {
        i++;
      }
    }
    // `timeout [flags] DURATION command ...` consumes one duration argument.
    if (base === 'timeout') {
      i++;
    }
  }
  return undefined;
}

function isVpMigrate(args: ReadonlyArray<string>): boolean {
  // `vp [-C dir] migrate ...` runs the migrator. `vp run migrate` runs a task.
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '-C' || arg === '--cwd') {
      i++;
    } else if (!arg.startsWith('-')) {
      return arg === 'migrate';
    }
  }
  return false;
}

function matchesMigration(command: string, includeHelp: boolean, depth = 0): boolean {
  if (depth > 8) {
    return false;
  }
  const nested = (source: string | undefined) =>
    source !== undefined && matchesMigration(source, includeHelp, depth + 1);
  return shellSegments(command).some((words) => {
    const rest = skipCommandPrefix(words);
    if (typeof rest === 'string') {
      return nested(rest);
    }
    if (!rest?.length) {
      return false;
    }
    const [program, ...args] = rest;
    const base = baseName(program);
    if (SHELL_PROGRAMS.has(base)) {
      const index = args.findIndex((arg) => /^-[a-zA-Z]*c$/.test(arg));
      return index !== -1 && nested(args[index + 1]);
    }
    if (base === 'eval') {
      return nested(args.join(' '));
    }
    // Check help flags on the actual invocation, including inside shell strings.
    if (!includeHelp && (args.includes('--help') || args.includes('-h'))) {
      return false;
    }
    if (isVpProgram(program)) {
      return isVpMigrate(args);
    }
    if (base === 'node') {
      for (const [i, arg] of args.entries()) {
        if (['-e', '--eval', '-p', '--print'].includes(arg)) {
          return nested(args[i + 1]);
        }
        if (arg.startsWith('-')) {
          continue;
        }
        if (/(?:^|\/)vite-plus\/dist\/migration\/bin\.js$/.test(arg)) {
          return true;
        }
        const isVpScript = /(?:^|\/)bin\/vp(?:\.js)?$/.test(arg) || /(?:^|\/)vite-plus$/.test(arg);
        return isVpScript && isVpMigrate(args.slice(i + 1));
      }
    }
    return false;
  });
}

const MIGRATE_UNAVAILABLE =
  '`vp migrate` and other automated migration commands are not available in this task. ' +
  'Migrate the project by editing its files yourself.';

/**
 * Whether a Bash command line runs `vp migrate` (including `--help`).
 * `vp run migrate`, `npm run migrate`, and text that merely mentions `vp migrate`
 * (`grep`, `git commit -m`, `echo`) do not count. Seatbelt still blocks reading
 * `vite-plus/dist/migration/` for indirect runs.
 */
export function mentionsMigrate(command: string): boolean {
  return matchesMigration(command, true);
}

/** Whether a Bash command line runs `vp migrate` (help requests do not count). */
export function isMigrateCommand(command: string): boolean {
  return matchesMigration(command, false);
}

function bashCommand(toolInput: unknown): string | undefined {
  if (typeof toolInput === 'object' && toolInput !== null && 'command' in toolInput) {
    return typeof toolInput.command === 'string' ? toolInput.command : undefined;
  }
  return undefined;
}

// The manual agent's profile makes vite-plus/dist/migration/ unreadable, so a
// migrate run that the hook did not recognize fails with EPERM on that path.
function migratorDenied(output: string): boolean {
  return output.includes('/dist/migration/') && /EPERM|operation not permitted/i.test(output);
}

function resultError(result: SDKResultMessage): string {
  if (result.subtype === 'success') {
    return result.result || result.subtype;
  }
  return result.errors.length > 0 ? result.errors.join('\n') : result.subtype;
}

export async function runAgent(options: AgentRunOptions): Promise<AgentRunResult> {
  const migrateCommands: Array<MigrateCommand> = [];
  const watchBash: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') {
      return {};
    }
    const command = bashCommand(input.tool_input);
    if (command === undefined) {
      return {};
    }
    if (!options.blockMigrate) {
      if (isMigrateCommand(command)) {
        migrateCommands.push({ command, blocked: false });
      }
      return {};
    }
    // Manual variant: any mention is denied, even next to `--help`.
    if (!mentionsMigrate(command)) {
      return {};
    }
    migrateCommands.push({ command, blocked: true, blockedBy: 'hook' });
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: MIGRATE_UNAVAILABLE,
      },
    };
  };
  const explainDenial: HookCallback = async (input) => {
    let output: string;
    if (input.hook_event_name === 'PostToolUse') {
      output = JSON.stringify(input.tool_response) ?? '';
    } else if (input.hook_event_name === 'PostToolUseFailure') {
      output = input.error;
    } else {
      return {};
    }
    if (!migratorDenied(output)) {
      return {};
    }
    migrateCommands.push({
      command: bashCommand(input.tool_input) ?? '',
      blocked: true,
      blockedBy: 'sandbox',
    });
    return {
      hookSpecificOutput: {
        hookEventName: input.hook_event_name,
        additionalContext: `The command failed because ${MIGRATE_UNAVAILABLE}`,
      },
    };
  };

  const transcript = createWriteStream(options.transcriptPath);
  const stderr = createWriteStream(options.stderrPath);
  let stderrTail = '';
  const abortController = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abortController.abort();
  }, options.timeoutMs);
  let infraReason: string | undefined;
  const onInfraAbort = () => {
    const reason: unknown = options.infraAbort?.reason;
    infraReason = reason instanceof Error ? reason.message : String(reason);
    abortController.abort();
  };
  options.infraAbort?.addEventListener('abort', onInfraAbort, { once: true });

  const sdkOptions: Options = {
    model: options.model,
    cwd: options.cwd,
    env: options.env,
    // A plain Claude Code session: its system prompt and tools, without the
    // developer's settings, CLAUDE.md files, MCP servers, or web access.
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    tools: { type: 'preset', preset: 'claude_code' },
    // Disable web access and built-in interactive skills (such as `/init`, which
    // overrides the task with a CLAUDE.md-generation prompt).
    disallowedTools: ['WebSearch', 'WebFetch', 'Skill'],
    settingSources: [],
    strictMcpConfig: true,
    // The Seatbelt profile and the throwaway sandbox are the safety
    // boundary, so tool calls need no approval.
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    maxTurns: options.maxTurns,
    abortController,
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [watchBash] }],
      ...(options.blockMigrate && {
        PostToolUse: [{ matcher: 'Bash', hooks: [explainDenial] }],
        PostToolUseFailure: [{ matcher: 'Bash', hooks: [explainDenial] }],
      }),
    },
    spawnClaudeCodeProcess: createIsolatedSpawner({
      policy: { ...options.isolation, blockMigrator: options.blockMigrate },
      profilePath: options.profilePath,
      onStderr: (chunk) => {
        stderr.write(chunk);
        stderrTail = (stderrTail + chunk).slice(-2000);
      },
    }),
  };
  if (options.effort) {
    sdkOptions.effort = options.effort;
  }

  let result: SDKResultMessage | undefined;
  let thrown: string | undefined;
  try {
    for await (const message of query({ prompt: options.prompt, options: sdkOptions })) {
      transcript.write(`${JSON.stringify(message)}\n`);
      if (message.type === 'result') {
        result = message;
      }
    }
  } catch (error) {
    thrown = error instanceof Error ? error.message : String(error);
  } finally {
    clearTimeout(timer);
    options.infraAbort?.removeEventListener('abort', onInfraAbort);
    transcript.end();
    stderr.end();
  }

  const apiErrorStatus =
    result && 'api_error_status' in result ? (result.api_error_status ?? undefined) : undefined;
  const startupFailure =
    result && 'startup_failure_reason' in result ? result.startup_failure_reason : undefined;
  const summary: AgentRunResult = {
    status: 'completed',
    migrateCommands,
    ...(result && {
      subtype: result.subtype,
      terminalReason: result.terminal_reason,
      apiErrorStatus,
      turns: result.num_turns,
      costUsd: result.total_cost_usd,
      durationMs: result.duration_ms,
      ...(result.subtype === 'success' && !result.is_error && { finalText: result.result }),
    }),
  };
  const tail = stderrTail.trim() ? { stderrTail: stderrTail.trim() } : {};
  if (infraReason !== undefined) {
    return { ...summary, status: 'error', infra: true, error: infraReason, ...tail };
  }
  if (timedOut) {
    return { ...summary, status: 'timeout' };
  }
  if (!result) {
    // Claude Code itself failed: startup, transport, or a crash.
    return {
      ...summary,
      status: 'error',
      infra: true,
      error: thrown ?? 'no result message',
      ...tail,
    };
  }
  if (thrown !== undefined || result.is_error) {
    // An API error or a startup failure means the model never had its turn.
    // A turn limit or a failed tool loop is still the model's outcome.
    const infra =
      result.is_error &&
      (result.terminal_reason === 'api_error' ||
        apiErrorStatus !== undefined ||
        startupFailure !== undefined);
    return {
      ...summary,
      status: 'error',
      infra,
      error: result.is_error ? resultError(result) : thrown,
      ...tail,
    };
  }
  return summary;
}
