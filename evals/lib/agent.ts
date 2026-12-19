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

/**
 * Skip wrapper programs, their flags, and environment assignments until the
 * wrapped command's own words. Returns the remaining words and how many
 * words belong to the wrapper itself (0 when `words[0]` is not a wrapper).
 */
function skipCommandPrefix(words: ReadonlyArray<string>, depth: number): Array<string> | undefined {
  if (depth > 8) {
    return undefined;
  }
  let i = 0;
  while (i < words.length) {
    const word = words[i];
    if (ENV_ASSIGNMENT.test(word) || word === '--') {
      i++;
      continue;
    }
    const base = baseName(word);
    if (EXEC_WRAPPERS.has(base)) {
      i++;
      while (i < words.length && words[i].startsWith('-') && words[i] !== '-') {
        const flag = words[i];
        i++;
        if (WRAPPER_VALUE_FLAGS.has(flag) && i < words.length) {
          i++;
        }
      }
      // `timeout [flags] DURATION command ...` consumes one duration argument.
      if (base === 'timeout' && i < words.length) {
        i++;
      }
      continue;
    }
    if (base === 'npm' || base === 'pnpm' || base === 'bun') {
      // Only `exec`/`dlx`/`x` execute a binary; `npm run migrate` runs a user script.
      // Skip global flags such as `pnpm --filter web exec vp migrate` or `npm -w a exec vp migrate`.
      let sub = i + 1;
      while (sub < words.length && words[sub].startsWith('-')) {
        const flag = words[sub];
        sub++;
        const next = words[sub];
        const nextIsSubcommand =
          next === 'exec' || next === 'run' || next === 'dlx' || next === 'x';
        if (
          ['-w', '--workspace', '-C', '--prefix', '--filter', '-F', '--dir'].includes(flag) &&
          sub < words.length &&
          !nextIsSubcommand
        ) {
          sub++;
        }
      }
      const subcommand = words[sub];
      if (
        subcommand === 'exec' ||
        (base !== 'npm' && (subcommand === 'dlx' || subcommand === 'x'))
      ) {
        i = sub + 1;
        while (i < words.length && words[i].startsWith('-')) {
          const flag = words[i];
          i++;
          if (WRAPPER_VALUE_FLAGS.has(flag) && i < words.length) {
            i++;
          }
        }
        continue;
      }
      return undefined;
    }
    if (base === 'yarn') {
      if (words[i + 1] === 'exec' || words[i + 1] === 'dlx' || words[i + 1] === 'x') {
        i += 2;
        continue;
      }
      return undefined;
    }
    return words.slice(i);
  }
  return [];
}

function segmentMentionsMigrate(words: ReadonlyArray<string>, depth = 0): boolean {
  if (words.length === 0 || depth > 8) {
    return false;
  }
  const rest = skipCommandPrefix(words, depth);
  if (rest === undefined || rest.length === 0) {
    return false;
  }
  const first = rest[0];
  const base = baseName(first);

  if (isVpProgram(first)) {
    // `vp [-C dir] migrate ...` — `vp run migrate` runs a task named `migrate`.
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '-C' || arg === '--cwd') {
        i++;
        continue;
      }
      if (arg.startsWith('-')) {
        continue;
      }
      return arg === 'migrate';
    }
    return false;
  }

  if (base === 'node') {
    for (let i = 1; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') {
        if (i + 1 < rest.length) {
          return mentionsMigrateInner(rest[i + 1], depth + 1);
        }
        return false;
      }
      if (arg.startsWith('-')) {
        continue;
      }
      // `node .../node_modules/vite-plus/bin/vp migrate` or `node .../vite-plus migrate`
      if (/(?:^|\/)vite-plus\/dist\/migration\/bin\.js$/.test(arg)) {
        return true;
      }
      const isVpScript = /(?:^|\/)bin\/vp(?:\.js)?$/.test(arg) || /(?:^|\/)vite-plus$/.test(arg);
      if (!isVpScript) {
        return false;
      }
      const after = rest.slice(i + 1).filter((w) => w !== '--');
      for (let j = 0; j < after.length; j++) {
        if (after[j] === '-C' || after[j] === '--cwd') {
          j++;
          continue;
        }
        if (after[j].startsWith('-')) {
          continue;
        }
        return after[j] === 'migrate';
      }
      return false;
    }
    return false;
  }

  if (SHELL_PROGRAMS.has(base)) {
    const cIndex = rest.indexOf('-c');
    if (cIndex !== -1 && cIndex + 1 < rest.length) {
      return mentionsMigrateInner(rest[cIndex + 1], depth + 1);
    }
    return false;
  }

  if (base === 'eval') {
    return mentionsMigrateInner(rest.slice(1).join(' '), depth + 1);
  }

  return false;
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
  return mentionsMigrateInner(command, 0);
}

function mentionsMigrateInner(command: string, depth: number): boolean {
  return shellSegments(command).some((words) => segmentMentionsMigrate(words, depth));
}

/** Whether a Bash command line runs `vp migrate` (help requests do not count). */
export function isMigrateCommand(command: string): boolean {
  return shellSegments(command).some(
    (words) => segmentMentionsMigrate(words) && !words.includes('--help') && !words.includes('-h'),
  );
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
