import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { styleText } from 'node:util';

import type { ImportDeclarationSpecifier, Node, Program } from '@oxc-project/types';
import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';
import { parse as parseCommonjs } from 'cjs-module-lexer';

import type {
  NapiResolveOptions,
  TsconfigCompilerOptions,
  TsconfigResult,
} from '../../../binding/index.js';
import { parseSync, ResolverFactory } from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { confirm as promptConfirm } from '../../utils/cli-prompts.ts';
import type { JsonValue } from '../../utils/json-value.ts';
import { readNearestPackageJson } from '../../utils/package.ts';
import { SCRIPT_EXTENSIONS, WATCH_OPTIONS_WITH_VALUE } from '../../vpx-script.ts';
import {
  isString,
  memberName,
  parseSource,
  propertyName,
  unwrapTypeExpression,
} from '../ast-utils.ts';
import type {
  Preload,
  ScriptLoad,
  ScriptRunnerCommandRewrite,
  ScriptRunnerDetectionOptions,
  ScriptRunnerMigration,
  ScriptRunnerMigrationOptions,
} from '../migrator.ts';
import {
  detectScriptRunnerProject,
  isLocalPreload,
  migrateScriptRunnerToVpx,
  rewriteScriptRunnerCommand,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import { isNode } from '../vitest-v5/ast.ts';
import { MODULE_REFERENCE_START } from './shared.ts';

// tsx in command position: `tsx a.ts`, `npx tsx`, `--import tsx`, `--import=tsx`,
// `-r tsx/cjs`, `node_modules\.bin\tsx.cmd`, or inside a quoted command, in any case, as
// Windows finds `TSX`. Not `.tsx` files or packages such as `tsx-foo`, and not a loader of
// esbuild or tsup, as in `--loader:.js=tsx`, `--loader .js=tsx`, or `esbuild --loader=tsx`.
const TSX_NAME = /tsx(?<!(?:^|[\s:"'])\.[\w.]+=tsx)(?<!\besbuild\b[^;&|\n]*\s--loader=tsx)/.source;
const TSX_COMMAND = new RegExp(
  [
    /(?:^|[\s;&|("'=/\\`])/.source,
    TSX_NAME,
    /(?:\.(?:cmd|exe|ps1))?(?:\/(?:esm|cjs))?(?=$|[\s;&|)"'`])/.source,
  ].join(''),
  'i',
);

const TSX_LOADER = /^tsx(?:\/(?:esm|cjs))?$/;
const KEEP_EVAL = '`vpx` does not run TypeScript passed to --eval or --print';
const KEEP_CHECK = '`vpx` does not transform TypeScript for -c or --check';
const KEEP_REPL = '`vpx` does not start a TypeScript REPL';
const KEEP_TEST_GLOBS =
  '`--test` without files finds `.ts` tests with tsx globs; list the test files for `vpx --test`';
const KEEP_WATCH_PATH = '`--watch-path` has no `vpx` equivalent; use `--include`';
const KEEP_NODE_OPTIONS =
  '`NODE_OPTIONS` loads tsx, whose hooks would compete with those of `vpx`; remove it first';

// Options that `vpx` does not run as tsx does. `-c` is Node.js' `--check`, but `vpx -c`
// is `--shell-mode`.
const KEEP_OPTIONS = new Map([
  ['-e', KEEP_EVAL],
  ['--eval', KEEP_EVAL],
  ['-p', KEEP_EVAL],
  ['--print', KEEP_EVAL],
  ['-pe', KEEP_EVAL],
  ['-c', KEEP_CHECK],
  ['--check', KEEP_CHECK],
  ['-i', KEEP_REPL],
  ['--interactive', KEEP_REPL],
  ['--watch-path', KEEP_WATCH_PATH],
]);

// A tsx shebang `vpx` can take over: `#!/usr/bin/env tsx`, `#!/usr/bin/env -S tsx --tsconfig x.json`.
const TSX_ENV_SHEBANG = /^(#!\s*\S*\benv\s+(?:-S\s+)?)(tsx(?=[ \t\r\n]|$)[^\r\n]*)/;
// Any first line that runs tsx, including `#!/usr/local/bin/tsx`.
const TSX_SHEBANG = /^#![^\n]*[\s/]tsx(?=\s|$)/;
// tsx loaded into Node.js by a flag, as in `--import=tsx` or `-r tsx/cjs`, or by Mocha's
// dashless `node-option` value `import=tsx`.
const TSX_LOADER_FLAG = new RegExp(
  [
    /(?:(?:--import|--loader|--experimental-loader|--require|-r)[= \t]+|(?<![\w-])(?:import|loader|experimental-loader|require)=)['"]?/
      .source,
    TSX_NAME,
    /(?:\/(?:esm|cjs))?(?![\w./-])/.source,
  ].join(''),
);
// In code: an import of tsx or a subpath such as `tsx/esm/api`, also after a comment as in
// `import(/* @vite-ignore */ 'tsx/esm/api')`, a string that starts a tsx command, tsx as
// the program of a process call, as in `spawn('tsx')` or `Bun.spawn(['tsx', ...])`, or a
// loader flag, as in `nodeArguments: ['--import=tsx']` or `['--import', 'tsx']`.
const TSX_CODE_REFERENCE = new RegExp(
  [
    MODULE_REFERENCE_START + /tsx(?:\/[^'"`]*)?['"`]/.source,
    /['"`](?:npx |pnpm (?:exec )?|yarn |bunx )?tsx\s/.source,
    /\(\s*\[?\s*['"`]tsx['"`]\s*[,)\]]/.source,
    TSX_LOADER_FLAG.source,
    /['"`](?:--import|--loader|--experimental-loader|--require|-r)['"`]\s*,\s*['"`]tsx(?:\/(?:esm|cjs))?['"`]/
      .source,
    // A setting of a tool, as in `require: ['tsx/cjs']`. esbuild has `loader: 'tsx'` for a file type.
    /['"`]tsx\/(?:esm|cjs)['"`]/.source,
    /\b(?:import|require)['"]?\s*:\s*(?:\[[^\]]*)?['"`]tsx['"`]/.source,
  ].join('|'),
);
// JSDoc types in JavaScript can depend on tsx's declarations without a runtime import.
const JSDOC_TYPE_TAG =
  /(?:^|\s)@(arg|argument|augments|enum|extends|implements|import|param|prop|property|return|returns|satisfies|template|this|type|typedef)\b\s*/g;
const JSDOC_PARAMETER_NAME = /^[^\s{[=]+(?:\[\])?(?:\.[^\s{[=]+)*/;
const JSDOC_TEMPLATE_PARAMETER_NAME =
  /^(?:(?:in|out|const)\s+)*[$\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*/u;
const TSX_IMPORT_TYPE = /\bimport\s*\(\s*(['"])tsx(?:\/[^'"]*)?\1\s*(?:,|\))/;
const TSX_JSDOC_IMPORT =
  /^(?:[^\s{},]+\s*,\s*)?(?:\{[^}]*\}|\*\s+as\s+[^\s{},]+|[^\s{},]+)\s+from\s*(['"])tsx(?:\/[^'"]*)?\1/;
// In shell scripts, CI workflows, and git hooks: tsx in command position, with or
// without arguments, or a loader flag.
const TSX_TEXT_REFERENCE = new RegExp(
  [
    /(?:^|[\s;&|("'=/\\`])/.source +
      TSX_NAME +
      /(?:\.(?:cmd|exe|ps1))?(?:\/(?:esm|cjs))?['"]?(?:[ \t]+\S|[ \t]*$)/.source,
    TSX_LOADER_FLAG.source,
  ].join('|'),
  'm',
);
// A config string that runs or loads tsx; see `jsonUsesTsx`.
const TSX_CONFIG_VALUE = new RegExp(
  [
    /(?:^|[\s;&|("'=/\\`])/.source + TSX_NAME + /(?:\.(?:cmd|exe|ps1))?[ \t]+\S/.source,
    TSX_LOADER_FLAG.source,
    /^tsx\//.source,
  ].join('|'),
  'i',
);
// The globals of a CommonJS module, which an ES module does not have.
const COMMONJS_GLOBALS = new Set(['__dirname', '__filename', 'require', 'module', 'exports']);
// AST properties that hold types, which the compilers erase, and names that are not references.
const TYPE_PROPERTIES = new Set([
  'typeAnnotation',
  'returnType',
  'typeArguments',
  'typeParameters',
  'superTypeArguments',
  'implements',
]);
const NAME_PROPERTIES = new Set(['id', 'label', 'meta', 'imported', 'exported']);
const NODE_MODULES = /[\\/]node_modules[\\/]/;
// A request that names a path, which no tsconfig `paths` or package.json maps.
const PATH_REQUEST = /^(?:\.{1,2}(?:[\\/]|$)|[\\/]|[a-z]:[\\/])/i;
const URL_REQUEST = /^[a-z][a-z\d+.-]*:/i;
// How the loader finds the file that a `require()` or an import names.
const RESOLUTION = {
  // In TypeScript and JSX: the source before the compiled output.
  source: {
    extensionAlias: {
      '.js': ['.ts', '.tsx', '.js', '.jsx'],
      '.jsx': ['.tsx', '.ts', '.jsx', '.js'],
      '.mjs': ['.mts', '.mjs'],
      '.cjs': ['.cts', '.cjs'],
    },
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs', '.json', '.node'],
  },
  // In JavaScript that imports, or that a compiler wrote from an ES module: the same, but a
  // file that the request names comes first.
  named: {
    extensionAlias: {
      '.js': ['.js', '.ts', '.tsx', '.jsx'],
      '.jsx': ['.jsx', '.tsx', '.ts', '.js'],
      '.mjs': ['.mjs', '.mts'],
      '.cjs': ['.cjs', '.cts'],
    },
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs', '.json', '.node'],
  },
  // For `require()` in other JavaScript: what Node.js finds, with the extensions that the loader registers.
  node: {
    extensions: ['.js', '.json', '.node', '.jsx', '.ts', '.tsx', '.mjs', '.mts', '.cjs', '.cts'],
  },
};
// Modules that add a `.cjs` handler to Node.js: every entry of `@babel/register` and
// `esbuild-runner`, but not `@swc-node/register/esm-register` or `@oxc-node/core/esm`.
const CJS_HANDLER_MODULE =
  /^(?:(?:@babel\/register|esbuild-runner)(?:\/.+)?|@swc-node\/register(?:\/register)?|@oxc-node\/core\/register(?:\.mjs)?)$/;
// The mark that tsc, Babel, and esbuild set on `exports` when they compile an ES module.
const COMPILED_MODULE = /\bexports\.__esModule\s*=[^=]|,\s*['"]__esModule['"]\s*,/;
// The tsconfig `module` values that oxc-node's `is_es_module_setting()` accepts.
const ES_MODULE_SETTING = /^(?:es6|es2015|es2020|es2022|esnext)$/i;
// The values with which `lowers_to_commonjs()` there compiles a file to CommonJS.
const COMMONJS_SETTING = /^(?:commonjs|node16|node18|node20|nodenext)$/i;
const TSX_RUNNER: ScriptRunnerMigration = {
  name: 'tsx',
  dependencies: ['tsx'],
  commandPattern: TSX_COMMAND,
  loaderPattern: TSX_LOADER,
  isRegister: (option, value) => option === '--import' && value === 'tsx',
  envShebang: TSX_ENV_SHEBANG,
  shebangPattern: TSX_SHEBANG,
  codeReference: TSX_CODE_REFERENCE,
  codeUsesRunner: codeUsesTsx,
  textReference: TSX_TEXT_REFERENCE,
  configValue: TSX_CONFIG_VALUE,
  keepOptions: KEEP_OPTIONS,
  dropOptions: new Set(['--no-cache']),
  optionsWithValue: new Set([...WATCH_OPTIONS_WITH_VALUE, '--tsconfig']),
  testWithoutFilesReason: KEEP_TEST_GLOBS,
  envKeepReason,
  scriptKeepReason(cwd, script, load) {
    const problems = typescriptScriptProblems(cwd, script, { ...load, wrapsExports: true });
    return problems.format ?? problems.names;
  },
};

export type TsxCommandRewrite = ScriptRunnerCommandRewrite;

export function rewriteTsxCommand(command: string, cwd?: string): TsxCommandRewrite {
  return rewriteScriptRunnerCommand(TSX_RUNNER, command, cwd);
}

export function detectTsxProject(
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
  options?: ScriptRunnerDetectionOptions,
): boolean {
  return detectScriptRunnerProject(TSX_RUNNER, rootDir, packages, options);
}

export function migrateTsxToVpx(
  rootDir: string,
  packages?: ReadonlyArray<WorkspacePackage>,
  report?: MigrationReport,
  options?: ScriptRunnerMigrationOptions,
) {
  const result = migrateScriptRunnerToVpx(TSX_RUNNER, rootDir, packages, report, options);
  if (report && result.scriptsChanged) {
    report.tsxMigrated = true;
  }
  return { changed: result.changed, dependencyRemoved: result.dependencyRemoved };
}

/**
 * Why environment assignments keep tsx for the command they apply to, or undefined.
 * Names match in any case, as on Windows.
 */
function envKeepReason(assignments: ReadonlyArray<string>): string | undefined {
  if (
    assignments.some((value) => /^NODE_OPTIONS=/i.test(value) && TSX_COMMAND.test(value.slice(13)))
  ) {
    return KEEP_NODE_OPTIONS;
  }
  return undefined;
}

interface ScriptCheck extends ScriptLoad {
  /** Whether the runner defines `module` and `exports` in an ES module, as tsx does through esbuild. */
  wrapsExports?: boolean;
}

/** A file that a script loads. */
interface LoadedFile {
  /** The path before Node.js follows symbolic links. */
  link: string;
  /** The file that loads this one, except for the script itself. */
  importer?: string;
  /** What the importer writes. */
  verb?: 'imports' | 'requires';
  /** How `vpx` loads the file. */
  load: 'entry' | 'import' | 'require';
  /** Whether the runner compiles the file to CommonJS, also when package.json or `.mts` makes it an ES module. */
  compiled: boolean;
  /** Whether only a Node.js version with which `vpx` compiles files to CommonJS loads the file. */
  recent?: boolean;
}

/** Why `vpx` would fail on a script. */
export interface ScriptProblems {
  /** A file cannot run in the module format that `vpx` gives it. */
  format?: string;
  /** An ES module imports a name that Node.js does not find. */
  names?: string;
}

/**
 * Why `vpx` would fail on a script that tsx runs, judged from its source and from the files
 * of the project that it imports or loads with `require()`. tsx compiles ES module syntax to
 * CommonJS in a `.cts` or `.cjs` file and in a package without `"type": "module"`. `vpx`
 * rejects ES module syntax in `.cts` and `.cjs` files, and runs the other files as ES
 * modules, so `__dirname`, `__filename`, and `require` are not defined. A tsconfig `module`
 * such as `esnext` makes `vpx` run every `.ts` and `.tsx` script as an ES module; tsx does
 * not read that option. In an ES module, such as an `.mts` file, only tsx defines `module`
 * and `exports`. An ES module must also find each name that it imports before it runs, while
 * a missing name in CommonJS is `undefined`.
 */
export function typescriptScriptProblems(
  cwd: string | undefined,
  script: string,
  { required = false, tsconfig, conditions, preloads, wrapsExports }: ScriptCheck,
): ScriptProblems {
  // A glob is not checked: its files can differ when the command runs.
  if (cwd === undefined || /[*?[{]/.test(script)) {
    return {};
  }
  const resolver = new ScriptResolver(cwd, { tsconfig, conditions, preloads });
  const entry = resolver.findScript({ script, required });
  if (entry === undefined) {
    return {};
  }
  // A file that an earlier command generates cannot be checked yet.
  if (!fs.existsSync(entry)) {
    return { format: `\`${script}\` does not exist yet, so vp migrate cannot check it` };
  }
  // The loop also visits the files that it adds.
  const pending = new Map<string, LoadedFile>();
  const add = (loaded: LoadedFile) => {
    const key = `${loaded.load} ${loaded.compiled} ${loaded.recent} ${loaded.link}`;
    if (!pending.has(key)) {
      pending.set(key, loaded);
    }
  };
  add({ link: entry, load: required ? 'require' : 'entry', compiled: required });
  const checked = new Set<string>();
  // The loop goes on after a missing name: the imported file can have the cause.
  let names: string | undefined;
  for (const { link, importer, verb, load, compiled, recent } of pending.values()) {
    let file: string;
    let syntax: ModuleSyntax;
    try {
      // Node.js runs the target of a symbolic link, with the configuration around the target.
      file = fs.realpathSync(link);
      const key = `${load} ${compiled} ${recent} ${file}`;
      // The loader has other rules for a file that is loaded from a dependency.
      if (
        checked.has(key) ||
        !SCRIPT_EXTENSIONS.includes(path.extname(file)) ||
        (load !== 'entry' && NODE_MODULES.test(file))
      ) {
        continue;
      }
      checked.add(key);
      syntax = readModuleSyntax(file);
    } catch {
      // `vpx` reports a file that it cannot read or parse.
      continue;
    }
    const isEsModule = resolver.isEsModule(file);
    const compiles = resolver.compilesToCommonjs(file, syntax);
    const shown = NODE_MODULES.test(link) ? file : link;
    const name = importer
      ? `\`${relativePath(importer, shown)}\`, which \`${path.basename(importer)}\` ${verb},`
      : `\`${script}\``;
    const reason =
      // The compiled file has the CommonJS globals.
      recent && compiles
        ? undefined
        : fileKeepReason(file, syntax, {
            name,
            load,
            compiled,
            isEsModule,
            wrapsExports,
            resolver,
          });
    if (reason) {
      return { format: reason, names };
    }
    for (const request of syntax.requests) {
      if (request.unused && !resolver.keepsUnusedImports(file, syntax)) {
        continue;
      }
      const { kind } = request;
      let loads: Array<'import' | 'require'> = [kind === 'require' ? 'require' : 'import'];
      if (kind === 'import' && compiles) {
        // `vpx` compiles this import to `require()`, except on an older Node.js version. A
        // path names the same file for both, and the rules for `import` include the others.
        loads = recent
          ? ['require']
          : PATH_REQUEST.test(request.specifier)
            ? ['import']
            : ['import', 'require'];
      }
      for (const loadedAs of loads) {
        const helper = resolver.findRequest(file, syntax, request, loadedAs);
        if (helper !== undefined) {
          // tsx fails too when it runs the file as an ES module.
          if (kind === 'import' && loadedAs === 'import' && (compiled || !isEsModule)) {
            names ??= importKeepReason(name, file, request, helper, resolver);
          }
          add({
            link: helper,
            importer: file,
            verb: kind === 'require' ? 'requires' : 'imports',
            load: loadedAs,
            // Compiled to CommonJS, a static import is a `require()`.
            compiled: kind === 'require' || (kind === 'import' && (compiled || !isEsModule)),
            recent: recent || (kind === 'import' && loadedAs === 'require'),
          });
        }
      }
    }
  }
  return { names };
}

/** The path of a file from the directory of `importer`. */
function relativePath(importer: string, file: string): string {
  return path.relative(path.dirname(importer), file).split(path.sep).join('/');
}

interface FileCheck extends Pick<LoadedFile, 'load' | 'compiled'> {
  /** What the reason calls the file. */
  name: string;
  isEsModule: boolean;
  wrapsExports: boolean | undefined;
  resolver: ScriptResolver;
}

/** Why `vpx` would fail on one file. */
function fileKeepReason(
  file: string,
  syntax: ModuleSyntax,
  { name, load, compiled, isEsModule, wrapsExports, resolver }: FileCheck,
): string | undefined {
  const required = load === 'require';
  if (syntax.esm && /\.c[jt]s$/.test(file)) {
    let fix = `rename it to .m${file.slice(-2)}`;
    if (required) {
      fix = file.endsWith('.cts')
        ? 'write it with `import x = require()` and `export =`'
        : 'write it with `require()` and `module.exports`';
    }
    return `${name} uses import or export, which \`vpx\` does not compile to CommonJS; ${fix}`;
  }
  const fix =
    /\.m?ts$/.test(file) && !syntax.esm
      ? 'rename it to .cts, or use import and export'
      : 'use import and export';
  if (!required && !compiled && isEsModule) {
    // esbuild wraps a file that uses `module` or `exports` in a function that defines them,
    // unless the file has ES module exports. tsx does not pass it `.js` and `.mjs` files here.
    if (
      wrapsExports &&
      syntax.commonjsExports &&
      !syntax.esmOnly &&
      /\.(?:m?ts|[jt]sx)$/.test(file)
    ) {
      return `${name} uses module, exports, or \`export =\`, and \`vpx\` runs it as an ES module; ${fix}`;
    }
  } else if (syntax.commonjs && !/\.c[jt]s$/.test(file)) {
    // tsx runs the other scripts as CommonJS. It compiles every file that `require()` loads.
    if (syntax.esm || (required && syntax.esmTypes && isEsModule)) {
      return `${name} mixes import or export with CommonJS globals such as __dirname, require, or module.exports, and \`vpx\` runs it as an ES module; use import.meta.dirname, import.meta.filename, createRequire(), or export`;
    }
    if (!required && isEsModule) {
      return `${name} uses CommonJS globals such as __dirname, require, or module.exports, and \`vpx\` runs it as an ES module; ${fix}`;
    }
    // For a file that `require()` loads, the tsconfig decides only when the file imports or
    // exports a type.
    if (
      (!required || syntax.esmTypes) &&
      /\.tsx?$/.test(file) &&
      ES_MODULE_SETTING.test(resolver.compilerOptions(file)?.module ?? '')
    ) {
      return `${name} uses CommonJS globals such as __dirname, require, or module.exports, and its tsconfig \`module\` makes \`vpx\` run it as an ES module; ${fix}`;
    }
  }
  return undefined;
}

/**
 * Why `vpx` would not find a name that `request` imports from `target`, when it runs the
 * importing file as an ES module. Node.js finds the exports of a CommonJS file without a run,
 * so it misses names such as those of lodash.
 */
function importKeepReason(
  name: string,
  file: string,
  request: ScriptRequest,
  target: string,
  resolver: ScriptResolver,
): string | undefined {
  const { specifier, exported, names = [], unusedNames = [], members = [] } = request;
  const needed =
    unusedNames.length > 0 && resolver.compilerOptions(file)?.verbatimModuleSyntax
      ? [...names, ...unusedNames]
      : names;
  if (needed.length === 0 && members.length === 0) {
    return undefined;
  }
  const isMissing = (needs: string) => resolver.hasExport(target, needs) === false;
  let verb = exported ? 'exports' : 'imports';
  let missing = needed.find(isMissing);
  let fix = `import the default export and read \`${missing}\` from it`;
  if (missing === undefined) {
    verb = 'reads';
    missing = members.find(isMissing);
    fix = `import the default export instead of \`* as ${request.namespace}\``;
  }
  const found = resolver.exports(target);
  // A namespace has no link error: a name that an ES module lacks is `undefined` with tsx too.
  if (missing === undefined || (verb === 'reads' && !found.commonjs)) {
    return undefined;
  }
  const isReexport = exported || request.reexported?.has(missing);
  let problem = 'a CommonJS module in which Node.js does not find that name';
  if (found.types.has(missing)) {
    problem = 'where it is only a type';
    fix = `add \`type\` to that ${exported ? 'export' : 'import'}`;
  } else {
    if (!found.commonjs) {
      problem = 'which does not export it';
      fix = 'use a name that it exports';
    } else if (found.esm) {
      problem = `which re-exports ${problem}`;
      fix = `import the default export of that module and read \`${missing}\` from it`;
    }
    if (isReexport) {
      // The declarations of a package can have the type.
      fix += ', or add `type` if it is a type';
    }
  }
  return `${name} ${verb} \`${missing}\` from \`${specifier}\`, ${problem}, and \`vpx\` runs the importing file as an ES module; ${fix}`;
}

/** What an ES module can import from a file. */
interface FoundExports {
  names: Set<string>;
  /** The names that are only types. */
  types: Set<string>;
  esm: boolean;
  /** Whether names come from a CommonJS file. */
  commonjs: boolean;
  /** Whether a part of the exports cannot be known. */
  unknown: boolean;
  /** The files whose exports it has too, which are read only for a name that is not found yet. */
  pending: Array<{ file: string; loaded: FileExports; specifier: string }>;
  visited: Set<string>;
}

/** Finds files and tsconfigs as the loader does, for one script. */
class ScriptResolver {
  readonly #cwd: string;
  readonly #selected: string | undefined;
  readonly #conditions: ReadonlyArray<string>;
  readonly #preloads: ReadonlyArray<Preload>;
  #handlesCjs: boolean | undefined;
  readonly #resolvers = new Map<string, ResolverFactory>();
  readonly #exports = new Map<string, FoundExports>();
  readonly #packageTypes = new Map<string, JsonValue | undefined>();

  /** The command selects the tsconfig for every file, and adds the conditions and preloads. */
  constructor(
    cwd: string,
    { tsconfig, conditions = [], preloads = [] }: Omit<ScriptLoad, 'required'>,
  ) {
    this.#cwd = cwd;
    this.#selected = tsconfig && path.resolve(cwd, tsconfig);
    this.#conditions = conditions;
    this.#preloads = preloads;
  }

  /** The conditions that `require()` or `import` matches in package.json. */
  conditions(load: 'import' | 'require'): Array<string> {
    return ['node', load, 'module-sync', 'node-addons', ...this.#conditions];
  }

  #resolver(options: NapiResolveOptions): ResolverFactory {
    const key = JSON.stringify(options);
    let resolver = this.#resolvers.get(key);
    if (resolver === undefined) {
      resolver = new ResolverFactory(options);
      this.#resolvers.set(key, resolver);
    }
    return resolver;
  }

  /** The tsconfig that the command selects, or else the one that owns `file`. */
  #tsconfig(file: string): TsconfigResult | undefined {
    try {
      const tsconfig = this.#selected ? { configFile: this.#selected } : 'auto-strict';
      return this.#resolver({ tsconfig }).findTsconfigSync(file) ?? undefined;
    } catch {
      // The loader ignores a tsconfig that it cannot read.
      return undefined;
    }
  }

  compilerOptions(file: string): TsconfigCompilerOptions | undefined {
    return this.#tsconfig(file)?.tsconfig.compilerOptions;
  }

  /** Whether `vpx` can load what a file imports without a use in its code. */
  keepsUnusedImports(file: string, { decorators }: ModuleSyntax): boolean {
    const options = this.compilerOptions(file);
    // Decorator metadata refers to the classes that annotate parameters and properties.
    return Boolean(options?.verbatimModuleSyntax || (decorators && options?.emitDecoratorMetadata));
  }

  /** The tsconfig whose `paths` and `baseUrl` apply to the requests of `file`. */
  #aliasTsconfig(file: string): string | undefined {
    if (this.#selected || NODE_MODULES.test(file)) {
      return this.#selected;
    }
    // A tsconfig owns JavaScript only with `allowJs`; the loader then takes the one that
    // would own a TypeScript file there, and at last the nearest one.
    const owner = this.#tsconfig(file) ?? this.#tsconfig(file.replace(/\.[cm]?jsx?$/, '.ts'));
    if (owner) {
      return owner.tsconfigFilePaths[0];
    }
    let directory = file;
    while (directory !== path.dirname(directory)) {
      directory = path.dirname(directory);
      const tsconfig = path.join(directory, 'tsconfig.json');
      if (fs.existsSync(tsconfig)) {
        return tsconfig;
      }
    }
    return undefined;
  }

  /**
   * Whether `vpx` compiles a file with `import` or `export` to CommonJS. On Node.js 22.18.0
   * to 22.22.2, it runs the file as an ES module.
   */
  compilesToCommonjs(file: string, { esm, importMeta }: ModuleSyntax): boolean {
    return (
      esm &&
      !importMeta &&
      /\.[jt]sx?$/.test(file) &&
      COMMONJS_SETTING.test(this.compilerOptions(file)?.module ?? '') &&
      this.#packageType(file) === 'commonjs'
    );
  }

  /** The file that a request in `file` loads, except for a module of Node.js. */
  findRequest(
    file: string,
    { compiled }: Pick<ModuleSyntax, 'compiled'>,
    { specifier, kind }: Pick<ScriptRequest, 'specifier' | 'kind'>,
    loadedAs: 'import' | 'require',
  ): string | undefined {
    const required = kind === 'require';
    let order: keyof typeof RESOLUTION = 'source';
    if (!/\.(?:[cm]?ts|[jt]sx)$/.test(file)) {
      order = !required || (compiled && file.endsWith('.js')) ? 'named' : 'node';
    }
    const options: NapiResolveOptions = { conditionNames: this.conditions(loadedAs) };
    const isPath = PATH_REQUEST.test(specifier);
    if (!required) {
      // An import can have a query, and a path in it is a URL. `#` starts a name in package.json.
      specifier = specifier.replace(isPath ? /[?#].*$/ : /\?.*$/, '');
    }
    if (!isPath) {
      if (isBuiltin(specifier) || URL_REQUEST.test(specifier)) {
        return undefined;
      }
      const configFile = this.#aliasTsconfig(file);
      if (configFile) {
        options.tsconfig = { configFile, references: this.#selected ? 'auto' : undefined };
      }
    }
    return (
      this.find(path.dirname(file), specifier, order, options) ??
      // The loader ignores a tsconfig that it cannot read.
      (options.tsconfig &&
        this.find(path.dirname(file), specifier, order, { ...options, tsconfig: undefined }))
    );
  }

  /** The file that `request` names from `directory`. */
  find(
    directory: string,
    request: string,
    order: keyof typeof RESOLUTION,
    options: NapiResolveOptions,
  ): string | undefined {
    const find = (name: string, resolution: keyof typeof RESOLUTION) =>
      this.#resolver({
        ...RESOLUTION[resolution],
        ...options,
        symlinks: false,
        nodePath: false,
      }).sync(directory, name).path;
    if (order !== 'node') {
      return find(request, order);
    }
    // Node.js takes `.` and `..` for directories, also next to a file such as `../a.js`.
    const directoryRequest = request.replace(/(^|\/)(\.\.?)$/, '$1$2/');
    // The loader looks for a source when Node.js finds nothing.
    return find(directoryRequest, 'node') ?? find(request, 'source');
  }

  /** The file that the command names, which can be missing when it has an extension. */
  findScript({ script, required }: Preload): string | undefined {
    if (SCRIPT_EXTENSIONS.some((extension) => script.endsWith(extension))) {
      return script.startsWith('~/')
        ? path.join(os.homedir(), script.slice(2))
        : path.resolve(this.#cwd, script);
    }
    // A preload such as `./setup`, which `--import` looks up as an ES module does.
    return this.find(this.#cwd, script, required ? 'node' : 'named', {
      conditionNames: this.conditions(required ? 'require' : 'import'),
    });
  }

  /**
   * Whether a preload adds a `.cjs` handler to Node.js, directly or through a file of the
   * project. The loader keeps that handler.
   */
  #preloadsCjsHandler(): boolean {
    const files = new Set<string>();
    for (const preload of this.#preloads) {
      if (CJS_HANDLER_MODULE.test(preload.script)) {
        return true;
      }
      const file = isLocalPreload(preload) ? this.findScript(preload) : undefined;
      if (file !== undefined) {
        files.add(file);
      }
    }
    // The loop also visits the files that it adds.
    for (const file of files) {
      if (NODE_MODULES.test(file) || !SCRIPT_EXTENSIONS.includes(path.extname(file))) {
        continue;
      }
      let syntax: ModuleSyntax;
      try {
        syntax = readModuleSyntax(file);
      } catch {
        // `vpx` reports a file that it cannot read or parse.
        continue;
      }
      for (const request of syntax.requests) {
        if (CJS_HANDLER_MODULE.test(request.specifier)) {
          return true;
        }
        const loadedAs = request.kind === 'require' ? 'require' : 'import';
        const target = this.findRequest(file, syntax, request, loadedAs);
        if (target !== undefined) {
          files.add(target);
        }
      }
    }
    return false;
  }

  /** Whether Node.js reads the names of a file that CommonJS re-exports. */
  #followsReexport(target: string): boolean {
    // The loader registers the other extensions, and a preload can register `.cjs`.
    return (
      target.endsWith('.js') ||
      (target.endsWith('.cjs') && !(this.#handlesCjs ??= this.#preloadsCjsHandler()))
    );
  }

  /** Whether an ES module can import `name` from `link`, or undefined when that is not known. */
  hasExport(link: string, name: string): boolean | undefined {
    const found = this.exports(link);
    while (!found.names.has(name)) {
      const next = found.pending.shift();
      if (next === undefined) {
        return found.unknown ? undefined : false;
      }
      const { file, loaded, specifier } = next;
      if (!loaded.esm && isBuiltin(specifier)) {
        // Node.js reads no names of its own modules from CommonJS.
        continue;
      }
      const kind = loaded.esm ? 'import' : 'require';
      const target = this.findRequest(file, loaded, { specifier, kind }, kind);
      // A file that is not found, such as build output, is unknown.
      if (loaded.esm || target === undefined || this.#followsReexport(target)) {
        this.#addExports(target, found, kind);
      }
    }
    return true;
  }

  /** What is known about the exports of `link`. */
  exports(link: string): FoundExports {
    let found = this.#exports.get(link);
    if (found === undefined) {
      found = {
        names: new Set(),
        types: new Set(),
        esm: false,
        commonjs: false,
        unknown: false,
        pending: [],
        visited: new Set(),
      };
      this.#exports.set(link, found);
      this.#addExports(link, found);
    }
    return found;
  }

  #addExports(
    link: string | undefined,
    found: FoundExports,
    reexport?: 'import' | 'require',
  ): void {
    let file: string;
    let loaded: FileExports;
    try {
      // JSON gets an export for each key, and an addon has only the default export.
      if (link === undefined || !SCRIPT_EXTENSIONS.includes(path.extname(link))) {
        found.unknown = true;
        return;
      }
      file = fs.realpathSync(link);
      if (found.visited.has(file)) {
        return;
      }
      found.visited.add(file);
      loaded = readExports(file);
    } catch {
      // `vpx` reports a file that it cannot read or parse.
      found.unknown = true;
      return;
    }
    const { names, types, reexports } = loaded.exports;
    const esm = loaded.esm || (reexport !== 'require' && this.isEsModule(file));
    if (esm && reexport === 'require') {
      // Node.js finds no names in an ES module that CommonJS re-exports.
      return;
    }
    found.commonjs ||= !esm;
    if (reexport === undefined) {
      found.esm = esm;
      if (!esm) {
        found.names.add('default');
      }
    }
    types.forEach((name) => found.types.add(name));
    if (esm && !loaded.esm) {
      // `exports` in an ES module exports nothing.
      return;
    }
    for (const name of names) {
      // `export *` leaves out the default export.
      if (name !== 'default' || reexport === undefined) {
        found.names.add(name);
      }
    }
    for (const specifier of reexports) {
      found.pending.push({ file, loaded, specifier });
    }
  }

  /** Whether `.mts`, `.mjs`, or package.json makes a file an ES module. */
  isEsModule(file: string): boolean {
    return (
      /\.m[jt]s$/.test(file) || (!/\.c[jt]s$/.test(file) && this.#packageType(file) === 'module')
    );
  }

  /** The `type` in the package.json of a file. */
  #packageType(file: string): JsonValue | undefined {
    const directory = path.dirname(file);
    if (!this.#packageTypes.has(directory)) {
      let type: JsonValue | undefined;
      try {
        type = readNearestPackageJson(directory)?.type;
      } catch {
        // A template or a broken package.json must not stop the migration of other scripts.
      }
      this.#packageTypes.set(directory, type);
    }
    return this.#packageTypes.get(directory);
  }
}

type FileExports = Pick<ModuleSyntax, 'esm' | 'compiled' | 'exports'>;

// A package does not change while `vp migrate` reads scripts, and its bundle can be large.
const PACKAGE_EXPORTS = new Map<string, FileExports>();

function readExports(file: string): FileExports {
  if (!NODE_MODULES.test(file) || !/\.[cm]?js$/.test(file)) {
    return readModuleSyntax(file);
  }
  let found = PACKAGE_EXPORTS.get(file);
  if (found === undefined) {
    const source = fs.readFileSync(file, 'utf8');
    const exports = commonjsNames(source);
    found = {
      esm: false,
      compiled: COMPILED_MODULE.test(source),
      exports: { names: [], types: [], reexports: [], ...exports },
    };
    if (exports === undefined) {
      // The list of the exports is much faster than the syntax tree.
      const { hasModuleSyntax, staticExports } = parseSync(file, source).module;
      found.esm = hasModuleSyntax;
      for (const { exportName, moduleRequest } of staticExports.flatMap(({ entries }) => entries)) {
        const kind: string = exportName.kind;
        if (kind !== 'None') {
          found.exports.names.push(exportName.name ?? 'default');
        } else if (moduleRequest) {
          found.exports.reexports.push(moduleRequest.value);
        }
      }
    }
    PACKAGE_EXPORTS.set(file, found);
  }
  return found;
}

/** The exports that Node.js finds in a CommonJS file, or undefined for an ES module. */
function commonjsNames(source: string): Pick<ExportedNames, 'names' | 'reexports'> | undefined {
  try {
    const { exports: names, reexports } = parseCommonjs(source);
    return { names, reexports };
  } catch {
    // Node.js finds no names either in a CommonJS file that its lexer cannot read.
    return undefined;
  }
}

/** The syntax of a file that decides whether it can run as CommonJS or as an ES module. */
interface ModuleSyntax {
  /** `import`, `export`, or `import.meta`, except for types and `import x = require()`. */
  esm: boolean;
  /**
   * An import or export of a type: `vpx` then loads a required file as an ES module when
   * package.json, `.mts`, or the tsconfig `module` makes it one.
   */
  esmTypes: boolean;
  /** `export`, also of a type, or `import.meta`, with which esbuild does not wrap the file. */
  esmOnly: boolean;
  importMeta: boolean;
  /** A CommonJS global that the file does not declare, `export =`, or `import x = require()`. */
  commonjs: boolean;
  /** `module` or `exports` that the file does not declare, or `export =`. */
  commonjsExports: boolean;
  /** Whether a compiler wrote this CommonJS file from an ES module. */
  compiled: boolean;
  /** Whether the file has a decorator. */
  decorators: boolean;
  exports: ExportedNames;
  /** What the file imports, or loads with `require()`. */
  requests: Array<ScriptRequest>;
}

/** What a file exports. */
interface ExportedNames {
  names: Array<string>;
  /** The names that are only types. */
  types: Array<string>;
  /** The files whose exports it has too, as with `export *` or `module.exports = require()`. */
  reexports: Array<string>;
}

interface ScriptRequest {
  specifier: string;
  kind: 'import' | 'import()' | 'require';
  /** Whether a TypeScript file imports only names that its code does not use, as for types. */
  unused?: boolean;
  /** Whether this is `export … from`. */
  exported?: boolean;
  /** The names that the file imports or exports, except for types. */
  names?: Array<string>;
  /** The names that a TypeScript file imports and does not use in its code. */
  unusedNames?: Array<string>;
  /** The imported names whose only use is an `export`. */
  reexported?: Set<string>;
  /** The local name of `* as`, and the properties that the code reads from it. */
  namespace?: string;
  members?: Array<string>;
}

// The files read before, because the scripts of a project often require the same ones.
const MODULE_SYNTAX = new Map<string, { source: string; syntax: ModuleSyntax }>();

function readModuleSyntax(file: string): ModuleSyntax {
  const source = fs.readFileSync(file, 'utf8');
  const known = MODULE_SYNTAX.get(file);
  if (known?.source === source) {
    return known.syntax;
  }
  const syntax = moduleSyntax(file, source);
  MODULE_SYNTAX.set(file, { source, syntax });
  return syntax;
}

function moduleSyntax(file: string, source: string): ModuleSyntax {
  const { program, bindings } = parseSource(file, source);
  const syntax: ModuleSyntax = {
    esm: false,
    esmTypes: false,
    esmOnly: false,
    importMeta: false,
    commonjs: false,
    commonjsExports: false,
    compiled: COMPILED_MODULE.test(source),
    decorators: false,
    exports: esModuleExports(program),
    requests: [],
  };
  const globals: Array<{ name: string; start: number }> = [];
  // The names in code, not in types, and the import that declares each imported name.
  const used = new Set<number>();
  const imports = new Map<
    number,
    { request: ScriptRequest; specifier: ImportDeclarationSpecifier }
  >();
  // The properties that the code reads from a name, and the names in `export { … }`.
  const members = new Map<number, Array<string>>();
  const reexports = new Set<number>();
  let jsx = false;
  // `declare const require: any` describes the global.
  const ambient = new Set<number>();
  const isTypeScript = /\.(?:[cm]?ts|tsx)$/.test(file);
  // A stack, because a long chain of operators nests too deep for recursion.
  const pending: Array<unknown> = [program];
  while (pending.length > 0) {
    const node = pending.pop();
    if (Array.isArray(node)) {
      for (const child of node) {
        pending.push(child);
      }
      continue;
    }
    if (!isNode(node)) {
      continue;
    }
    if ('declare' in node && node.declare) {
      const declarations = node.type === 'VariableDeclaration' ? node.declarations : [node];
      for (const declaration of declarations) {
        if ('id' in declaration && declaration.id) {
          ambient.add(declaration.id.start);
        }
      }
      if (node.type === 'PropertyDefinition') {
        // A decorator of a field without code still runs.
        pending.push(node.decorators);
      }
      continue;
    }
    switch (node.type) {
      case 'TSIndexSignature':
      case 'TSInterfaceDeclaration':
      case 'TSTypeAliasDeclaration':
        continue;
      case 'TSQualifiedName':
        pending.push(node.left);
        continue;
      case 'TSImportEqualsDeclaration':
        if (node.importKind === 'type') {
          continue;
        }
        break;
      case 'ImportDeclaration': {
        const isType = node.importKind === 'type';
        syntax[isType ? 'esmTypes' : 'esm'] = true;
        const request: ScriptRequest = {
          specifier: node.source.value,
          kind: 'import',
          unused: isTypeScript && node.specifiers.length > 0,
        };
        if (!isType) {
          syntax.requests.push(request);
        }
        for (const specifier of node.specifiers) {
          if (isType || (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type')) {
            // `import type module` leaves the global of that name in place.
            ambient.add(specifier.local.start);
          } else {
            imports.set(specifier.local.start, { request, specifier });
          }
        }
        continue;
      }
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        syntax[node.exportKind === 'type' ? 'esmTypes' : 'esm'] = true;
        syntax.esmOnly = true;
        if (node.exportKind === 'type') {
          if (node.type === 'ExportNamedDeclaration') {
            pending.push(node.declaration);
          }
          continue;
        }
        if (node.source) {
          const specifiers = node.type === 'ExportNamedDeclaration' ? node.specifiers : [];
          const names = specifiers
            .filter(({ exportKind }) => exportKind !== 'type')
            .map(({ local }) => propertyName(local))
            .filter((name) => name !== undefined);
          if (specifiers.length === 0 || names.length > 0) {
            syntax.requests.push({
              specifier: node.source.value,
              kind: 'import',
              exported: true,
              names,
            });
          }
          continue;
        }
        break;
      case 'ExportSpecifier':
        if (node.exportKind === 'type') {
          continue;
        }
        reexports.add(node.local.start);
        break;
      case 'ExportDefaultDeclaration':
        syntax[node.declaration.type === 'TSInterfaceDeclaration' ? 'esmTypes' : 'esm'] = true;
        syntax.esmOnly = true;
        break;
      case 'TSModuleBlock':
        // `export` in a namespace adds a property to it.
        for (const statement of node.body) {
          pending.push(
            statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement,
          );
        }
        continue;
      case 'MetaProperty':
        if (node.meta.name === 'import') {
          syntax.esm = true;
          syntax.esmOnly = true;
          syntax.importMeta = true;
        }
        break;
      case 'TSExportAssignment':
        syntax.commonjs = true;
        syntax.commonjsExports = true;
        break;
      case 'CallExpression':
        if (isRequire(node.callee)) {
          addRequest(syntax, 'require', node.arguments[0]);
        }
        break;
      case 'ImportExpression':
        addRequest(syntax, 'import()', node.source);
        break;
      case 'TSExternalModuleReference':
        syntax.commonjs = true;
        addRequest(syntax, 'require', node.expression);
        break;
      case 'Decorator':
        syntax.decorators = true;
        break;
      case 'JSXOpeningElement':
      case 'JSXOpeningFragment':
        jsx = true;
        break;
      case 'JSXIdentifier':
        used.add(node.start);
        break;
      case 'JSXMemberExpression':
        members.set(node.object.start, [node.property.name]);
        break;
      case 'MemberExpression': {
        const name = memberName(node);
        if (name !== undefined) {
          members.set(unwrapTypeExpression(node.object).start, [name]);
        }
        break;
      }
      case 'VariableDeclarator':
        if (node.init && node.id.type === 'ObjectPattern') {
          members.set(
            unwrapTypeExpression(node.init).start,
            node.id.properties
              .map((property) =>
                property.type === 'Property' && !property.computed
                  ? propertyName(property.key)
                  : undefined,
              )
              .filter((name) => name !== undefined),
          );
        }
        break;
      case 'Identifier':
        used.add(node.start);
        if (COMMONJS_GLOBALS.has(node.name)) {
          globals.push(node);
        }
        break;
      default:
        break;
    }
    for (const [property, value] of Object.entries(node)) {
      const isName =
        NAME_PROPERTIES.has(property) ||
        ((property === 'property' || property === 'key') && !('computed' in node && node.computed));
      if (
        !TYPE_PROPERTIES.has(property) &&
        !(isName && isNode(value) && value.type === 'Identifier')
      ) {
        pending.push(value);
      }
    }
  }
  const declared = new Set<number>();
  for (const { start, references } of bindings) {
    const imported = imports.get(start);
    if (imported) {
      const uses = references.filter((reference) => used.has(reference));
      addImportedName(imported, uses, { isTypeScript, members, reexports });
      // JSX can use an imported factory without its name.
      if (jsx || uses.length > 0) {
        imported.request.unused = false;
      }
    }
    if (!ambient.has(start)) {
      declared.add(start);
      references.forEach((reference) => declared.add(reference));
    }
  }
  for (const { name, start } of globals) {
    if (!declared.has(start)) {
      syntax.commonjs = true;
      syntax.commonjsExports ||= name === 'module' || name === 'exports';
    }
  }
  if (!syntax.esm) {
    // CommonJS can still export types.
    syntax.exports = { ...syntax.exports, names: [], reexports: [], ...commonjsNames(source) };
  }
  return syntax;
}

/** Records what a file needs from an import, given the places where its code uses the name. */
function addImportedName(
  { request, specifier }: { request: ScriptRequest; specifier: ImportDeclarationSpecifier },
  uses: ReadonlyArray<number>,
  {
    isTypeScript,
    members,
    reexports,
  }: {
    isTypeScript: boolean;
    members: ReadonlyMap<number, Array<string>>;
    reexports: ReadonlySet<number>;
  },
): void {
  if (specifier.type === 'ImportNamespaceSpecifier') {
    request.namespace = specifier.local.name;
    request.members = uses.flatMap((use) => members.get(use) ?? []);
    return;
  }
  const name =
    specifier.type === 'ImportDefaultSpecifier' ? 'default' : propertyName(specifier.imported);
  if (name === undefined) {
    return;
  }
  if (isTypeScript && uses.length === 0) {
    (request.unusedNames ??= []).push(name);
    return;
  }
  (request.names ??= []).push(name);
  if (uses.length > 0 && uses.every((use) => reexports.has(use))) {
    (request.reexported ??= new Set()).add(name);
  }
}

/** What an ES module exports, apart from the types, which the compilers erase. */
function esModuleExports({ body }: Program): ExportedNames {
  const exports: ExportedNames = { names: [], types: [], reexports: [] };
  // The names at the top level. A name can be both, as with `type A` and `const A`.
  const types = new Set<string>();
  const values = new Set<string>();
  // The top-level name of each export.
  const locals = new Map<string, string>();
  for (const statement of body) {
    switch (statement.type) {
      case 'ExportAllDeclaration':
        if (statement.exported) {
          exports[statement.exportKind === 'type' ? 'types' : 'names'].push(
            propertyName(statement.exported) ?? '',
          );
        } else if (statement.exportKind !== 'type') {
          exports.reexports.push(statement.source.value);
        }
        break;
      case 'ExportDefaultDeclaration':
        addDeclaredNames(statement.declaration, types, values);
        if (statement.declaration.type === 'Identifier') {
          locals.set('default', statement.declaration.name);
        } else {
          exports[statement.declaration.type === 'TSInterfaceDeclaration' ? 'types' : 'names'].push(
            'default',
          );
        }
        break;
      case 'ExportNamedDeclaration':
        for (const { exported, local, exportKind } of statement.specifiers) {
          const name = propertyName(exported) ?? '';
          if (exportKind === 'type' || statement.exportKind === 'type') {
            exports.types.push(name);
          } else if (statement.source) {
            exports.names.push(name);
          } else {
            locals.set(name, propertyName(local) ?? '');
          }
        }
        if (statement.declaration) {
          for (const name of addDeclaredNames(statement.declaration, types, values)) {
            locals.set(name, name);
          }
        }
        break;
      default:
        addDeclaredNames(statement, types, values);
    }
  }
  for (const [name, local] of locals) {
    exports[types.has(local) && !values.has(local) ? 'types' : 'names'].push(name);
  }
  return exports;
}

/** Adds the names that a statement declares to `types` or `values`, and returns them. */
function addDeclaredNames(node: Node, types: Set<string>, values: Set<string>): Array<string> {
  let names: Array<string> = [];
  let isType = 'declare' in node && node.declare === true;
  switch (node.type) {
    case 'TSInterfaceDeclaration':
    case 'TSTypeAliasDeclaration':
      names = [node.id.name];
      isType = true;
      break;
    case 'TSDeclareFunction':
      // Also an overload, whose implementation follows.
      names = node.id ? [node.id.name] : [];
      isType = true;
      break;
    case 'TSModuleDeclaration': {
      // `namespace a.b` declares `a`.
      let id: Node = node.id;
      while (id.type === 'TSQualifiedName') {
        id = id.left;
      }
      names = id.type === 'Identifier' ? [id.name] : [];
      isType = isTypeNamespace(node);
      break;
    }
    case 'TSImportEqualsDeclaration':
      names = [node.id.name];
      isType = node.importKind === 'type';
      break;
    case 'ImportDeclaration':
      // An import without `type` counts as a value, also next to a local type with its name.
      // The check of this file finds a type among these imports.
      for (const specifier of node.specifiers) {
        const isTypeImport =
          node.importKind === 'type' ||
          (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type');
        (isTypeImport ? types : values).add(specifier.local.name);
      }
      break;
    case 'ClassDeclaration':
    case 'FunctionDeclaration':
    case 'TSEnumDeclaration':
      names = node.id ? [node.id.name] : [];
      break;
    case 'VariableDeclaration':
      names = node.declarations.flatMap(({ id }) => patternNames(id));
      break;
    default:
      break;
  }
  names.forEach((name) => (isType ? types : values).add(name));
  return names;
}

/** Whether a namespace has no code, so that compilers erase it. */
function isTypeNamespace({
  body,
  declare,
}: Extract<Node, { type: 'TSModuleDeclaration' }>): boolean {
  return (
    declare ||
    body?.type !== 'TSModuleBlock' ||
    body.body.every((statement) => {
      const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
      return (
        node?.type === 'TSInterfaceDeclaration' ||
        node?.type === 'TSTypeAliasDeclaration' ||
        (node?.type === 'TSModuleDeclaration' && isTypeNamespace(node))
      );
    })
  );
}

/** The names in a pattern, also those of keys and in default values. */
function patternNames(node: unknown): Array<string> {
  if (Array.isArray(node)) {
    return node.flatMap(patternNames);
  }
  if (!isNode(node)) {
    return [];
  }
  return node.type === 'Identifier' ? [node.name] : patternNames(Object.values(node));
}

/** `module`, also in `(module as any)`. */
function isModuleObject(node: Node): boolean {
  node = unwrapTypeExpression(node);
  return node.type === 'Identifier' && node.name === 'module';
}

/** `require`, also a local one from `createRequire()`, or `module.require`. */
function isRequire(callee: Node): boolean {
  callee = unwrapTypeExpression(callee);
  return callee.type === 'MemberExpression'
    ? memberName(callee) === 'require' && isModuleObject(callee.object)
    : callee.type === 'Identifier' && callee.name === 'require';
}

function addRequest(
  { requests }: ModuleSyntax,
  kind: ScriptRequest['kind'],
  argument: Node | undefined,
): void {
  argument &&= unwrapTypeExpression(argument);
  const specifier =
    argument?.type === 'TemplateLiteral' && argument.expressions.length === 0
      ? argument.quasis[0].value.cooked
      : isString(argument)
        ? argument.value
        : undefined;
  if (specifier) {
    requests.push({ specifier, kind });
  }
}

/** Whether a JSDoc type annotation or import tag needs tsx's declarations. */
function jsdocUsesTsx(value: string): boolean {
  if (!value.startsWith('*')) {
    return false;
  }
  const text = value
    .replaceAll(/^\s*\* ?/gm, '')
    .replaceAll(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '');
  for (const match of text.matchAll(JSDOC_TYPE_TAG)) {
    const [tag, name] = match;
    if (jsdocTagUsesTsx(name, text.slice(match.index + tag.length))) {
      return true;
    }
  }
  return false;
}

function jsdocTagUsesTsx(name: string, body: string): boolean {
  if (name === 'import') {
    return TSX_JSDOC_IMPORT.test(body);
  }
  // Parameter and property types can follow the name, including an optional
  // name with a default value. Defaults themselves are not type expressions.
  if (/^(?:arg|argument|param|prop|property)$/.test(name) && !body.startsWith('{')) {
    const end = body.startsWith('[')
      ? jsdocDelimitedEnd(body)
      : JSDOC_PARAMETER_NAME.exec(body)?.[0].length;
    if (end === undefined) {
      return false;
    }
    body = body.slice(end).trimStart();
  }
  if (body.startsWith('{')) {
    const end = jsdocDelimitedEnd(body);
    if (end === undefined) {
      return false;
    }
    if (TSX_IMPORT_TYPE.test(body.slice(0, end))) {
      return true;
    }
    body = body.slice(end).trimStart();
  } else if (/^(?:type|this|enum|augments|extends|implements)$/.test(name)) {
    return jsdocUnbracedTypeUsesTsx(body);
  }
  if (name !== 'template') {
    return false;
  }
  // A constraint is followed by a comma-separated list of required names and
  // bracketed defaults. Stop at the first description, not the first name.
  while (body) {
    const hasDefault = body.startsWith('[');
    const end = hasDefault
      ? jsdocDelimitedEnd(body)
      : JSDOC_TEMPLATE_PARAMETER_NAME.exec(body)?.[0].length;
    if (end === undefined) {
      return false;
    }
    if (hasDefault && TSX_IMPORT_TYPE.test(body.slice(0, end))) {
      return true;
    }
    body = body.slice(end).trimStart();
    if (!body.startsWith(',')) {
      return false;
    }
    body = body.slice(1).trimStart();
  }
  return false;
}

/** End of a braced type or bracketed name/default, excluding trailing prose. */
function jsdocDelimitedEnd(body: string): number | undefined {
  const open = body[0];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  // Quoted types and defaults can contain braces or brackets.
  for (const token of body.matchAll(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[{}[\]]/g,
  )) {
    if (token[0] === open) {
      depth++;
    } else if (token[0] === close && --depth === 0) {
      return token.index + 1;
    }
  }
  return undefined;
}

/** Find the complete unbraced type before a tag's description or the next tag. */
function jsdocUnbracedTypeUsesTsx(body: string): boolean {
  if (!TSX_IMPORT_TYPE.test(body)) {
    return false;
  }
  // Wrapping the candidate in parentheses requires exactly one type. Try the
  // longest prefix first so unions and types with spaces are not cut short.
  const boundaries = Array.from(body.matchAll(/\s+|$/g)).toReversed();
  for (const boundary of boundaries) {
    const type = body.slice(0, boundary.index);
    if (parseSync('jsdoc.ts', `type T = (${type});`).errors.length > 0) {
      continue;
    }
    if (TSX_IMPORT_TYPE.test(type)) {
      return true;
    }
    // An unsupported JSDoc type can follow a valid prefix, for example
    // `null | function(import('tsx/esm/api').RegisterOptions): void`.
    const rest = body.slice(boundary.index).trimStart();
    return /^(?:[|&<.([?!:]|extends\b|is\b)/.test(rest) && TSX_IMPORT_TYPE.test(rest);
  }
  // Keep the dependency for JSDoc-only syntax that the TS parser cannot read.
  return true;
}

/** Whether source code or JSDoc types still need tsx. */
function codeUsesTsx(content: string, file: string): boolean {
  // Only parse files with a possible reference. Regex-based comment stripping can
  // mistake a regex literal for a comment and hide a real import of tsx.
  if (!content.includes('tsx')) {
    return false;
  }
  // Framework components need their own parsers. Keep the conservative text scan.
  if (!SCRIPT_EXTENSIONS.includes(path.extname(file))) {
    return TSX_CODE_REFERENCE.test(content);
  }
  const parsed = parseSync(file, content);
  if (parsed.errors.length > 0) {
    return TSX_CODE_REFERENCE.test(content);
  }
  const isJavaScript = /\.(?:[cm]?js|jsx)$/.test(file);
  let codeWithoutComments = '';
  let offset = 0;
  for (const comment of parsed.comments) {
    if (isJavaScript && comment.type === 'Block' && jsdocUsesTsx(comment.value)) {
      return true;
    }
    codeWithoutComments += `${content.slice(offset, comment.start)} `;
    offset = comment.end;
  }
  return TSX_CODE_REFERENCE.test(codeWithoutComments + content.slice(offset));
}

export async function confirmTsxMigration(interactive: boolean): Promise<boolean> {
  if (interactive) {
    return await promptConfirm({
      message:
        'Migrate tsx scripts to Vite+?\n  ' +
        styleText(
          'gray',
          '`tsx <file>` becomes `vpx <file>`, `tsx watch` becomes `vpx --watch`, and `node --import tsx` uses `vite-plus/register`. The tsx dependency is removed once nothing uses it.',
        ),
      initialValue: true,
    });
  }
  promptLog.info('tsx scripts detected. Auto-migrating to Vite+...');
  return true;
}
