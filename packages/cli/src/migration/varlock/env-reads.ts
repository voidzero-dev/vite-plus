import fs from 'node:fs';
import path from 'node:path';

import type { Node } from '@oxc-project/types';

import { walk } from '../../dotenv/config-edit.ts';
import { varlockLoadPaths } from '../../dotenv/varlock.ts';
import { displayRelative } from '../../utils/path.ts';
import { isString, parseSource, propertyName } from '../ast-utils.ts';

const VARLOCK_ENV = 'varlock/env';
/** The modules whose `loadEnv` returns the process environment with the env files. */
const LOAD_ENV_MODULES = new Set(['vite', 'vite-plus']);
/** The most local modules that the scan reads for one config. */
export const LOCAL_MODULE_LIMIT = 100;

const SCRIPT_EXTENSIONS = ['.ts', '.mts', '.cts', '.tsx', '.js', '.mjs', '.cjs', '.jsx'];
/** TypeScript resolves a JavaScript extension in a specifier to these source extensions. */
const SOURCE_EXTENSIONS = new Map([
  ['.js', ['.ts', '.tsx']],
  ['.mjs', ['.mts']],
  ['.cjs', ['.cts']],
  ['.jsx', ['.tsx']],
]);

const ENV_FILE_ITEM = /^(?:export[ \t]+)?([A-Za-z_][\w.-]*)[ \t]*=/;
const IMPORT_DECORATOR = /^#.*@import\b/m;

interface LoadedKeys {
  keys: Set<string>;
  /** Whether an env file imports other files, which can set more variables. */
  importsFiles: boolean;
}

function readFile(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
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
    const content = readFile(file) ?? '';
    importsFiles ||= IMPORT_DECORATOR.test(content);
    for (const line of content.split('\n')) {
      const key = ENV_FILE_ITEM.exec(line)?.[1];
      if (key !== undefined) {
        keys.add(key);
      }
    }
  }
  return { keys, importsFiles };
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The script file that the relative `specifier` in the module `from` names, when it has one. */
function resolveLocalModule(from: string, specifier: string): string | undefined {
  const target = path.resolve(path.dirname(from), specifier);
  const extension = path.extname(target);
  const candidates = [
    target,
    ...(SOURCE_EXTENSIONS.get(extension) ?? []).map(
      (source) => target.slice(0, -extension.length) + source,
    ),
    ...SCRIPT_EXTENSIONS.map((other) => target + other),
    ...SCRIPT_EXTENSIONS.map((other) => path.join(target, `index${other}`)),
  ];
  return candidates.find(
    (candidate) => SCRIPT_EXTENSIONS.includes(path.extname(candidate)) && isFile(candidate),
  );
}

/** Whether `node` is `process.env` or `import.meta.env`. */
function isEnvObject(node: Node): boolean {
  if (node.type !== 'MemberExpression' || node.computed || propertyName(node.property) !== 'env') {
    return false;
  }
  const { object } = node;
  return (
    (object.type === 'Identifier' && object.name === 'process') ||
    (object.type === 'MetaProperty' &&
      object.meta.name === 'import' &&
      object.property.name === 'meta')
  );
}

interface ModuleEnvUse {
  /** The module reads a variable that varlock loads. */
  reads: boolean;
  /** Why the scan cannot tell which variables the module reads, when it cannot. */
  unknown?: string;
  /** The relative specifiers that the module imports. */
  imports: Array<string>;
}

