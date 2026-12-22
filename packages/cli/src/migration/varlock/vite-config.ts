// Moves one Vite config from `varlockVitePlugin()` to the varlock integration
// that Vite+ adds. Two integrations would both load the schema and transform
// `ENV`.

import type {
  ArrayExpression,
  CallExpression,
  ImportDeclaration,
  ImportDeclarationSpecifier,
  Node,
  ObjectExpression,
  Span,
} from '@oxc-project/types';

import { isOtherConfigModule, newLineAt, parseConfig } from '../../dotenv/config-edit.ts';
import { DOTENV_SCHEMA_FILE, hasDotenvSchema } from '../../dotenv/varlock.ts';
import type { VitePlusIntegration } from '../../dotenv/vite-config.ts';
import { configExport, vitePlusIntegration } from '../../dotenv/vite-config.ts';
import { displayRelative } from '../../utils/path.ts';
import { isString, objectProperty, propertyName, unwrapTypeExpression } from '../ast-utils.ts';
import { importedName, SourceEditor } from '../vitest-v5/ast.ts';
import type { ConfigPackage, EnvUse } from './env-reads.ts';
import { configEnvUse } from './env-reads.ts';

export const VITE_INTEGRATION = '@varlock/vite-integration';
export const VITE_PLUGIN = 'varlockVitePlugin';
export const AUTO_LOAD = 'varlock/auto-load';
const INTEGRATION_MODULES = new Set([VITE_INTEGRATION]);
const VITE_PLUS_MODULES = new Set(['vite-plus']);

const KEEP_YOURS =
  'set `dotenv: { schema: false }` to keep only yours. Vite+ then does not look for secrets in the client code and in the build output.';
const IF_BOTH_RUN = `If it does, both run: remove the call and its import, or ${KEEP_YOURS}`;

/** What the migration does with a Vite config. */
export type ConfigMigration =
  /** The config does not use the plugin, or keeps it with `dotenv: { schema: false }`. */
  | { action: 'none' }
  /** The config stays as it is. `reason` completes `Kept varlockVitePlugin(...) in vite.config.ts: `. */
  | { action: 'keep'; reason: string }
  /** `autoLoad` says why the new source imports `varlock/auto-load`, when it does. */
  | { action: 'rewrite'; source: string; autoLoad?: EnvUse };

function keep(reason: string): ConfigMigration {
  return { action: 'keep', reason };
}

interface PluginUse {
  calls: Array<CallExpression>;
  /** The import specifiers that only the calls use. */
  imports: Array<{ declaration: ImportDeclaration; specifier: ImportDeclarationSpecifier }>;
  /** Whether the config uses the integration in another way too, such as `await import(...)`. */
  other: boolean;
}

function isIntegration(module: Node | null | undefined): boolean {
  return isString(module) && module.value === VITE_INTEGRATION;
}

function pluginUse(editor: SourceEditor): PluginUse {
  const use: PluginUse = { calls: [], imports: [], other: false };
  editor.visit({
    ImportDeclaration(declaration) {
      for (const specifier of isIntegration(declaration.source) ? declaration.specifiers : []) {
        const references = editor.binding(specifier.local)?.references ?? [];
        const plugins = references
          .map((node) =>
            // `varlock.varlockVitePlugin` of `import * as varlock`
            specifier.type === 'ImportNamespaceSpecifier' ? (editor.parent(node) ?? node) : node,
          )
          .filter((node) => importedName(editor, node, INTEGRATION_MODULES) === VITE_PLUGIN);
        for (const plugin of plugins) {
          const call = editor.parent(plugin);
          if (call?.type === 'CallExpression' && call.callee === plugin) {
            use.calls.push(call);
          } else {
            use.other = true;
          }
        }
        if (plugins.length > 0 && plugins.length === references.length) {
          use.imports.push({ declaration, specifier });
        }
      }
    },
    ImportExpression({ source }) {
      use.other ||= isIntegration(source);
    },
    CallExpression({ callee, arguments: [module] }) {
      use.other ||=
        callee.type === 'Identifier' && callee.name === 'require' && isIntegration(module);
    },
  });
  return use;
}

