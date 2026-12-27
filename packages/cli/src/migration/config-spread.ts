import fs from 'node:fs';

import type { Node, ObjectExpression, ReturnStatement } from '@oxc-project/types';

import { hasConfigKey } from '../../binding/index.js';
import { memberName, objectProperty, propertyName, unwrapTypeExpression } from './ast-utils.ts';
import { isModuleExports, SourceEditor } from './vitest-v5/ast.ts';

/** The blocks that the migration adds to a Vite config. */
const BLOCKS = new Set(['fmt', 'lint', 'pack', 'staged']);

/** The export or `defineConfig` call that gets the value, directly or as the result of a function. */
function findConfigParent(editor: SourceEditor, value: Node): Node | undefined {
  let node = value;
  for (let parent = editor.parent(node); parent; node = parent, parent = editor.parent(node)) {
    switch (parent.type) {
      case 'ExportDefaultDeclaration':
        return parent;
      case 'CallExpression':
        return parent.callee.type === 'Identifier' && parent.callee.name === 'defineConfig'
          ? parent
          : undefined;
      // The object is a part of another value, or the result of a local function.
      case 'Property':
      case 'ArrayExpression':
      case 'SpreadElement':
      case 'VariableDeclarator':
      case 'ExpressionStatement':
        return undefined;
      case 'BlockStatement':
        if (node.type === 'FunctionDeclaration') {
          return undefined;
        }
        break;
      default:
    }
  }
  return undefined;
}

function configObjects(editor: SourceEditor): Array<ObjectExpression> {
  const objects: Array<ObjectExpression> = [];
  editor.visit({
    ObjectExpression(object) {
      if (findConfigParent(editor, object)) {
        objects.push(object);
      }
    },
  });
  return objects;
}

/**
 * Whether a spread of the value can set the key. This reads the keys of a variable with an object
 * literal. Each other value can have any key.
 */
function canSet(editor: SourceEditor, argument: Node, key: string): boolean {
  const binding = editor.binding(argument);
  const value =
    binding?.constant && binding.declaration.type === 'VariableDeclarator'
      ? binding.declaration.init
      : undefined;
  const object = value && unwrapTypeExpression(value);
  return (
    object?.type !== 'ObjectExpression' ||
    object.properties.some(
      (property) =>
        property.type === 'SpreadElement' ||
        property.computed ||
        propertyName(property.key) === key,
    )
  );
}

/** The values that an expression can have, one for each branch of a condition. */
function branches(value: Node): Array<Node> {
  const node = unwrapTypeExpression(value);
  return node.type === 'ConditionalExpression'
    ? [node.consequent, node.alternate].flatMap(branches)
    : [node];
}

function hasKey(value: Node, key: string): boolean {
  return value.type === 'ObjectExpression' && !!objectProperty(value, key);
}

/** Whether the value is a copy of the variable, such as `{ ...config, base: '/' }`. */
function spreadsVariable(editor: SourceEditor, value: Node, declaration: Node): boolean {
  return (
    value.type === 'ObjectExpression' &&
    value.properties.some(
      (property) =>
        property.type === 'SpreadElement' &&
        editor.binding(property.argument)?.declaration === declaration,
    )
  );
}

/**
 * Whether the variable has its own `key` block when the config function returns: in each path to the
 * `return`, only in some paths, or in none.
 */
