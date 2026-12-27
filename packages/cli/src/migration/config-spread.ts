import fs from 'node:fs';

import type { Node, ObjectExpression, SpreadElement } from '@oxc-project/types';

import { objectProperty, propertyName, unwrapTypeExpression } from './ast-utils.ts';
import { SourceEditor } from './vitest-v5/ast.ts';

/** Whether the file exports the object, or returns it from the exported function. */
function isConfigObject(editor: SourceEditor, object: ObjectExpression): boolean {
  let node: Node = object;
  for (let parent = editor.parent(node); parent; node = parent, parent = editor.parent(node)) {
    switch (parent.type) {
      case 'ExportDefaultDeclaration':
        return true;
      case 'CallExpression':
        return parent.callee.type === 'Identifier' && parent.callee.name === 'defineConfig';
      // The object is a part of another value, or the result of a local function.
      case 'Property':
      case 'ArrayExpression':
      case 'SpreadElement':
      case 'VariableDeclarator':
      case 'ExpressionStatement':
        return false;
      case 'BlockStatement':
        if (node.type === 'FunctionDeclaration') {
          return false;
        }
        break;
      default:
    }
  }
  return false;
}

function configObjects(editor: SourceEditor): Array<ObjectExpression> {
  const objects: Array<ObjectExpression> = [];
  editor.visit({
    ObjectExpression(object) {
      if (isConfigObject(editor, object)) {
        objects.push(object);
      }
    },
  });
  return objects;
}

/**
 * Whether a spread can set the key. The merge changes `return config` to `return { fmt, ...config }`,
 * so this reads the keys of a variable with an object literal. Each other spread can set any key.
 */
function canSet(editor: SourceEditor, { argument }: SpreadElement, key: string): boolean {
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

/** Whether a config object has a `configKey` block and a spread on that side that can set it. */
function hasSpread(editor: SourceEditor, configKey: string, side: 'before' | 'after'): boolean {
  return configObjects(editor).some((object) => {
    const block = objectProperty(object, configKey);
    return (
      !!block &&
      object.properties.some(
        (property) =>
          property.type === 'SpreadElement' &&
          property.start < block.start === (side === 'before') &&
          canSet(editor, property, configKey),
      )
    );
  });
}

/** Move the `configKey` block of each config object after the last spread of the object. */
export function moveAfterSpreads(file: string, source: string, configKey: string): string {
  const editor = new SourceEditor(file, source);
  for (const object of configObjects(editor)) {
    const block = objectProperty(object, configKey);
    const spread = object.properties.findLast(({ type }) => type === 'SpreadElement');
    if (!block || !spread || spread.start < block.start) {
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
 * properties, so a spread such as `...shared` can replace it. In that case, move the block.
 */
export function placeMergedBlock(file: string, source: string, configKey: string): string {
  try {
    return hasSpread(new SourceEditor(file, source), configKey, 'after')
      ? moveAfterSpreads(file, source, configKey)
      : source;
  } catch {
    // The caller checks the syntax of the merge result.
    return source;
  }
}

/** Whether the `configKey` block can replace settings of a spread before it. */
export function followsSpread(file: string, configKey: string): boolean {
  try {
    const editor = new SourceEditor(file, fs.readFileSync(file, 'utf8'));
    return hasSpread(editor, configKey, 'before');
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