/** The one config object of the file, or `undefined` when there are more, such as the returns of two branches. */
function configObject(editor: SourceEditor): ObjectExpression | undefined {
  const { objects } = parseConfig(editor.file, editor.source);
  const found: Array<ObjectExpression> = [];
  editor.visit({
    ObjectExpression(object) {
      if (objects.length === 1 && object.start === objects[0].start) {
        found.push(object);
      }
    },
  });
  return found[0];
}

/** The plugin list of `config`: an array, or the one in `lazyPlugins(() => [...])`, which `vp migrate` writes. */
function pluginList(editor: SourceEditor, config: ObjectExpression): ArrayExpression | undefined {
  const property = objectProperty(config, 'plugins');
  let value = property && unwrapTypeExpression(property.value);
  if (
    value?.type === 'CallExpression' &&
    importedName(editor, value.callee, VITE_PLUS_MODULES) === 'lazyPlugins'
  ) {
    const [callback] = value.arguments;
    value =
      callback?.type === 'ArrowFunctionExpression' && !callback.async
        ? unwrapTypeExpression(callback.body)
        : undefined;
  }
  return value?.type === 'ArrayExpression' ? value : undefined;
}

/** Whether `item` is in `list`, or in a list in it. */
function isInList(editor: SourceEditor, item: Node, list: ArrayExpression): boolean {
  let parent = editor.parent(item);
  while (parent?.type === 'ArrayExpression' && parent !== list) {
    parent = editor.parent(parent);
  }
  return parent === list;
}

/**
 * The value of `dotenv` that takes over the options of `call`: `''` for a call
 * without options, or `undefined` for options that only the call can have.
 */
function dotenvOptions(editor: SourceEditor, call: CallExpression): string | undefined {
  const [options, ...rest] = call.arguments;
  if (options === undefined) {
    return '';
  }
  if (rest.length > 0 || options.type !== 'ObjectExpression' || options.properties.length > 1) {
    return undefined;
  }
  const [property] = options.properties;
  if (property === undefined) {
    return '';
  }
  return property.type === 'Property' &&
    !property.computed &&
    propertyName(property.key) === 'ssrInjectMode' &&
    isString(property.value)
    ? `{ ssrInjectMode: ${editor.text(property.value)} }`
    : undefined;
}

/** The lines of `span`, or `undefined` when they have something else too. */
function ownLines({ source }: SourceEditor, { start, end }: Span): Span | undefined {
  const lineStart = source.lastIndexOf('\n', start - 1) + 1;
  const newline = source.indexOf('\n', end);
  const lineEnd = newline === -1 ? source.length : newline;
  return source.slice(lineStart, start).trim() === '' && source.slice(end, lineEnd).trim() === ''
    ? { start: lineStart, end: newline === -1 ? lineEnd : newline + 1 }
    : undefined;
}

/** Remove `span`, and its lines when they have nothing else. */
function removeSpan(editor: SourceEditor, span: Span): void {
  const { start, end } = ownLines(editor, span) ?? span;
  editor.edit(start, end, '');
}

function isInside(span: Span, outer: Span | null): boolean {
  return outer !== null && outer.start <= span.start && span.end <= outer.end;
}

/**
 * Whether `node` has a comment on its own lines outside of `items`. A comment
 * next to an item is about the item.
 */
function hasOwnComment(
  editor: SourceEditor,
  node: Span,
  items: ReadonlyArray<Span | null>,
): boolean {
  return editor.comments.some(
    (comment) =>
      isInside(comment, node) &&
      !items.some((item) => isInside(comment, item)) &&
      ownLines(editor, comment) !== undefined,
  );
}

/** The items of `list`, and the offsets between its brackets. */
function listItems(
  { source }: SourceEditor,
  list: ArrayExpression | ObjectExpression | ImportDeclaration,
): { items: ReadonlyArray<Span | null>; open: number; close: number } {
  switch (list.type) {
    case 'ArrayExpression':
      return { items: list.elements, open: list.start + 1, close: list.end - 1 };
    case 'ObjectExpression':
      return { items: list.properties, open: list.start + 1, close: list.end - 1 };
    default:
      return {
        items: list.specifiers,
        open: source.indexOf('{', list.start) + 1,
        close: source.lastIndexOf('}', list.source.start),
      };
  }
}