function findOwnBlock(
  editor: SourceEditor,
  { start, end }: ReturnStatement,
  variable: Node,
  key: string,
): 'always' | 'sometimes' | 'never' {
  const binding = editor.binding(variable);
  if (binding?.declaration.type !== 'VariableDeclarator') {
    return 'never';
  }
  let isPossible = false;
  let isCertain = false;
  const assign = (value: Node | null, inEachPath: boolean) => {
    const values = value ? branches(value) : [];
    isPossible ||= values.some((node) => hasKey(node, key));
    isCertain =
      (isCertain || inEachPath) &&
      values.length > 0 &&
      values.every(
        (node) =>
          hasKey(node, key) || (isCertain && spreadsVariable(editor, node, binding.declaration)),
      );
  };
  assign(binding.declaration.init, true);
  for (const reference of binding.references.toSorted((a, b) => a.start - b.start)) {
    const parent = editor.parent(reference);
    const isMember = parent?.type === 'MemberExpression' && parent.object === reference;
    const target = isMember ? parent : reference;
    const assignment = editor.parent(target);
    if (
      assignment?.type !== 'AssignmentExpression' ||
      assignment.left !== target ||
      (isMember && memberName(parent) !== key)
    ) {
      continue;
    }
    const statement = editor.parent(assignment);
    const block = statement?.type === 'ExpressionStatement' ? editor.parent(statement) : undefined;
    const inEachPath =
      (block?.type === 'BlockStatement' || block?.type === 'Program') &&
      block.start <= start &&
      end <= block.end &&
      assignment.end <= start;
    if (isMember) {
      isPossible = true;
      isCertain ||= inEachPath;
    } else {
      assign(assignment.right, inEachPath);
    }
  }
  return isCertain ? 'always' : isPossible ? 'sometimes' : 'never';
}

/** Whether a merge into `return config` puts the block after `...config`. */
function goesAfter(
  editor: SourceEditor,
  statement: ReturnStatement,
  variable: Node,
  key: string,
): boolean {
  return (
    canSet(editor, variable, key) && findOwnBlock(editor, statement, variable, key) === 'never'
  );
}

/**
 * The value of `return config`. A merge changes it to `return { fmt, ...config }` or
 * `return { ...config, fmt }`, so this also reads these forms. In `return { ...shared }`, a merge
 * puts each block after the spread, also a block that `shared` has.
 */
function returnedValue(editor: SourceEditor, statement: ReturnStatement): Node | null {
  const { argument } = statement;
  if (argument?.type !== 'ObjectExpression') {
    return argument;
  }
  const { properties } = argument;
  const spreads = properties.filter((property) => property.type === 'SpreadElement');
  if (spreads.length !== 1 || properties.length === 1) {
    return null;
  }
  const [spread] = spreads;
  const isMerged = properties.every((property) => {
    if (property.type === 'SpreadElement') {
      return true;
    }
    const key = propertyName(property.key) ?? '';
    return (
      BLOCKS.has(key) &&
      (property.start < spread.start || goesAfter(editor, statement, spread.argument, key))
    );
  });
  return isMerged ? spread.argument : null;
}

/** Whether the default export uses the node, directly or through variables and functions. */
function isExported(editor: SourceEditor, node: Node, seen = new Set<Node>()): boolean {
  let name: Node | null;
  for (let parent = editor.parent(node); parent; parent = editor.parent(parent)) {
    switch (parent.type) {
      case 'ExportDefaultDeclaration':
        return true;
      case 'ExportSpecifier':
        return propertyName(parent.exported) === 'default';
      case 'AssignmentExpression':
        if (isModuleExports(editor, parent.left)) {
          return true;
        }
        name = parent.left;
        break;
      case 'VariableDeclarator':
      case 'FunctionDeclaration':
        name = parent.id;
        break;
      default:
        continue;
    }
    const binding = name && editor.binding(name);
    if (binding && !seen.has(binding.declaration)) {
      seen.add(binding.declaration);
      if (binding.references.some((reference) => isExported(editor, reference, seen))) {
        return true;
      }
    }
  }
  return false;
}

/** The `return` statements of each function that `defineConfig` gets. */
function configReturns(editor: SourceEditor): Array<ReturnStatement> {
  const statements: Array<ReturnStatement> = [];
  editor.visit({
    ReturnStatement(statement) {
      if (
        statement.argument &&
        findConfigParent(editor, statement.argument)?.type === 'CallExpression'
      ) {
        statements.push(statement);
      }
    },
  });
  return statements;
}

