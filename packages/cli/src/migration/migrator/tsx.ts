import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { styleText } from 'node:util';

import type { Node } from '@oxc-project/types';
import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';

import { parseSync, ResolverFactory } from '../../../binding/index.js';
import type { WorkspacePackage } from '../../types/index.ts';
import { confirm as promptConfirm } from '../../utils/cli-prompts.ts';
import { readNearestPackageJson } from '../../utils/package.ts';
import { SCRIPT_EXTENSIONS, WATCH_OPTIONS_WITH_VALUE } from '../../vpx-script.ts';
import { isString, memberName, parseSource, unwrapTypeExpression } from '../ast-utils.ts';
import type {
  ScriptLoad,
  ScriptRunnerCommandRewrite,
  ScriptRunnerDetectionOptions,
  ScriptRunnerMigration,
} from '../migrator.ts';
import {
  detectScriptRunnerProject,
  migrateScriptRunnerToVpx,
  rewriteScriptRunnerCommand,
} from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import { isNode } from '../vitest-v5/ast.ts';
import { MODULE_REFERENCE_START } from './shared.ts';

// tsx in command position: `tsx a.ts`, `npx tsx`, `--import tsx`, `--import=tsx`,
// `-r tsx/cjs`, `node_modules\.bin\tsx.cmd`, or inside a quoted command, in any case, as
// Windows finds `TSX`. Not `.tsx` files or packages such as `tsx-foo`.
const TSX_COMMAND =
  /(?:^|[\s;&|("'=/\\`])tsx(?:\.(?:cmd|exe|ps1))?(?:\/(?:esm|cjs))?(?=$|[\s;&|)"'`])/i;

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
const TSX_LOADER_FLAG =
  /(?:(?:--import|--loader|--experimental-loader|--require|-r)[= \t]+|(?<![\w-])(?:import|loader|experimental-loader|require)=)['"]?tsx(?:\/(?:esm|cjs))?(?![\w./-])/;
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
    /(?:^|[\s;&|("'=/\\`])tsx(?:\.(?:cmd|exe|ps1))?(?:\/(?:esm|cjs))?['"]?(?:[ \t]+\S|[ \t]*$)/
      .source,
    TSX_LOADER_FLAG.source,
  ].join('|'),
  'm',
);
// A config string that runs or loads tsx; see `jsonUsesTsx`.
const TSX_CONFIG_VALUE = new RegExp(
  [
    /(?:^|[\s;&|("'=/\\`])tsx(?:\.(?:cmd|exe|ps1))?[ \t]+\S/.source,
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
const RELATIVE_REQUEST = /^\.\.?(?:\/|$)/;
// How the loader finds the file that a `require()` names.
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
    symlinks: false,
  },
  // In a compiled `.js` file: the same, but a file that the request names comes first.
  compiled: {
    extensionAlias: {
      '.js': ['.js', '.ts', '.tsx', '.jsx'],
      '.jsx': ['.jsx', '.tsx', '.ts', '.js'],
      '.mjs': ['.mjs', '.mts'],
      '.cjs': ['.cjs', '.cts'],
    },
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs', '.json', '.node'],
    symlinks: false,
  },
  // In other JavaScript: what Node.js finds, with the extensions that the loader registers.
  node: {
    extensions: ['.js', '.json', '.node', '.jsx', '.ts', '.tsx', '.mjs', '.mts', '.cjs', '.cts'],
    symlinks: false,
  },
};
// The mark that tsc, Babel, and esbuild set on `exports` when they compile an ES module.
const COMPILED_MODULE = /\bexports\.__esModule\s*=[^=]|,\s*['"]__esModule['"]\s*,/;
// The tsconfig `module` values that oxc-node's `is_es_module_setting()` accepts.
const ES_MODULE_SETTING = /^(?:es6|es2015|es2020|es2022|esnext)$/i;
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
  scriptKeepReason: (cwd, script, load) =>
    typescriptScriptKeepReason(cwd, script, { ...load, wrapsExports: true }),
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
) {
  const result = migrateScriptRunnerToVpx(TSX_RUNNER, rootDir, packages, report);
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

/**
 * Why `vpx` would fail on a script that tsx runs, judged from its source and from the files
 * that it loads with a relative `require()`. tsx compiles ES module syntax to CommonJS in a
 * `.cts` or `.cjs` file and in a package without `"type": "module"`. `vpx` rejects ES module
 * syntax in `.cts` and `.cjs` files, and runs the other files as ES modules, so `__dirname`,
 * `__filename`, and `require` are not defined. A tsconfig `module` such as `esnext` makes
 * `vpx` run every `.ts` and `.tsx` script as an ES module; tsx does not read that option.
 * In an ES module, such as an `.mts` file, only tsx defines `module` and `exports`.
 */
export function typescriptScriptKeepReason(
  cwd: string | undefined,
  script: string,
  { required, tsconfig, wrapsExports }: ScriptCheck,
): string | undefined {
  // A glob is not checked: its files can differ when the command runs.
  if (cwd === undefined || /[*?[{]/.test(script)) {
    return undefined;
  }
  const findScript = createScriptFinder();
  let entry: string | undefined;
  if (SCRIPT_EXTENSIONS.some((extension) => script.endsWith(extension))) {
    entry = script.startsWith('~/')
      ? path.join(os.homedir(), script.slice(2))
      : path.resolve(cwd, script);
    // A file that an earlier command generates cannot be checked yet.
    if (!fs.existsSync(entry)) {
      return `\`${script}\` does not exist yet, so vp migrate cannot check it`;
    }
  } else {
    // A preload such as `./setup`, which `--import` looks up as an ES module does.
    entry = findScript(cwd, script, required ? 'node' : 'source');
    if (entry === undefined) {
      return undefined;
    }
  }
  tsconfig &&= path.resolve(cwd, tsconfig);
  // This list grows with the files that each file requires.
  const pending = [{ link: entry, name: `\`${script}\``, required }];
  const checked = new Set<string>();
  for (const { link, name, required } of pending) {
    let file: string;
    let syntax: ModuleSyntax;
    try {
      // Node.js runs the target of a symbolic link, with the configuration around the target.
      file = fs.realpathSync(link);
      // The loader has other rules for a required file in a dependency.
      if (
        checked.has(file) ||
        !SCRIPT_EXTENSIONS.includes(path.extname(file)) ||
        (required && NODE_MODULES.test(file))
      ) {
        continue;
      }
      checked.add(file);
      syntax = readModuleSyntax(file);
    } catch {
      // `vpx` reports a file that it cannot read or parse.
      continue;
    }
    const reason = fileKeepReason(file, name, syntax, { required, tsconfig, wrapsExports });
    if (reason) {
      return reason;
    }
    const directory = path.dirname(file);
    const resolution = resolutionFrom(file, syntax);
    for (const request of syntax.requests) {
      const helper = findScript(directory, request, resolution);
      if (helper !== undefined) {
        const helperName = path.relative(directory, helper).split(path.sep).join('/');
        pending.push({
          link: helper,
          name: `\`${helperName}\`, which \`${path.basename(file)}\` requires,`,
          required: true,
        });
      }
    }
  }
  return undefined;
}

/** Why `vpx` would fail on one file, which the reason calls `name`. */
function fileKeepReason(
  file: string,
  name: string,
  syntax: ModuleSyntax,
  { required, tsconfig, wrapsExports }: ScriptCheck,
): string | undefined {
  if (syntax.esm && /\.c[jt]s$/.test(file)) {
    let fix = `rename it to .m${file.slice(-2)}`;
    if (required) {
      fix = file.endsWith('.cts')
        ? 'write it with `import x = require()` and `export =`'
        : 'write it with `require()` and `module.exports`';
    }
    return `${name} uses import or export, which \`vpx\` does not compile to CommonJS; ${fix}`;
  }
  const isEsModule = /\.m[jt]s$/.test(file) || inEsModulePackage(file);
  const fix =
    /\.m?ts$/.test(file) && !syntax.esm
      ? 'rename it to .cts, or use import and export'
      : 'use import and export';
  if (!required && isEsModule) {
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
    // For a file that `require()` loads, the tsconfig decides only when the file imports or
    // exports a type.
    if ((!required || syntax.esmTypes) && /\.tsx?$/.test(file) && emitsEsModules(file, tsconfig)) {
      return `${name} uses CommonJS globals such as __dirname, require, or module.exports, and its tsconfig \`module\` makes \`vpx\` run it as an ES module; ${fix}`;
    }
  }
  return undefined;
}

/** How the loader finds the files that `file` requires. */
function resolutionFrom(file: string, { compiled }: ModuleSyntax): keyof typeof RESOLUTION {
  if (/\.(?:[cm]?ts|[jt]sx)$/.test(file)) {
    return 'source';
  }
  return compiled && file.endsWith('.js') ? 'compiled' : 'node';
}

/** Create a function that finds the file a relative `require()` or a preload loads. */
function createScriptFinder(): (
  directory: string,
  request: string,
  resolution: keyof typeof RESOLUTION,
) => string | undefined {
  const resolvers: Partial<Record<keyof typeof RESOLUTION, ResolverFactory>> = {};
  const find = (directory: string, request: string, resolution: keyof typeof RESOLUTION) =>
    (resolvers[resolution] ??= new ResolverFactory(RESOLUTION[resolution])).sync(directory, request)
      .path;
  return (directory, request, resolution) => {
    if (resolution !== 'node') {
      return find(directory, request, resolution);
    }
    // Node.js takes `.` and `..` for directories, also next to a file such as `../a.js`.
    const directoryRequest = request.replace(/(^|\/)(\.\.?)$/, '$1$2/');
    // The loader looks for a source when Node.js finds nothing.
    return find(directory, directoryRequest, 'node') ?? find(directory, request, 'source');
  };
}

/** Whether package.json makes a `.js` or `.ts` file an ES module. */
function inEsModulePackage(file: string): boolean {
  try {
    return readNearestPackageJson(path.dirname(file))?.type === 'module';
  } catch {
    // A template or a broken package.json must not stop the migration of other scripts.
    return false;
  }
}

/** Whether the tsconfig for a script, `selected` or else the one that owns it, emits ES modules. */
function emitsEsModules(file: string, selected: string | undefined): boolean {
  try {
    const module = new ResolverFactory({
      tsconfig: selected ? { configFile: selected } : 'auto-strict',
    }).findTsconfigSync(file)?.tsconfig.compilerOptions.module;
    return module !== undefined && ES_MODULE_SETTING.test(module);
  } catch {
    // The loader ignores a tsconfig that it cannot read.
    return false;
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
  /** A CommonJS global that the file does not declare, `export =`, or `import x = require()`. */
  commonjs: boolean;
  /** `module` or `exports` that the file does not declare, or `export =`. */
  commonjsExports: boolean;
  /** Whether a compiler wrote this CommonJS file from an ES module. */
  compiled: boolean;
  /** The relative files that `require()` calls name. */
  requests: Array<string>;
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
    commonjs: false,
    commonjsExports: false,
    compiled: COMPILED_MODULE.test(source),
    requests: [],
  };
  const globals: Array<{ name: string; start: number }> = [];
  // `declare const require: any` describes the global.
  const ambient = new Set<number>();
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
      case 'ImportDeclaration':
        syntax[node.importKind === 'type' ? 'esmTypes' : 'esm'] = true;
        // `import type module` leaves the global of that name in place.
        for (const specifier of node.specifiers) {
          if (
            node.importKind === 'type' ||
            (specifier.type === 'ImportSpecifier' && specifier.importKind === 'type')
          ) {
            ambient.add(specifier.local.start);
          }
        }
        continue;
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        syntax[node.exportKind === 'type' ? 'esmTypes' : 'esm'] = true;
        syntax.esmOnly = true;
        if (node.source) {
          continue;
        }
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
        }
        break;
      case 'TSExportAssignment':
        syntax.commonjs = true;
        syntax.commonjsExports = true;
        break;
      case 'CallExpression':
        if (isRequire(node.callee)) {
          addRequest(syntax, node.arguments[0]);
        }
        break;
      case 'TSExternalModuleReference':
        syntax.commonjs = true;
        addRequest(syntax, node.expression);
        break;
      case 'Identifier':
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
  return syntax;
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

function addRequest({ requests }: ModuleSyntax, argument: Node | undefined): void {
  argument &&= unwrapTypeExpression(argument);
  const request =
    argument?.type === 'TemplateLiteral' && argument.expressions.length === 0
      ? argument.quasis[0].value.cooked
      : isString(argument)
        ? argument.value
        : undefined;
  if (request && RELATIVE_REQUEST.test(request)) {
    requests.push(request);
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
