import fs from 'node:fs';

import type { Node } from '@oxc-project/types';

import { isObjectValue } from '../utils/json-value.ts';
import { readJsonValue } from '../utils/json.ts';
import { isString, propertyName, unwrapTypeExpression } from './ast-utils.ts';
import { SourceEditor } from './vitest-v5/ast.ts';

/** The texts in the `ignorePatterns` of an Oxlint or Oxfmt config, without those that it imports. */
export function readIgnorePatterns(file: string): Array<string> {
  const patterns: Array<string> = [];
  try {
    if (/\.jsonc?$/.test(file)) {
      const config = readJsonValue(file, true);
      const list = isObjectValue(config) ? config.ignorePatterns : undefined;
      return Array.isArray(list) ? list.filter((entry) => typeof entry === 'string') : [];
    }
    const editor = new SourceEditor(file, fs.readFileSync(file, 'utf8'));
    editor.visit({
      // The config can be the argument of a call, or a constant.
      Property(node) {
        if (propertyName(node.key) === 'ignorePatterns') {
          patterns.push(...readTexts(editor, node.value));
        }
      },
    });
  } catch {
    // The config may use syntax that the parser does not support.
  }
  return patterns;
}

function readTexts(editor: SourceEditor, node: Node): Array<string> {
  const binding = editor.binding(node);
  const value =
    binding?.constant && binding.declaration.type === 'VariableDeclarator'
      ? binding.declaration.init
      : node;
  const list = value && unwrapTypeExpression(value);
  return list?.type === 'ArrayExpression'
    ? list.elements.flatMap((entry) => {
        if (entry?.type === 'SpreadElement') {
          return readTexts(editor, entry.argument);
        }
        return isString(entry) ? [entry.value] : [];
      })
    : [];
}