/**
 * Remove `removed` from `list`. Neighbors go together, with one comma, and with
 * their lines when nothing else is on them.
 */
function removeItems(
  editor: SourceEditor,
  list: ArrayExpression | ObjectExpression | ImportDeclaration,
  removed: ReadonlyArray<Span>,
): void {
  const { source } = editor;
  const { items, open, close } = listItems(editor, list);
  const isRemoved = (item: Span | null | undefined) =>
    removed.some(({ start }) => start === item?.start);
  let first: number | undefined;
  for (const [index, item] of items.entries()) {
    if (item === null || !isRemoved(item)) {
      first = undefined;
      continue;
    }
    first ??= index;
    if (isRemoved(items[index + 1])) {
      continue;
    }
    let start = items[first]?.start ?? item.start;
    let { end } = item;
    const following = editor.commaBetween(end, items[index + 1]?.start ?? close);
    if (following === undefined) {
      const comma = editor.commaBetween(items[first - 1]?.end ?? open, start);
      if (comma !== undefined && source.slice(comma + 1, start).trim() === '') {
        start = comma;
      } else if (comma !== undefined && editor.offsetBetween('(', comma, start) === undefined) {
        // A comment is between them, which can be about the item that stays.
        editor.edit(comma, comma + 1, '');
      }
      // The empty parentheses of `[a(), (item)]` do not parse, so the config
      // stays as it is. Without the comma, they would call `a()`.
    } else {
      end = following + 1;
      while (/[ \t]/.test(source[end] ?? '')) {
        end++;
      }
    }
    removeSpan(editor, { start, end });
  }
}

/** Remove the import of the function in `call`, when nothing else uses it. */
function removeCalleeImport(editor: SourceEditor, call: CallExpression): void {
  const binding = editor.binding(call.callee);
  const declaration = binding && editor.parent(binding.declaration);
  if (binding?.references.length === 1 && declaration?.type === 'ImportDeclaration') {
    removeImport(editor, declaration, binding.declaration);
  }
}

/** Remove `specifier`, or the whole import when it has no other. */
function removeImport(editor: SourceEditor, declaration: ImportDeclaration, specifier: Span): void {
  if (declaration.specifiers.length > 1) {
    removeItems(editor, declaration, [specifier]);
  } else {
    removeSpan(editor, declaration);
  }
}

/** Remove the plugins `items` from the `list` of `config`, and add their options as `dotenv`. */
function moveItems(
  editor: SourceEditor,
  config: ObjectExpression,
  { items, list, dotenv }: { items: Array<Node>; list: ArrayExpression; dotenv: string },
): void {
  const property = objectProperty(config, 'plugins');
  const isEmptied =
    list.elements.every((element) => element === null || items.includes(element)) &&
    !hasOwnComment(editor, list, list.elements);
  if (property === undefined || !isEmptied) {
    if (dotenv !== '') {
      editor.add(config, 'dotenv', dotenv);
    }
    // An item can be in a list in the plugin list.
    for (const parent of new Set(items.map((item) => editor.parent(item)))) {
      if (parent?.type === 'ArrayExpression') {
        removeItems(editor, parent, items);
      }
    }
    return;
  }
  // No plugin is left, so the config does not keep an empty list.
  if (dotenv !== '') {
    editor.replace(property, `dotenv: ${dotenv}`);
  } else if (config.properties.length === 1 && !hasOwnComment(editor, config, [property])) {
    editor.edit(config.start + 1, config.end - 1, '');
  } else {
    removeItems(editor, config, [property]);
  }
  const value = unwrapTypeExpression(property.value);
  if (value.type === 'CallExpression') {
    removeCalleeImport(editor, value);
  }
}