function moduleEnvUse(file: string, source: string, loaded: LoadedKeys): ModuleEnvUse {
  const use: ModuleEnvUse = { reads: false, imports: [] };
  const name = displayRelative(file);
  const readsKey = (key: string, object: string) => {
    if (loaded.keys.has(key)) {
      use.reads = true;
    } else if (loaded.importsFiles) {
      use.unknown ??= `${name} reads \`${object}.${key}\`, and an env file imports other files, which can declare it`;
    }
  };
  const importsModule = (module: Node | null | undefined) => {
    if (!isString(module)) {
      return;
    }
    if (module.value === VARLOCK_ENV) {
      use.reads = true;
    } else if (module.value.startsWith('.')) {
      use.imports.push(module.value);
    }
  };
  let program: Node;
  try {
    ({ program } = parseSource(file, source));
  } catch {
    return { ...use, unknown: `the migration cannot parse ${name}` };
  }
  walk(program, (node, parent) => {
    switch (node.type) {
      case 'ImportDeclaration':
        if (node.importKind === 'type') {
          return;
        }
        importsModule(node.source);
        if (
          LOAD_ENV_MODULES.has(node.source.value) &&
          node.specifiers.some(
            (specifier) =>
              specifier.type === 'ImportSpecifier' &&
              specifier.importKind !== 'type' &&
              propertyName(specifier.imported) === 'loadEnv',
          )
        ) {
          use.unknown ??= `${name} calls \`loadEnv\``;
        }
        return;
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        if (node.exportKind !== 'type') {
          importsModule(node.source);
        }
        return;
      case 'ImportExpression':
        importsModule(node.source);
        return;
      case 'MemberExpression':
        break;
      default:
        return;
    }
    if (!isEnvObject(node)) {
      return;
    }
    const object = source.slice(node.start, node.end);
    if (parent?.type === 'MemberExpression' && parent.object === node) {
      const key = parent.computed
        ? isString(parent.property)
          ? parent.property.value
          : undefined
        : propertyName(parent.property);
      if (key === undefined) {
        use.unknown ??= `${name} reads \`${object}\` with a computed key`;
      } else {
        readsKey(key, object);
      }
      return;
    }
    const pattern =
      parent?.type === 'VariableDeclarator' && parent.init === node ? parent.id : undefined;
    if (pattern?.type !== 'ObjectPattern') {
      use.unknown ??= `${name} uses the whole \`${object}\` object`;
      return;
    }
    for (const property of pattern.properties) {
      const key =
        property.type === 'Property' && !property.computed ? propertyName(property.key) : undefined;
      if (key === undefined) {
        use.unknown ??= `${name} uses the whole \`${object}\` object`;
      } else {
        readsKey(key, object);
      }
    }
  });
  return use;
}

/** How a Vite config uses the variables that varlock loads, when the config loads. */
export interface ConfigEnvUse {
  /**
   * The config, or a local module that it imports, reads a variable that
   * varlock loads: through `varlock/env`, `process.env`, or `import.meta.env`.
   */
  reads: boolean;
  /**
   * Why the scan cannot tell, when it found no read: a computed key, the
   * whole env object, `loadEnv`, a file that it cannot parse, a schema that
   * imports other files, or more local modules than `LOCAL_MODULE_LIMIT`.
   */
  unknown?: string;
}

/**
 * Whether the config `file` reads, when it loads, a variable of the env files
 * in `schemaRoot`. The scan follows relative imports, and does not read
 * packages.
 *
 * The import of `@varlock/vite-integration` loaded the variables into
 * `process.env` before the config ran. The integration that Vite+ adds loads
 * them after it, so such a config needs `varlock/auto-load`.
 */
export function configEnvUse(file: string, source: string, schemaRoot: string): ConfigEnvUse {
  const loaded = loadedKeys(schemaRoot);
  const queue: Array<{ file: string; source: string }> = [{ file, source }];
  const seen = new Set([file]);
  let unknown: string | undefined;
  for (const module of queue) {
    const use = moduleEnvUse(module.file, module.source, loaded);
    if (use.reads) {
      return { reads: true };
    }
    unknown ??= use.unknown;
    for (const specifier of use.imports) {
      const imported = resolveLocalModule(module.file, specifier);
      if (imported === undefined || seen.has(imported)) {
        continue;
      }
      if (seen.size > LOCAL_MODULE_LIMIT) {
        return {
          reads: false,
          unknown:
            unknown ??
            `${displayRelative(file)} imports more than ${LOCAL_MODULE_LIMIT} local modules`,
        };
      }
      seen.add(imported);
      queue.push({ file: imported, source: readFile(imported) ?? '' });
    }
  }
  return unknown === undefined ? { reads: false } : { reads: false, unknown };
}
