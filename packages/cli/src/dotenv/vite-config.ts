// What a Vite config does with the schema, read from its source: whether it is
// a config that Vite+ adds the varlock integration to, and the directory whose
// schema the integration loads. `process-schema.ts` and `vite-plugin.ts` apply
// the same rules to a config that Vite resolves.

import fs from 'node:fs';
import path from 'node:path';

import type { Node, ObjectExpression } from '@oxc-project/types';

import {
  isBoolean,
  isString,
  lookupProperty,
  memberName,
  propertyName,
  unwrapTypeExpression,
} from '../migration/ast-utils.ts';
import { SourceEditor } from '../migration/vitest-v5/ast.ts';
import { displayRelative, isSamePath } from '../utils/path.ts';
import { findViteConfig } from '../utils/vite-config-lookup.ts';
import { isConfigHelper, isOtherConfigModule, parseConfig, propertyValues } from './config-edit.ts';
import { hasDraft } from './varlock-draft.ts';
import { DOTENV_SCHEMA_FILE, hasDotenvSchema } from './varlock.ts';

/** What a Vite config exports by default. */
export type ConfigExport =
  /** The result of `defineConfig` or `defineProject` from `module`. */
  | { kind: 'define-config'; module: string }
  /** An object, or a function that returns one, without `defineConfig`. */
  | { kind: 'plain' }
  /** A form that `configExport` cannot read, such as `mergeConfig(...)` or a CommonJS config. */
  | { kind: 'unknown' };

/** The expression that a file exports by default, or the value of the variable that it names. */
function defaultExport(editor: SourceEditor): Node | undefined {
  let exported: Node | undefined;
  for (const statement of editor.ast.body) {
    if (statement.type === 'ExportDefaultDeclaration') {
      exported = unwrapTypeExpression(statement.declaration);
    } else if (statement.type === 'ExportNamedDeclaration' && statement.source === null) {
      // `export { config as default }`
      exported ??= statement.specifiers.find(
        (specifier) => propertyName(specifier.exported) === 'default',
      )?.local;
    }
  }
  if (exported?.type !== 'Identifier') {
    return exported;
  }
  const variable = editor.binding(exported)?.declaration;
  return variable?.type === 'VariableDeclarator' && variable.init
    ? unwrapTypeExpression(variable.init)
    : undefined;
}

/** The value of the only `return` of the function `callback`. */
function onlyReturnValue(editor: SourceEditor, callback: Node): Node | undefined {
  const returned: Array<Node | null> = [];
  editor.visit({
    ReturnStatement(node) {
      // A `return` of a nested function returns no config.
      if (editor.functionParent(node) === callback) {
        returned.push(node.argument);
      }
    },
  });
  const [value] = returned;
  return returned.length === 1 && value ? unwrapTypeExpression(value) : undefined;
}

/** The config that `exported` gives Vite: the return value of a function, or `exported` itself. */
function exportedConfig(editor: SourceEditor, exported: Node | undefined): Node | undefined {
  switch (exported?.type) {
    case 'ArrowFunctionExpression':
    case 'FunctionExpression':
    case 'FunctionDeclaration': {
      const { body } = exported;
      if (!body) {
        return undefined;
      }
      return body.type === 'BlockStatement'
        ? onlyReturnValue(editor, exported)
        : unwrapTypeExpression(body);
    }
    default:
      return exported;
  }
}

/** The module that the config helper `callee` comes from: `defineConfig` or `vite.defineConfig`. */
function calleeModule(editor: SourceEditor, callee: Node): string | undefined {
  const isMember = callee.type === 'MemberExpression';
  const specifier = editor.binding(isMember ? callee.object : callee)?.declaration;
  const statement = specifier && editor.parent(specifier);
  if (statement?.type !== 'ImportDeclaration' || statement.importKind === 'type') {
    return undefined;
  }
  let name: string | undefined;
  if (isMember && specifier?.type === 'ImportNamespaceSpecifier') {
    name = memberName(callee);
  } else if (specifier?.type === 'ImportSpecifier') {
    name = propertyName(specifier.imported);
  }
  return isConfigHelper(name) ? statement.source.value : undefined;
}

