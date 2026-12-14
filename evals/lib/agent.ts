import { createWriteStream } from 'node:fs';

import {
  query,
  type EffortLevel,
  type HookCallback,
  type SDKResultMessage,
} from '@anthropic-ai/claude-agent-sdk';

import { createIsolatedSpawner, type IsolationPolicy } from './isolation.ts';

export interface AgentRunOptions {
  prompt: string;
  cwd: string;
  /** Sandbox environment plus credentials. Replaces the Claude Code process environment. */
  env: Record<string, string>;
  model: string;
  effort?: EffortLevel;
  maxTurns: number;
  timeoutMs: number;
  /** Deny `vp migrate` and direct runs of the bundled migrator. */
  blockMigrate: boolean;
  isolation: IsolationPolicy;
  systemTempDir: string;
  profilePath: string;
  transcriptPath: string;
  stderrPath: string;
}

export interface MigrateCommand {
  command: string;
  blocked: boolean;
}

export interface AgentRunResult {
  status: 'completed' | 'error' | 'timeout';
  subtype?: string;
  error?: string;
  turns?: number;
  costUsd?: number;
  durationMs?: number;
  finalText?: string;
  /** End of the Claude Code stderr, for runs that end in an error. */
  stderrTail?: string;
  migrateCommands: MigrateCommand[];
}

// `vp migrate`, `npx vp migrate`, `npx --package=vite-plus vp migrate`,
// `npx vite-plus migrate`, `./node_modules/.bin/vp migrate`, and so on.
// Reading the migration docs (`cat .../vite-plus/docs/guide/migrate.md`) and
// asking for help stay allowed.
const VP_MIGRATE =
  /(?:^|[\s;&|(`'"/])(?:vp|vite-plus)(?:@\S*)?\s+(?:\S+\s+)*?migrate(?=$|[\s;&|)`'"])/;
const NODE_MIGRATOR = /\bnode\s+(?:\S+\s+)*?\S*vite-plus\/dist\/migration\//;
const HELP = /\s--help\b|\s-h\b|\bhelp\s+migrate\b/;

export function isMigrateCommand(command: string): boolean {
  return (VP_MIGRATE.test(command) || NODE_MIGRATOR.test(command)) && !HELP.test(command);
}

export async function runAgent(options: AgentRunOptions): Promise<AgentRunResult> {
  const migrateCommands: MigrateCommand[] = [];
  const watchBash: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') {
      return {};
    }
    const toolInput = input.tool_input;
    const command =
      typeof toolInput === 'object' && toolInput !== null && 'command' in toolInput
        ? toolInput.command
        : undefined;
    if (typeof command !== 'string' || !isMigrateCommand(command)) {
      return {};
    }
    migrateCommands.push({ command, blocked: options.blockMigrate });
    if (!options.blockMigrate) {
      return {};
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason:
          'Automated migration commands are not available in this task. Migrate the project by editing its files yourself.',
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

  let result: SDKResultMessage | undefined;
  let error: string | undefined;
  try {
    const session = query({
      prompt: options.prompt,
      options: {
        model: options.model,
        ...(options.effort ? { effort: options.effort } : {}),
        cwd: options.cwd,
        env: options.env,
        // A plain Claude Code session: its system prompt and tools, without the
        // developer's settings, CLAUDE.md files, MCP servers, or web access.
        systemPrompt: { type: 'preset', preset: 'claude_code' },
        tools: { type: 'preset', preset: 'claude_code' },
        disallowedTools: ['WebSearch', 'WebFetch'],
        settingSources: [],
        strictMcpConfig: true,
        // The Seatbelt profile and the throwaway sandbox are the safety
        // boundary, so tool calls need no approval.
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        maxTurns: options.maxTurns,
        abortController,
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [watchBash] }] },
        spawnClaudeCodeProcess: createIsolatedSpawner({
          policy: options.isolation,
          systemTempDir: options.systemTempDir,
          profilePath: options.profilePath,
          onStderr: (chunk) => {
            stderr.write(chunk);
            stderrTail = (stderrTail + chunk).slice(-2000);
          },
        }),
      },
    });
    for await (const message of session) {
      transcript.write(`${JSON.stringify(message)}\n`);
      if (message.type === 'result') {
        result = message;
      }
    }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    clearTimeout(timer);
    transcript.end();
    stderr.end();
  }

  const summary = {
    migrateCommands,
    ...(result && {
      subtype: result.subtype,
      turns: result.num_turns,
      costUsd: result.total_cost_usd,
      durationMs: result.duration_ms,
      ...(result.subtype === 'success' && { finalText: result.result }),
    }),
  };
  if (timedOut) {
    return { status: 'timeout', ...summary };
  }
  if (error !== undefined || !result || result.is_error) {
    return {
      status: 'error',
      error: error ?? result?.subtype ?? 'no result message',
      ...(stderrTail.trim() && { stderrTail: stderrTail.trim() }),
      ...summary,
    };
  }
  return { status: 'completed', ...summary };
}
