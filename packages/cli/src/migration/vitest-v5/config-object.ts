import type { Node, ObjectExpression } from '@oxc-project/types';

import { propertyName, unwrapTypeExpression } from '../ast-utils.ts';
import type { SourceEditor } from './ast.ts';
import { CONFIG_SOURCES, importedName, isModuleExports } from './ast.ts';

const CONFIG_KEYS = new Set(['root', 'test', 'extends']);

// A conditional spread of build/server options cannot change test ownership.
// Unknown spreads (including imported objects) must still be reviewed.
function unrelatedSpread(node: Node): boolean {
  if (node.type === 'ConditionalExpression') {
    return unrelatedSpread(node.consequent) && unrelatedSpread(node.alternate);
  }
  return (
    node.type === 'ObjectExpression' &&
    node.properties.every((property) =>
      property.type === 'SpreadElement'
        ? unrelatedSpread(property.argument)
        : !property.computed && !CONFIG_KEYS.has(propertyName(property.key) ?? 'test'),
    )
  );
}

/** Find the object literal that a config export evaluates to, without
 * evaluating user code. Only a single unconditional return is supported;
 * nested callback returns and conditional exits are not alternative configs.
 * Return the original object so edits keep its spans. The caller checks how
 * spreads and duplicate keys in the object affect the keys it reads. */
export function resolveConfigExpression(
  editor: SourceEditor,
  node: Node | null | undefined,
): ObjectExpression | undefined {
  if (node?.type === 'Identifier') {
    const binding = editor.binding(node);
    if (
      binding?.references.some((reference) => {
        const parent = editor.parent(reference);
        return !(
          parent?.type === 'ExportDefaultDeclaration' ||
          (parent?.type === 'AssignmentExpression' &&
            parent.right === reference &&
            isModuleExports(editor, parent.left)) ||
          (parent?.type === 'CallExpression' &&
            parent.arguments[0] === reference &&
            ['defineConfig', 'defineProject'].includes(
              importedName(editor, parent.callee, CONFIG_SOURCES) ?? '',
            ))
        );
      })
    ) {
      return undefined;
    }
    node =
      binding?.constant && binding.declaration.type === 'VariableDeclarator'
        ? binding.declaration.init
        : undefined;
  }
  if (node?.type === 'CallExpression') {
    node = ['defineConfig', 'defineProject'].includes(
      importedName(editor, node.callee, CONFIG_SOURCES) ?? '',
    )
      ? node.arguments[0]
      : undefined;
  }
  if (
    node?.type === 'ArrowFunctionExpression' ||
    node?.type === 'FunctionExpression' ||
    node?.type === 'FunctionDeclaration'
  ) {
    if (node.generator) {
      return undefined;
    }
    const body = node.body;
    if (!body) {
      return undefined;
    }
    if (body.type === 'BlockStatement') {
      const last = body.body.at(-1);
      // Do not follow returned aliases: a constant binding does not establish
      // that its object was not mutated or passed to another function.
      if (
        last?.type !== 'ReturnStatement' ||
        !body.body.slice(0, -1).every((statement) => statement.type === 'VariableDeclaration')
      ) {
        return undefined;
      }
      node = last.argument;
    } else {
      node = body;
    }
  }
  return node?.type === 'ObjectExpression' ? node : undefined;
}

// The config objects that the file exports, read without running config code.
export function exportedConfigObjects(editor: SourceEditor): Array<ObjectExpression> {
  const objects: Array<ObjectExpression> = [];
  for (const statement of editor.ast.body) {
    let exported: Node | undefined;
    if (statement.type === 'ExportDefaultDeclaration') {
      exported = statement.declaration;
    } else if (
      statement.type === 'ExpressionStatement' &&
      statement.expression.type === 'AssignmentExpression' &&
      isModuleExports(editor, statement.expression.left)
    ) {
      exported = statement.expression.right;
    }
    const object = exported && resolveConfigExpression(editor, unwrapTypeExpression(exported));
    if (object) {
      objects.push(object);
    }
  }
  return objects;
}

/** Read a Vitest config object. Reject spreads that can set `root`, `test`,
 * or `extends`, and computed or duplicate keys. */
export function resolveConfigObject(
  editor: SourceEditor,
  node: Node | null | undefined,
): ObjectExpression | undefined {
  const object = resolveConfigExpression(editor, node);
  if (!object) {
    return undefined;
  }
  const names = new Set<string>();
  for (const property of object.properties) {
    if (property.type === 'SpreadElement') {
      if (!unrelatedSpread(property.argument)) {
        return undefined;
      }
      continue;
    }
    const name = propertyName(property.key);
    if (property.computed || property.kind !== 'init' || name === undefined || names.has(name)) {
      return undefined;
    }
    names.add(name);
  }
  return object;
}