/**
 * The default export of the Vite config in `source`. Only `defineConfig` and
 * `defineProject` from `vite-plus` add the varlock integration.
 */
export function configExport(file: string, source: string): ConfigExport {
  const editor = new SourceEditor(file, source);
  const exported = exportedConfig(editor, defaultExport(editor));
  if (exported?.type === 'ObjectExpression') {
    return { kind: 'plain' };
  }
  const module =
    exported?.type === 'CallExpression' ? calleeModule(editor, exported.callee) : undefined;
  return module === undefined ? { kind: 'unknown' } : { kind: 'define-config', module };
}

/** What the varlock integration of Vite+ does with a config. */
export type VitePlusIntegration =
  /** It loads the schema of `schemaRoot`, which is the `root` or the `envDir`. */
  | { state: 'loads'; root: string; schemaRoot: string }
  /** The config sets `dotenv.schema` to `false`: the project keeps its own integration. */
  | { state: 'off' }
  /**
   * Neither `root` nor the `envDir` has a schema. `envDirectory` is the one
   * where Vite reads the env files.
   */
  | { state: 'no-schema'; root: string; envDirectory: string }
  /** `option` of the config has no static value, such as a variable or a spread. */
  | { state: 'unknown'; option: 'root' | 'envDir' | 'dotenv' };

/** The value of the `key` property of `object`, `null` when it sets none, or `undefined` when it cannot be read. */
function staticProperty(object: ObjectExpression, key: string): Node | null | undefined {
  const { property, unknown } = lookupProperty(object, key);
  if (unknown) {
    return undefined;
  }
  return property === undefined ? null : unwrapTypeExpression(property.value);
}

/** Whether `object` sets `dotenv.schema` to `false`, or `undefined` when it cannot be read. */
function turnsSchemaOff(object: ObjectExpression): boolean | undefined {
  const dotenv = staticProperty(object, 'dotenv');
  if (dotenv === null) {
    return false;
  }
  if (dotenv?.type !== 'ObjectExpression') {
    return undefined;
  }
  const schema = staticProperty(dotenv, 'schema');
  if (schema === null || isString(schema)) {
    return false;
  }
  return isBoolean(schema) ? !schema.value : undefined;
}

/** Whether `node` is `import.meta.<name>`. */
function isImportMeta(node: Node | undefined, name: string): boolean {
  return (
    node?.type === 'MemberExpression' &&
    memberName(node) === name &&
    node.object.type === 'MetaProperty' &&
    node.object.meta.name === 'import'
  );
}

/** The path of the file URL `node`: `import.meta.url` of the config `file`, or `new URL('..', import.meta.url)`. */
function fileUrlPath(node: Node | undefined, file: string): string | undefined {
  if (isImportMeta(node, 'url')) {
    return file;
  }
  if (node?.type !== 'NewExpression' || propertyName(node.callee) !== 'URL') {
    return undefined;
  }
  const [text, base] = node.arguments;
  return isString(text) && isImportMeta(base, 'url')
    ? path.resolve(path.dirname(file), text.value)
    : undefined;
}

/**
 * The path that `node` names in the config `file`, which runs in `cwd`: a text,
 * `import.meta.dirname`, or a call with such paths, as in
 * `resolve(import.meta.dirname, '..')`. `undefined` for another expression.
 */
function staticPath(node: Node, file: string, cwd: string): string | undefined {
  if (isString(node)) {
    return node.value;
  }
  if (isImportMeta(node, 'dirname') || (node.type === 'Identifier' && node.name === '__dirname')) {
    return path.dirname(file);
  }
  if (node.type !== 'CallExpression') {
    return undefined;
  }
  // `resolve` and `path.resolve`
  const name = memberName(node.callee) ?? propertyName(node.callee);
  if (name === 'fileURLToPath') {
    return fileUrlPath(node.arguments[0], file);
  }
  const parts: Array<string> = [];
  for (const argument of node.arguments) {
    const part = staticPath(argument, file, cwd);
    if (part === undefined) {
      return undefined;
    }
    parts.push(part);
  }
  switch (name) {
    case 'resolve':
      return path.resolve(cwd, ...parts);
    case 'join':
      return path.join(...parts);
    case 'dirname':
      return parts.length === 1 ? path.dirname(parts[0]) : undefined;
    default:
      return undefined;
  }
}