/** Why Vite+ does not add its integration to the config, or why the migration cannot tell. */
function otherIntegration(
  file: string,
  source: string,
  integration: Exclude<VitePlusIntegration, { state: 'off' }>,
): string | undefined {
  const exported = configExport(file, source);
  const module = exported.kind === 'define-config' ? exported.module : undefined;
  if (exported.kind === 'plain' || (module !== undefined && isOtherConfigModule(module))) {
    return 'Vite+ adds its varlock integration only to `defineConfig(...)` from `vite-plus`, and this config does not use it. To move the call to Vite+, export the config through that `defineConfig`, then run `vp migrate --full`.';
  }
  if (module === undefined || !VITE_PLUS_MODULES.has(module)) {
    return `the migration cannot read the default export of the config, so it cannot tell if Vite+ adds its varlock integration. ${IF_BOTH_RUN}`;
  }
  switch (integration.state) {
    case 'no-schema': {
      const directory = displayRelative(integration.envDirectory);
      return `${directory || 'the project directory'} has no ${DOTENV_SCHEMA_FILE}, so Vite+ adds no varlock integration, and the call stays the only one. To move it to Vite+, run \`vp dotenv init\` ${directory === '' ? 'there' : `in ${directory}`}, then \`vp migrate --full\`.`;
    }
    case 'unknown':
      return `the migration cannot read \`${integration.option}\` of the config, so it cannot tell if Vite+ adds its varlock integration. ${IF_BOTH_RUN}`;
    default:
      return undefined;
  }
}

/**
 * Remove the `varlockVitePlugin(...)` calls and their import from the Vite
 * config `source`, and move `ssrInjectMode` from their options to `dotenv`.
 *
 * The config stays as it is when Vite+ does not add its integration to it,
 * because nothing would load the schema then. It also stays when the calls
 * are not all items of its plugin list with the same options: `dotenv` would
 * apply the options of one branch to all.
 */
export function migrateViteConfig(
  file: string,
  source: string,
  pkg: ConfigPackage,
): ConfigMigration {
  let editor: SourceEditor;
  try {
    editor = new SourceEditor(file, source);
  } catch {
    return keep('the migration cannot parse the config.');
  }
  const { calls, imports, other } = pluginUse(editor);
  const integration = vitePlusIntegration(file, source, pkg.dir);
  if ((calls.length === 0 && !other) || integration.state === 'off') {
    return { action: 'none' };
  }
  const reason = otherIntegration(file, source, integration);
  if (reason !== undefined) {
    return keep(reason);
  }

  const config = configObject(editor);
  const list = config && pluginList(editor, config);
  const items = calls.map((call) => editor.withType(call));
  const options = new Set(calls.map((call) => dotenvOptions(editor, call)));
  const [dotenv] = options;
  if (
    other ||
    config === undefined ||
    list === undefined ||
    options.size !== 1 ||
    dotenv === undefined ||
    (dotenv !== '' && objectProperty(config, 'dotenv') !== undefined) ||
    !items.every((item) => isInList(editor, item, list))
  ) {
    return keep(
      `Vite+ adds the varlock integration too, so both run. The migration moves only calls in the \`plugins\` list of the config that all have the same options, with \`ssrInjectMode\` as the only one. Move \`ssrInjectMode\` to \`dotenv: { ssrInjectMode }\` and remove the calls, or ${KEEP_YOURS}`,
    );
  }

  moveItems(editor, config, { items, list, dotenv });
  // The import of the integration loaded the schema of the working directory.
  const loadsEarly = editor.ast.body.some(
    (statement) => statement.type === 'ImportDeclaration' && statement.source.value === AUTO_LOAD,
  );
  let envUse = hasDotenvSchema(pkg.dir) && !loadsEarly ? configEnvUse(editor, pkg) : undefined;
  let autoLoad: EnvUse | undefined;
  for (const { declaration, specifier } of imports) {
    if (envUse !== undefined) {
      const quote = source[declaration.source.start];
      const semicolon = source[declaration.end - 1] === ';' ? ';' : '';
      const newImport = `import ${quote}${AUTO_LOAD}${quote}${semicolon}`;
      autoLoad = envUse;
      envUse = undefined;
      if (declaration.specifiers.length === 1) {
        editor.replace(declaration, newImport);
        continue;
      }
      // An import that stays for its types loads nothing.
      const { start } = declaration;
      editor.edit(start, start, `${newImport}${newLineAt(source, start)}`);
    }
    removeImport(editor, declaration, specifier);
  }
  const { content } = editor.finish();
  return content === source
    ? keep(
        `the migration cannot edit the config, so the call and the varlock integration of Vite+ both run. Remove the call and its import, or ${KEEP_YOURS}`,
      )
    : { action: 'rewrite', source: content, autoLoad };
}
