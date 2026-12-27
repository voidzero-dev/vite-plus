import fs from 'node:fs';
import path from 'node:path';

import { isString } from '../migration/ast-utils.ts';
import { replaceConfigInScript } from '../migration/migrator/vite-config.ts';
import { SourceEditor } from '../migration/vitest-v5/ast.ts';
import type { JsonValue } from '../utils/json.ts';
import { editJsonFile, isJsonFile, isJsonObject, readJsonValue } from '../utils/json.ts';
import { replaceFileInTsconfig, TSCONFIG_FILE_RE } from '../utils/tsconfig.ts';
import { SCRIPT_EXTENSIONS } from '../vpx-script.ts';

/**
 * Make the tsconfig lists, script arguments, and imports in these files that name the config file
 * `from` name `to`, the config file that the project uses instead. Both are in the same directory.
 */
export function replaceConfigReferences(
  files: ReadonlyArray<string>,
  from: string,
  to: string,
): void {
  for (const file of files) {
    const name = path.basename(file);
    if (TSCONFIG_FILE_RE.test(name)) {
      replaceFileInTsconfig(file, from, to);
    } else if (name === 'package.json') {
      replaceInManifest(file, from, to);
    } else if (SCRIPT_EXTENSIONS.includes(path.extname(name))) {
      replaceInModule(file, from, to);
    }
  }
}

/** Update the config arguments in `scripts` and `lint-staged`. */
function replaceInManifest(file: string, from: string, to: string): void {
  // A template can contain a manifest with placeholders, which is not valid JSON.
  if (
    !fs.readFileSync(file, 'utf8').includes(path.basename(from)) ||
    !isJsonFile(file) ||
    !isJsonObject(readJsonValue(file))
  ) {
    return;
  }
  let isChanged = false;
  const replace = (command: JsonValue): JsonValue => {
    if (typeof command !== 'string') {
      return command;
    }
    const replaced = replaceConfigInScript(command, path.dirname(file), from, to);
    isChanged ||= replaced !== command;
    return replaced;
  };
  editJsonFile(file, (manifest) => {
    for (const field of ['scripts', 'lint-staged']) {
      const commands = manifest[field];
      if (isJsonObject(commands)) {
        manifest[field] = Object.fromEntries(
          Object.entries(commands).map(([name, value = null]): [string, JsonValue] => [
            name,
            Array.isArray(value) ? value.map(replace) : replace(value),
          ]),
        );
      }
    }
    return isChanged ? manifest : undefined;
  });
}

const SPECIFIER_PARENTS = new Set([
  'ImportDeclaration',
  'ExportNamedDeclaration',
  'ExportAllDeclaration',
  'ImportExpression',
  'TSImportType',
]);

/** Update imports, and relative paths such as `extends` in a Vitest project. */
function replaceInModule(file: string, from: string, to: string): void {
  const source = fs.readFileSync(file, 'utf8');
  if (!source.includes(path.parse(from).name)) {
    return;
  }
  let editor: SourceEditor;
  try {
    editor = new SourceEditor(file, source);
  } catch {
    // The file is not valid code, for example because it has placeholders.
    return;
  }
  editor.visit({
    Literal: (node) => {
      // The offsets in a string with escapes differ from the offsets in the source.
      if (!isString(node) || editor.text(node).slice(1, -1) !== node.value) {
        return;
      }
      const parent = editor.parent(node);
      const isSpecifier =
        parent !== undefined &&
        (SPECIFIER_PARENTS.has(parent.type) ||
          (parent.type === 'CallExpression' &&
            parent.callee.type === 'Identifier' &&
            parent.callee.name === 'require'));
      const replaced = replaceInPath(node.value, file, from, to, isSpecifier);
      if (replaced !== node.value) {
        editor.edit(node.start + 1, node.end - 1, replaced);
      }
    },
  });
  const { content } = editor.finish();
  if (content !== source) {
    fs.writeFileSync(file, content);
  }
}

/**
 * An import can also name `vite.config.ts` as `./vite.config.js` or `./vite.config`. A path without
 * a leading dot stays: `path.join(packageDir, 'vite.config.ts')` names the config of a package.
 */
function replaceInPath(
  value: string,
  file: string,
  from: string,
  to: string,
  isSpecifier: boolean,
): string {
  const target = path.resolve(path.dirname(file), value);
  const { dir, name } = path.parse(from);
  const names = isSpecifier ? [from, toOutputName(from), path.join(dir, name)] : [from];
  if (!value.startsWith('.') || !names.includes(target)) {
    return value;
  }
  // TypeScript rejects a `.ts` extension by default, and resolves `.js` to the `.ts` file.
  const usesOutputName = isSpecifier && /\.[cm]?tsx?$/.test(file) && !value.endsWith('ts');
  return (
    value.slice(0, -path.basename(target).length) +
    path.basename(usesOutputName ? toOutputName(to) : to)
  );
}

function toOutputName(file: string): string {
  return file.replace(/ts$/, 'js');
}