/** Whether a directory has a schema. */
export type SchemaLookup = (directory: string) => boolean;

/**
 * What the varlock integration of Vite+ does with the config `file` of the
 * project in `dir`, where its commands run. A config with more than one config
 * object, such as the returns of two branches, is `off` only when each one
 * turns the schema off. `hasSchema` tells whether a directory has a schema.
 */
export function vitePlusIntegration(
  file: string,
  source: string,
  dir: string,
  hasSchema: SchemaLookup = hasDotenvSchema,
): VitePlusIntegration {
  const { objects } = parseConfig(file, source);
  const off = objects.map(turnsSchemaOff);
  if (objects.length > 0 && off.every((value) => value === true)) {
    return { state: 'off' };
  }
  const [object] = objects;
  if (objects.length !== 1 || off[0] === undefined) {
    return { state: 'unknown', option: 'dotenv' };
  }
  /** The directory in the option `value`, relative to `base`, which is the one without a value. */
  const directoryOf = (value: Node | null | undefined, base: string): string | undefined => {
    if (value === null) {
      return base;
    }
    const directory = value === undefined ? undefined : staticPath(value, file, dir);
    return directory === undefined ? undefined : path.resolve(base, directory);
  };
  const root = directoryOf(staticProperty(object, 'root'), dir);
  if (root === undefined) {
    return { state: 'unknown', option: 'root' };
  }
  if (hasSchema(root)) {
    return { state: 'loads', root, schemaRoot: root };
  }
  const envDir = staticProperty(object, 'envDir');
  // Vite reads no env files with `envDir: false`.
  const envDirectory = isBoolean(envDir) ? root : directoryOf(envDir, root);
  if (envDirectory === undefined) {
    return { state: 'unknown', option: 'envDir' };
  }
  return hasSchema(envDirectory)
    ? { state: 'loads', root, schemaRoot: envDirectory }
    : { state: 'no-schema', root, envDirectory };
}

/** Vite compares the start of a name, so a pattern such as `TAURI_ENV_*` matches no variable. */
const VARIABLE_PREFIX = /^[A-Za-z_]\w*$/;

/** The prefixes that the config `file` has as text in `envPrefix`. */
function configuredPrefixes(file: string, source: string): Array<string> {
  return propertyValues(parseConfig(file, source).objects, 'envPrefix').flatMap((value) => {
    const option = unwrapTypeExpression(value);
    const elements: ReadonlyArray<Node | null> =
      option.type === 'ArrayExpression' ? option.elements : [option];
    return elements.flatMap((element) =>
      isString(element) && VARIABLE_PREFIX.test(element.value) ? [element.value] : [],
    );
  });
}

/** Whether an object in the config `file` has an `envDir`, also one that Vite+ does not know as the config. */
function mentionsEnvDir(file: string, source: string): boolean {
  let isMentioned = false;
  new SourceEditor(file, source).visit({
    ObjectExpression({ properties }) {
      isMentioned ||= properties.some(
        (property) => property.type === 'Property' && propertyName(property.key) === 'envDir',
      );
    },
  });
  return isMentioned;
}

/** The Vite config of a project, as far as `vp dotenv init` can read it. */
export interface ProjectConfig {
  file: string;
  exported: ConfigExport;
  integration: VitePlusIntegration;
  /** Whether the file sets an `envDir`, also in a form that Vite+ cannot read. */
  setsEnvDir: boolean;
  /** The prefixes in `envPrefix`. Empty when the config sets none, or not as text. */
  envPrefixes: ReadonlyArray<string>;
}

/**
 * The Vite config in `directory`, for a command that starts in `workingDirectory`. A config
 * that does not parse has an `unknown` state.
 */
