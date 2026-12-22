// Whether a Vite config reads a variable of the env files when it loads. The
// import of `@varlock/vite-integration` put the variables into `process.env`
// before the config ran. The integration that Vite+ adds does it after that.

import fs from 'node:fs';
import path from 'node:path';

import type { Node, ObjectAssignmentTarget, ObjectPattern } from '@oxc-project/types';

import { ResolverFactory } from '../../../binding/index.js';
import { itemNames } from '../../dotenv/schema-items.ts';
import { realPath, varlockLoadPaths } from '../../dotenv/varlock.ts';
import { displayRelative } from '../../utils/path.ts';
import { isString, memberName, propertyName } from '../ast-utils.ts';
import { importedName, SourceEditor } from '../vitest-v5/ast.ts';

const VARLOCK_ENV = 'varlock/env';
/** The modules whose `loadEnv` returns the process environment with the env files. */
const LOAD_ENV_MODULES = new Set(['vite', 'vite-plus']);
const PROCESS_MODULES = new Set(['node:process', 'process']);
/** The most modules that the scan reads for one config. */
const MODULE_LIMIT = 100;

const SCRIPT_EXTENSIONS = ['.ts', '.mts', '.cts', '.tsx', '.js', '.mjs', '.cjs', '.jsx'];
const IMPORT_DECORATOR = /^#.*@import\b/m;
/** An import of a file: a path, or `#name` from the `imports` in package.json. */
const FILE_IMPORT = /^[./#]/;
/** The package in an import, such as `@acme/config` in `@acme/config/vite`. */
const PACKAGE_NAME = /^(?:@[^/]+\/)?[^/]+/;

interface LoadedKeys {
  keys: Set<string>;
  /** Whether an env file imports other files, which can set more variables. */
  importsFiles: boolean;
}

/** The env files that varlock can load in `root`: those of each `varlock.loadPath` entry, or of `root`. */
function envFiles(root: string): Array<string> {
  return (varlockLoadPaths(root) ?? [root]).flatMap((entry) => {
    try {
      return fs
        .readdirSync(entry)
        .filter((name) => name.startsWith('.env'))
        .map((name) => path.join(entry, name));
    } catch {
      // A `loadPath` entry that names a file.
      return [entry];
    }
  });
}

/** The variables that the env files in `root` set, which varlock writes into `process.env`. */
function loadedKeys(root: string): LoadedKeys {
  const keys = new Set<string>();
  let importsFiles = false;
  for (const file of envFiles(root)) {
    let content: string;
    try {
      content = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    importsFiles ||= IMPORT_DECORATOR.test(content);
    for (const key of itemNames(content)) {
      keys.add(key);
    }
  }
  return { keys, importsFiles };
}

/** Whether `node` is `process`: the global one, or the default import of `node:process`. */
function isProcess(editor: SourceEditor, node: Node): boolean {
  if (node.type !== 'Identifier') {
    // `globalThis.process`
    return memberName(node) === 'process';
  }
  const declaration = editor.binding(node)?.declaration;
  const parent = declaration && editor.parent(declaration);
  return declaration?.type === 'ImportDefaultSpecifier' && parent?.type === 'ImportDeclaration'
    ? PROCESS_MODULES.has(parent.source.value)
    : node.name === 'process';
}

/** Whether `node` is the property `env` in `const { env } = process`. */
function isDestructuredEnv(editor: SourceEditor, node: Node): boolean {
  const pattern = editor.parent(node);
  const declarator = pattern && editor.parent(pattern);
  return (
    node.type === 'Property' &&
    !node.computed &&
    propertyName(node.key) === 'env' &&
    declarator?.type === 'VariableDeclarator' &&
    declarator.id === pattern &&
    declarator.init !== null &&
    isProcess(editor, declarator.init)
  );
}

/** Whether `node` is `process.env`, `import.meta.env`, or a variable with the `env` of `process`. */
function isEnvObject(editor: SourceEditor, node: Node): boolean {
  if (importedName(editor, node, PROCESS_MODULES) === 'env') {
    return true;
  }
  if (node.type === 'Identifier') {
    const declaration = editor.binding(node)?.declaration;
    return declaration !== undefined && isDestructuredEnv(editor, declaration);
  }
  return (
    node.type === 'MemberExpression' &&
    memberName(node) === 'env' &&
    (node.object.type === 'MetaProperty' || isProcess(editor, node.object))
  );
}

/** The keys that `pattern` reads from an object, `undefined` for one that the scan cannot tell. */
function patternKeys({
  properties,
}: ObjectPattern | ObjectAssignmentTarget): Array<string | undefined> {
  return properties.map((property) =>
    property.type === 'Property' && !property.computed ? propertyName(property.key) : undefined,
  );
}

/** What the code reads from an env object. */
interface EnvAccess {
  keys: Array<string | undefined>;
  /** Whether the code also sets the variable, as `??=` does. */
  sets: boolean;
}

/** What the code reads from the env object `node`, or `undefined` when it only sets or deletes. */
function envAccess(editor: SourceEditor, node: Node): EnvAccess | undefined {
  let target = editor.withType(node);
  let parent = editor.parent(target);
  let keys: EnvAccess['keys'] = [undefined];
  if (parent?.type === 'MemberExpression' && parent.object === target) {
    keys = [memberName(parent)];
    target = editor.withType(parent);
    parent = editor.parent(target);
  } else if (
    parent?.type === 'VariableDeclarator' &&
    parent.init === target &&
    parent.id.type === 'ObjectPattern'
  ) {
    keys = patternKeys(parent.id);
  }
  if (parent?.type === 'UnaryExpression' && parent.operator === 'delete') {
    return undefined;
  }
  if (parent?.type !== 'AssignmentExpression' || parent.left !== target) {
    return { keys, sets: false };
  }
  return parent.operator === '=' ? undefined : { keys, sets: true };
}

/**
 * The name of the function with `node` in an object, such as a hook of a
 * plugin. Most of these run after Vite+ loads the values, but some do not.
 */
function objectFunction(editor: SourceEditor, node: Node): string | undefined {
  let current = editor.functionParent(node);
  while (current !== undefined) {
    const property = editor.parent(editor.withType(current));
    if (property?.type === 'Property' && property.kind === 'init') {
      return propertyName(property.key) ?? editor.text(property.key);
    }
    current = editor.functionParent(current);
  }
  return undefined;
}

/** What the scan found in one module. */
interface ModuleUse {
  /** What reads a variable that varlock loads. */
  read?: string;
  /** Why the module can read one, when the scan cannot tell. */
  unsure?: string;
  /** The specifiers that the module imports at run time. */
  imports: Array<string>;
}

/** The env reads of the module in `editor`, which the texts call `name`. */
function moduleUse(editor: SourceEditor, name: string, loaded: LoadedKeys): ModuleUse {
  const use: ModuleUse = { imports: [] };
  const follow = (node: { source: Node | null; importKind?: string; exportKind?: string }) => {
    if (!isString(node.source) || node.importKind === 'type' || node.exportKind === 'type') {
      return;
    }
    if (node.source.value === VARLOCK_ENV) {
      use.read ??= `${name} imports \`${VARLOCK_ENV}\``;
    } else {
      use.imports.push(node.source.value);
    }
  };
  const addAccess = (node: Node, object: string, { keys, sets }: EnvAccess) => {
    const key = keys.find((candidate) => candidate !== undefined && loaded.keys.has(candidate));
    const caller = objectFunction(editor, node);
    if (key !== undefined && sets) {
      use.unsure ??= `${name} reads and sets \`${object}.${key}\``;
    } else if (key !== undefined && caller !== undefined) {
      use.unsure ??= `${name} reads \`${object}.${key}\` in the function \`${caller}\``;
    } else if (key !== undefined) {
      use.read ??= `${name} reads \`${object}.${key}\``;
    } else if (keys.includes(undefined)) {
      use.unsure ??= `${name} uses \`${object}\` without a fixed variable name`;
    } else if (loaded.importsFiles && keys.length > 0) {
      use.unsure ??= `${name} reads \`${object}.${keys[0]}\`, which an imported env file can set`;
    }
  };
  const visit = (node: Node) => {
    const declaration = editor.binding(node)?.declaration;
    if (declaration !== undefined && declaration === editor.parent(node)) {
      return;
    }
    if (importedName(editor, node, LOAD_ENV_MODULES) === 'loadEnv') {
      use.unsure ??= `${name} calls \`loadEnv\``;
    }
    const access = isEnvObject(editor, node) ? envAccess(editor, node) : undefined;
    if (access !== undefined) {
      addAccess(node, editor.text(node), access);
    }
  };
  editor.visit({
    ImportDeclaration: follow,
    ExportNamedDeclaration: follow,
    ExportAllDeclaration: follow,
    ImportExpression: follow,
    MemberExpression: visit,
    Identifier: visit,
    ObjectPattern(pattern) {
      // `const { env: { PORT } } = process`
      const property = editor.parent(pattern);
      if (property !== undefined && isDestructuredEnv(editor, property)) {
        addAccess(pattern, 'process.env', { keys: patternKeys(pattern), sets: false });
      }
    },
  });
  return use;
}

/** How a Vite config uses the variables that varlock loads. */
export interface EnvUse {
  /** What uses them, as a sentence about the config, such as ``it reads `process.env.PORT` ``. */
  reason: string;
  /**
   * The scan found no sure read of a loaded variable, but cannot rule one out: a
   * computed key, the whole env object, `loadEnv`, a function that can run
   * later, a module that it cannot find or parse, or more modules than it reads.
   */
  unsure: boolean;
}

/**
 * How the `config` reads a variable of the env files in `dir` when it loads,
 * or `undefined` when it reads none. The scan follows the imports of files and
 * of the workspace packages `packageNames`, and leaves out all other packages.
 */
export function configEnvUse(
  config: SourceEditor,
  dir: string,
  packageNames: ReadonlySet<string>,
): EnvUse | undefined {
  const loaded = loadedKeys(dir);
  const resolver = new ResolverFactory({
    extensions: SCRIPT_EXTENSIONS,
    // TypeScript resolves a JavaScript extension to the source file.
    extensionAlias: {
      '.js': ['.ts', '.tsx', '.js'],
      '.mjs': ['.mts', '.mjs'],
      '.cjs': ['.cts', '.cjs'],
      '.jsx': ['.tsx', '.jsx'],
    },
    conditionNames: ['node', 'import', 'module-sync', 'default'],
  });
  const files = new Set([config.file]);
  let unsure: string | undefined;
  for (const file of files) {
    const name = file === config.file ? 'it' : displayRelative(file, realPath(process.cwd()));
    let editor = config;
    if (file !== config.file) {
      try {
        editor = new SourceEditor(file, fs.readFileSync(file, 'utf8'));
      } catch {
        unsure ??= `the migration cannot parse ${name}`;
        continue;
      }
    }
    const use = moduleUse(editor, name, loaded);
    if (use.read !== undefined) {
      return { reason: use.read, unsure: false };
    }
    unsure ??= use.unsure;
    for (const specifier of use.imports) {
      if (
        !FILE_IMPORT.test(specifier) &&
        !packageNames.has(PACKAGE_NAME.exec(specifier)?.[0] ?? '')
      ) {
        continue;
      }
      const target = resolver.sync(path.dirname(file), specifier).path;
      if (target === undefined) {
        // A generated file, or a package that no install linked or that has no build output yet.
        unsure ??= `${name} imports \`${specifier}\`, which the migration cannot find`;
      } else if (
        SCRIPT_EXTENSIONS.includes(path.extname(target)) &&
        !target.split(path.sep).includes('node_modules')
      ) {
        if (files.size < MODULE_LIMIT) {
          files.add(target);
        } else if (!files.has(target)) {
          unsure ??= `it imports more than ${MODULE_LIMIT} modules`;
        }
      }
    }
  }
  return unsure === undefined ? undefined : { reason: unsure, unsure: true };
}
