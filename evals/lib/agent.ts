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

// `vp migrate`, `npx vp migrate`, `npx --package=vite-plus vp migrate`,
// `npx vite-plus migrate`, `./node_modules/.bin/vp migrate`, and so on.
// Reading the migration docs (`cat .../vite-plus/docs/guide/migrate.md`) stays
// allowed.
const VP_MIGRATE =
  /(?:^|[\s;&|(`'"/])(?:vp|vite-plus)(?:@\S*)?\s+(?:\S+\s+)*?migrate(?=$|[\s;&|)`'"])/;
const NODE_MIGRATOR = /\bnode\s+(?:\S+\s+)*?\S*vite-plus\/dist\/migration\//;
const HELP = /\s--help\b|\s-h\b|\bhelp\s+migrate\b/;
const SHELL_SEPARATOR = /;|&&|\|\||\||\n/;

const MIGRATE_UNAVAILABLE =
  '`vp migrate` and other automated migration commands are not available in this task. ' +
  'Migrate the project by editing its files yourself.';

/** Whether a Bash command line mentions a `vp migrate` run, help included. */
export function mentionsMigrate(command: string): boolean {
  return VP_MIGRATE.test(command) || NODE_MIGRATOR.test(command);
}

/** Whether a Bash command line runs `vp migrate` (help requests do not count). */
export function isMigrateCommand(command: string): boolean {
  return command
    .split(SHELL_SEPARATOR)
    .some((segment) => mentionsMigrate(segment) && !HELP.test(segment));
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