export function readProjectConfig(
  directory: string,
  hasSchema?: SchemaLookup,
  workingDirectory: string = directory,
): ProjectConfig | undefined {
  const file = findViteConfig(directory);
  if (file === undefined) {
    return undefined;
  }
  try {
    const source = fs.readFileSync(file, 'utf8');
    return {
      file,
      exported: configExport(file, source),
      integration: vitePlusIntegration(file, source, workingDirectory, hasSchema),
      setsEnvDir: mentionsEnvDir(file, source),
      envPrefixes: configuredPrefixes(file, source),
    };
  } catch {
    return {
      file,
      exported: { kind: 'unknown' },
      integration: { state: 'unknown', option: 'dotenv' },
      setsEnvDir: false,
      envPrefixes: [],
    };
  }
}

/** Why the Vite commands do not load a schema, and what changes that. */
export interface UnloadedSchema {
  reason: string;
  fix: string;
  /** Whether the project needs a config from `defineConfig` of `vite-plus`. */
  needsVitePlusConfig: boolean;
}

/** Why a config that is not the result of `defineConfig` from `vite-plus` loads no schema. */
function otherConfig(file: string, exported: ConfigExport): UnloadedSchema | undefined {
  if (exported.kind === 'plain') {
    return {
      reason: `${file} exports its config without \`defineConfig\``,
      fix: 'Pass the config to `defineConfig` from `vite-plus` and export the result.',
      needsVitePlusConfig: true,
    };
  }
  return exported.kind === 'define-config' && isOtherConfigModule(exported.module)
    ? {
        reason: `${file} gets \`defineConfig\` from \`${exported.module}\``,
        fix: 'Import it from `vite-plus` instead (`vp migrate` does that).',
        needsVitePlusConfig: true,
      }
    : undefined;
}

/** Why the integration that Vite+ adds to the config `file` loads no schema in `cwd`. */
function otherSchema(
  file: string,
  integration: VitePlusIntegration,
  cwd: string,
): UnloadedSchema | undefined {
  switch (integration.state) {
    case 'off':
      return {
        reason: `${file} sets \`dotenv.schema\` to \`false\``,
        fix: 'Remove it, unless the config adds a varlock plugin of its own.',
        needsVitePlusConfig: false,
      };
    case 'loads': {
      const { schemaRoot } = integration;
      return isSamePath(schemaRoot, cwd)
        ? undefined
        : {
            reason: `the config in ${file} loads ${displayRelative(path.join(schemaRoot, DOTENV_SCHEMA_FILE), cwd)}`,
            fix: hasDraft(schemaRoot)
              ? 'Delete that file, which is a draft of `varlock init`.'
              : 'Import one schema into the other with `@import` to use both.',
            needsVitePlusConfig: false,
          };
    }
    case 'no-schema': {
      const { root, envDirectory } = integration;
      return isSamePath(envDirectory, cwd)
        ? undefined
        : {
            reason: `${file} reads its env files from ${displayRelative(envDirectory, cwd)}`,
            fix: `Move ${DOTENV_SCHEMA_FILE} there, or set \`envDir: '${displayRelative(cwd, root)}'\`.`,
            needsVitePlusConfig: false,
          };
    }
    default:
      return undefined;
  }
}

/**
 * Why `vp dev`, `vp build`, `vp preview`, and `vp test` do not load the schema
 * in `cwd` with the Vite `config` of the project. `undefined` when they load
 * it, or when Vite+ cannot tell.
 */
export function unloadedSchema(
  cwd: string,
  config: ProjectConfig | undefined,
): UnloadedSchema | undefined {
  if (config === undefined) {
    return {
      reason: 'this project has no Vite config',
      fix: 'Add a vite.config.ts that exports `defineConfig({})` from `vite-plus`.',
      needsVitePlusConfig: true,
    };
  }
  const file = displayRelative(config.file, cwd);
  return otherConfig(file, config.exported) ?? otherSchema(file, config.integration, cwd);
}