/** Whether each `return` of the exported config has a value with its own `configKey` block. */
export function returnsBlock(file: string, configKey: string): boolean {
  try {
    const editor = new SourceEditor(file, fs.readFileSync(file, 'utf8'));
    const statements = configReturns(editor).filter((statement) => isExported(editor, statement));
    return (
      statements.length > 0 &&
      statements.every((statement) => {
        const value = returnedValue(editor, statement);
        return !!value && findOwnBlock(editor, statement, value, configKey) === 'always';
      })
    );
  } catch {
    // CommonJS allows a top-level return that the parser rejects.
    return false;
  }
}

/** Whether the config already has the `configKey` block, also in a returned variable. */
export function hasConfigBlock(file: string, configKey: string): boolean {
  return hasConfigKey(file, configKey) || returnsBlock(file, configKey);
}

/**
 * Move the `configKey` block of each config object after the last spread of the object. `source` is
 * the merge result, and `file` still has the content before the merge. In `{ fmt, ...config }` from
 * `return config`, the block stays if `config` has its own block or cannot set the key.
 */
export function moveAfterSpreads(file: string, source: string, configKey: string): string {
  const editor = new SourceEditor(file, source);
  const before = new SourceEditor(file, fs.readFileSync(file, 'utf8'));
  // The merge keeps the number and the order of the `return` statements.
  const returnsBefore = configReturns(before);
  const inPlace = new Set<Node | null>();
  for (const [index, { argument }] of configReturns(editor).entries()) {
    const value = returnedValue(before, returnsBefore[index]);
    if (value && !goesAfter(before, returnsBefore[index], value, configKey)) {
      inPlace.add(argument);
    }
  }
  for (const object of configObjects(editor)) {
    const block = objectProperty(object, configKey);
    const spread = object.properties.findLast(({ type }) => type === 'SpreadElement');
    if (!block || !spread || spread.start < block.start || inPlace.has(object)) {
      continue;
    }
    // The merge writes a comma after the block.
    const blockComma = /^\s*,\s*/.exec(source.slice(block.end));
    if (blockComma) {
      editor.edit(block.start, block.end + blockComma[0].length, '');
    } else {
      editor.remove(object, block);
    }
    const line = source.slice(source.lastIndexOf('\n', spread.start) + 1);
    const text = `\n${/^[^\S\n]*/.exec(line)?.[0] ?? ''}${editor.text(block)}`;
    // A comment on the line of the spread describes the spread.
    const comma = /^\s*,(?:[^\S\n]*\/\/[^\n]*)?/.exec(source.slice(spread.end))?.[0].length;
    const end = spread.end + (comma ?? 0);
    editor.edit(end, end, comma ? `${text},` : `,${text}`);
  }
  return editor.finish().content;
}

/**
 * The result of a merge of project settings. The merge adds the `configKey` block before the other
 * properties, so a spread such as `...shared` can replace it.
 */
export function placeMergedBlock(file: string, source: string, configKey: string): string {
  try {
    return moveAfterSpreads(file, source, configKey);
  } catch {
    // The caller checks the syntax of the merge result.
    return source;
  }
}

/** Whether the `configKey` block can replace settings of a spread before it. */
export function followsSpread(file: string, configKey: string): boolean {
  try {
    const editor = new SourceEditor(file, fs.readFileSync(file, 'utf8'));
    return configObjects(editor).some((object) => {
      const block = objectProperty(object, configKey);
      return (
        !!block &&
        object.properties.some(
          (property) =>
            property.type === 'SpreadElement' &&
            property.start < block.start &&
            canSet(editor, property.argument, configKey),
        )
      );
    });
  } catch {
    // CommonJS allows a top-level return that the parser rejects.
    return false;
  }
}

/** Ask for a check of the merged block. `source` is the merged file that stays on disk. */
export function spreadNote(viteConfig: string, configKey: string, source?: string): string {
  const removal = source ? `, then delete ${source} if nothing else uses it` : '';
  return `A spread in ${viteConfig} can also set \`${configKey}\`. Check that the \`${configKey}\` block has the settings you need${removal}.`;
}
