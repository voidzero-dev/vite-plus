import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { styleText } from 'node:util';

import {
  confirm as promptConfirm,
  isCancel,
  log as promptLog,
} from '@voidzero-dev/vite-plus-prompts';

import { ResolverFactory } from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { cancelAndExit } from '../../utils/prompts.ts';
import { parseSource } from '../ast-utils.ts';
import type {
  ScriptRunnerCommandRewrite,
  ScriptRunnerDetectionOptions,
  ScriptRunnerMigration,
} from '../migrator.ts';
import {
  detectScriptRunnerProject,
  migrateScriptRunnerToVpx,
  prepareTsNodeRun,
  rewriteScriptRunnerCommand,
  typescriptScriptKeepReason,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';

// Include unsupported entrypoints and package subpaths in retention scans.
const TS_NODE_REFERENCE =
  /(?:^|[\s;&|("'=/\\`])ts-node(?:-(?:cwd|esm|script|transpile-only))?(?:\.(?:cmd|exe|ps1))?(?=$|[@/\s;&|)"'`])/i;
const TS_NODE_LOADERS = /^ts-node(?:\/.*)?$/;

/** Check module metadata only; migration must not execute a project's dependencies. */
function incompatibleModuleSource(file: string, source: string): string | undefined {
  file = fs.realpathSync(file);
  const { program } = parseSource(file, source);
  let requireResolver: ResolverFactory | undefined;
  let importResolver: ResolverFactory | undefined;
  for (const node of program.body) {
    let specifier: string;
    let namedOnly = false;
    if (node.type === 'ImportDeclaration' && node.importKind !== 'type') {
      const bindings = node.specifiers.filter(
        (binding) => binding.type !== 'ImportSpecifier' || binding.importKind !== 'type',
      );
      if (!bindings.length) {
        continue;
      }
      specifier = node.source.value;
      namedOnly = bindings.every(
        (binding) =>
          binding.type === 'ImportSpecifier' &&
          (binding.imported.type === 'Identifier'
            ? binding.imported.name
            : binding.imported.value) !== 'default',
      );
    } else if (
      node.type === 'ExportNamedDeclaration' &&
      node.source &&
      node.exportKind !== 'type'
    ) {
      const bindings = node.specifiers.filter((binding) => binding.exportKind !== 'type');
      if (!bindings.length) {
        continue;
      }
      specifier = node.source.value;
      namedOnly = bindings.every(
        (binding) =>
          (binding.local.type === 'Identifier' ? binding.local.name : binding.local.value) !==
          'default',
      );
    } else if (node.type === 'ExportAllDeclaration' && node.exportKind !== 'type') {
      specifier = node.source.value;
    } else {
      continue;
    }

    requireResolver ??= new ResolverFactory({
      conditionNames: ['node', 'require', 'module-sync', 'node-addons'],
      builtinModules: true,
      moduleType: true,
      nodePath: false,
    });
    importResolver ??= requireResolver.cloneWithOptions({
      conditionNames: ['node', 'import', 'module-sync', 'node-addons'],
      builtinModules: true,
      moduleType: true,
      nodePath: false,
    });
    const required = requireResolver.sync(path.dirname(file), specifier);
    const imported = importResolver.sync(path.dirname(file), specifier);
    // Built-in named exports are provided by Node, not inferred from CommonJS source.
    if (namedOnly && required.builtin && required.builtin.resolved === imported.builtin?.resolved) {
      continue;
    }
    if (
      required.path &&
      required.path === imported.path &&
      String(required.moduleType) === 'module' &&
      String(imported.moduleType) === 'module'
    ) {
      continue;
    }
    // Retain unknown targets and every CommonJS binding, including defaults:
    // esModuleInterop=false reads exports.default, while true can unwrap
    // __esModule.default. Node instead exposes the entire CommonJS exports object.
    return specifier;
  }
  return undefined;
}

function isTsNodeLoader(option: string, value: string): boolean {
  return (
    ((option === '-r' || option === '--require' || option === '--import') &&
      /^ts-node\/register(?:\/(?:transpile-only|type-check|files))?$/.test(value)) ||
    ((option === '--loader' || option === '--experimental-loader') &&
      /^ts-node\/esm(?:\/transpile-only)?(?:\.mjs)?$/.test(value))
  );
}
const TS_NODE_RUNNER: ScriptRunnerMigration = {
  name: 'ts-node',
  aliases: ['ts-node-esm', 'ts-node-transpile-only'],
  watchSubcommand: false,
  dependencies: ['ts-node'],
  commandPattern: TS_NODE_REFERENCE,
  loaderPattern: TS_NODE_LOADERS,
  isLoader: isTsNodeLoader,
  isRegister: isTsNodeLoader,
  registerEnvRequiresNode: true,
  envShebang:
    /^(#!\s*\S*\benv\s+(?:-S\s+)?)(ts-node(?:-(?:esm|transpile-only))?(?=[ \t\r\n]|$)[^\r\n]*)/,
  shebangPattern: /^#![^\n]*[\s/]ts-node(?:-(?:cwd|esm|script|transpile-only))?(?=\s|$)/,
  codeReference: TS_NODE_REFERENCE,
  textReference: TS_NODE_REFERENCE,
  configValue: TS_NODE_REFERENCE,
  referenceFileNamePattern: /^\.env(?:\.|$)/,
  keepOptions: new Map([
    ['-e', '`vpx` does not run TypeScript passed to --eval or --print'],
    ['--eval', '`vpx` does not run TypeScript passed to --eval or --print'],
    ['-p', '`vpx` does not run TypeScript passed to --eval or --print'],
    ['--print', '`vpx` does not run TypeScript passed to --eval or --print'],
    ['-c', '`vpx -c` selects package shell mode instead of Node.js syntax checking'],
    ['--check', '`vpx` does not transform TypeScript for --check'],
    ['-i', '`vpx` does not start a TypeScript REPL'],
    ['--interactive', '`vpx` does not start a TypeScript REPL'],
    ['--watch', 'Node.js watch mode and `vpx --watch` use different watchers'],
    ['--watch-path', 'Node.js watch mode and `vpx --watch` use different watchers'],
    ['-h', 'ts-node and `vpx` have different help output'],
    ['--help', 'ts-node and `vpx` have different help output'],
    ['-v', 'ts-node and `vpx` have different versions'],
    ['--version', 'ts-node and `vpx` have different versions'],
  ]),
  optionsWithValue: new Set(['--tsconfig']),
  testWithoutFilesReason: 'list the test files explicitly before migrating to `vpx --test`',
  envKeepReason(assignments) {
    if (
      assignments.some(
        (assignment) =>
          /^NODE_OPTIONS=/i.test(assignment) && TS_NODE_REFERENCE.test(assignment.slice(13)),
      )
    ) {
      return '`NODE_OPTIONS` loads ts-node hooks that would compete with those of `vpx`; remove it first';
    }
    if (assignments.some((assignment) => /^NODE_OPTIONS=.+/i.test(assignment))) {
      return '`NODE_OPTIONS` can change ts-node startup or load configuration preloads; review it before migrating';
    }
    return undefined;
  },
  prepareRun: (args, context) => prepareTsNodeRun(args, context),
  scriptKeepReason(cwd, script) {
    const reason = typescriptScriptKeepReason(cwd, script, 'ts-node');
    if (reason) {
      return reason;
    }
    if (cwd !== undefined && !/[*?[{]/.test(script)) {
      try {
        const file = script.startsWith('~/')
          ? path.join(os.homedir(), script.slice(2))
          : path.resolve(cwd, script);
        const source = fs.readFileSync(file, 'utf8').replace(/^#![^\n]*\n?/, '');
        if (TS_NODE_REFERENCE.test(source)) {
          return `\`${script}\` uses a standalone ts-node API or loader that does not configure the bundled \`vpx\` loader`;
        }
        const incompatible = incompatibleModuleSource(file, source);
        if (incompatible !== undefined) {
          return `\`${script}\` has runtime bindings from \`${incompatible}\` whose CommonJS interop or import/require resolution may change with \`vpx\`; migrate the bindings manually`;
        }
      } catch {
        return `\`${script}\` cannot be read or parsed, so vp migrate cannot check its CommonJS interop`;
      }
    }
    return undefined;
  },
  detectKeptUses: true,
};

export function rewriteTsNodeCommand(command: string, cwd?: string): ScriptRunnerCommandRewrite {
  return rewriteScriptRunnerCommand(TS_NODE_RUNNER, command, cwd);
}

export function detectTsNodeProject(
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
  options?: ScriptRunnerDetectionOptions,
): boolean {
  return detectScriptRunnerProject(TS_NODE_RUNNER, rootDir, packages, options);
}

export function migrateTsNodeToVpx(
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
  report?: MigrationReport,
) {
  const result = migrateScriptRunnerToVpx(TS_NODE_RUNNER, rootDir, packages, report);
  if (report && result.scriptsChanged) {
    report.tsNodeMigrated = true;
  }
  return { changed: result.changed, dependencyRemoved: result.dependencyRemoved };
}

export async function confirmTsNodeMigration(interactive: boolean): Promise<boolean> {
  if (interactive) {
    const confirmed = await promptConfirm({
      message:
        'Migrate ts-node scripts to Vite+?\n  ' +
        styleText(
          'gray',
          'Commands with type-checking disabled become `vpx`. Supported Node.js preloads become `vite-plus/register`. Commands that type-check or use custom ts-node settings stay unchanged. The ts-node devDependency is removed once nothing uses it.',
        ),
      initialValue: true,
    });
    if (isCancel(confirmed)) {
      cancelAndExit();
    }
    return confirmed;
  }
  promptLog.info('ts-node scripts detected. Auto-migrating supported commands to Vite+...');
  return true;
}
