// The project setup that `vp dotenv init` adds for the types file that varlock
// generates: TypeScript must see it, and the formatter must skip it, because
// varlock rewrites it in its own style on every load.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Node, ObjectExpression, ObjectProperty } from '@oxc-project/types';
import { minimatch } from 'minimatch';

import { hasConfigKey, mergeJsonConfig } from '../../binding/index.js';
import { isString, parseSource, propertyName } from '../migration/ast-utils.ts';
import { VITE_CONFIG_FILES } from '../utils/constants.ts';
import {
  appendMissingJsoncArrayItems,
  detectFormattingOptions,
  readJsonFile,
} from '../utils/json.ts';

/**
 * Whether a tsconfig `include` entry covers `file`, a path relative to the
 * tsconfig. An entry without a wildcard can name a directory, which includes
 * every file below it.
 */
export function includeCovers(entry: string, file: string): boolean {
  const pattern = entry.replace(/^\.\//, '').replace(/\/+$/, '');
  if (pattern === '' || pattern === '.') {
    return true;
  }
  return minimatch(file, pattern) || minimatch(file, `${pattern}/**/*`);
}

/**
 * Add `typesFile` to the `include` of the tsconfig that type-checks the app:
 * `tsconfig.app.json`, which Vite's templates reference from `tsconfig.json`,
 * or else `tsconfig.json`. A tsconfig without `include` covers every file, or
 * lists its files in `files`, so it stays unchanged.
 *
 * Returns the name of the changed tsconfig.
 */
export function includeInTsconfig(cwd: string, typesFile: string): string | undefined {
  const tsconfig = ['tsconfig.app.json', 'tsconfig.json']
    .map((name) => path.join(cwd, name))
    .find((file) => fs.existsSync(file));
  if (tsconfig === undefined) {
    return undefined;
  }
  let include;
  try {
    include = readJsonFile(tsconfig, true).include;
  } catch {
    return undefined;
  }
  if (!Array.isArray(include)) {
    return undefined;
  }
  const file = path
    .relative(path.dirname(tsconfig), path.resolve(cwd, typesFile))
    .split(path.sep)
    .join('/');
  if (include.some((entry) => typeof entry === 'string' && includeCovers(entry, file))) {
    return undefined;
  }
  const text = fs.readFileSync(tsconfig, 'utf8');
  fs.writeFileSync(
    tsconfig,
    appendMissingJsoncArrayItems(text, ['include'], include, [file], detectFormattingOptions(text)),
  );
  return path.basename(tsconfig);
}

function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'type' in value && 'start' in value;
}

function walk(node: Node, enter: (node: Node, parent: Node | undefined) => void, parent?: Node) {
  enter(node, parent);
  for (const value of Object.values(node)) {
    const children: Array<unknown> = Array.isArray(value) ? value : [value];
    for (const child of children) {
      if (isNode(child)) {
        walk(child, enter, node);
      }
    }
  }
}

/** The nearest ancestor that is not a parenthesized expression, starting at `node`. */
function unwrapParentheses(
  node: Node | undefined,
  parents: ReadonlyMap<Node, Node>,
): Node | undefined {
  let current = node;
  while (current?.type === 'ParenthesizedExpression') {
    current = parents.get(current);
  }
  return current;
}

function isDefineConfigCall(node: Node | undefined): boolean {
  return (
    node?.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'defineConfig'
  );
}

/**
 * Whether `object` is a Vite config: the argument of `defineConfig(...)`, the
 * default export, or the object that a `defineConfig` callback returns.
 */
function isConfigObject(object: ObjectExpression, parents: ReadonlyMap<Node, Node>): boolean {
  let parent = unwrapParentheses(parents.get(object), parents);
  if (parent?.type === 'ExportDefaultDeclaration' || isDefineConfigCall(parent)) {
    return true;
  }
  // A callback returns the object from its body, or an arrow function as its expression body.
  if (parent?.type === 'ReturnStatement') {
    parent = parents.get(parent);
    parent = parent?.type === 'BlockStatement' ? parents.get(parent) : parent;
  } else if (parent?.type !== 'ArrowFunctionExpression') {
    return false;
  }
  return (
    (parent?.type === 'ArrowFunctionExpression' || parent?.type === 'FunctionExpression') &&
    isDefineConfigCall(unwrapParentheses(parents.get(parent), parents))
  );
}

/** `value` as a string literal, in the quote style of the imports in `source`. */
function stringLiteral(source: string, value: string): string {
  const quote = /\bfrom\s+"/.test(source) && !/\bfrom\s+'/.test(source) ? '"' : "'";
  return `${quote}${value}${quote}`;
}

/** The indentation of the line that contains `offset`. */
function lineIndent(source: string, offset: number): string {
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  return /^[ \t]*/.exec(source.slice(lineStart))?.[0] ?? '';
}

/**
 * Insert `value`, a string literal, into the `fmt.ignorePatterns` of the Vite
 * config in `source`. Returns the new source, the unchanged source when the
 * pattern is already there, or `undefined` when the config has no single
 * `fmt` object literal to edit.
 */
export function addFmtIgnorePattern(
  file: string,
  source: string,
  value: string,
): string | undefined {
  const { program } = parseSource(file, source);
  // `walk` enters a node before its children, so the ancestors of a node are
  // in `parents` when it is checked.
  const parents = new Map<Node, Node>();
  const fmtValues: Array<Node> = [];
  walk(program, (node, parent) => {
    if (parent) {
      parents.set(node, parent);
    }
    if (node.type !== 'ObjectExpression' || !isConfigObject(node, parents)) {
      return;
    }
    for (const property of node.properties) {
      if (property.type === 'Property' && propertyName(property.key) === 'fmt') {
        fmtValues.push(property.value);
      }
    }
  });
  const [fmt] = fmtValues;
  if (fmtValues.length !== 1 || fmt?.type !== 'ObjectExpression') {
    return undefined;
  }
  const literal = stringLiteral(source, value);
  const ignorePatterns = fmt.properties.find(
    (property): property is ObjectProperty =>
      property.type === 'Property' && propertyName(property.key) === 'ignorePatterns',
  );
  const insert = (offset: number, text: string) =>
    source.slice(0, offset) + text + source.slice(offset);

  if (ignorePatterns === undefined) {
    if (fmt.properties.length === 0) {
      return `${source.slice(0, fmt.start)}{ ignorePatterns: [${literal}] }${source.slice(fmt.end)}`;
    }
    const first = fmt.properties[0];
    const multiline = source.slice(fmt.start, first.start).includes('\n');
    const separator = multiline ? `\n${lineIndent(source, first.start)}` : ' ';
    return insert(first.start, `ignorePatterns: [${literal}],${separator}`);
  }
  const array = ignorePatterns.value;
  if (array.type !== 'ArrayExpression') {
    return undefined;
  }
  if (array.elements.some((element) => isString(element) && element.value === value)) {
    return source;
  }
  const last = array.elements.at(-1);
  if (!last) {
    return `${source.slice(0, array.start)}[${literal}]${source.slice(array.end)}`;
  }
  const afterLast = source.slice(last.end, array.end - 1);
  const trailingComma = /^\s*,/.exec(afterLast);
  if (source.slice(array.start, last.start).includes('\n')) {
    const indent = lineIndent(source, last.start);
    return trailingComma
      ? insert(last.end + trailingComma[0].length, `\n${indent}${literal},`)
      : insert(last.end, `,\n${indent}${literal}`);
  }
  return insert(last.end, `, ${literal}`);
}

export type FormatterIgnoreResult =
  | { status: 'added'; configFile: string }
  | { status: 'present'; configFile: string }
  | { status: 'manual'; configFile: string | undefined };

/**
 * Add `typesFile` to `fmt.ignorePatterns` in the Vite config of `cwd`. A
 * config without `fmt` gets the key; one whose `fmt` is not an object literal
 * is left for the user.
 */
export function ignoreInFormatter(cwd: string, typesFile: string): FormatterIgnoreResult {
  const configPath = VITE_CONFIG_FILES.map((name) => path.join(cwd, name)).find((file) =>
    fs.existsSync(file),
  );
  if (configPath === undefined) {
    return { status: 'manual', configFile: undefined };
  }
  const configFile = path.basename(configPath);
  const pattern = typesFile.replace(/^\.\//, '');
  const source = fs.readFileSync(configPath, 'utf8');
  let updated: string | undefined;
  try {
    if (hasConfigKey(configPath, 'fmt')) {
      updated = addFmtIgnorePattern(configPath, source, pattern);
    } else {
      // `mergeJsonConfig` inserts the text of the file as the value.
      const valuePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-')), 'fmt.json');
      try {
        fs.writeFileSync(valuePath, `{ ignorePatterns: [${stringLiteral(source, pattern)}] }`);
        const result = mergeJsonConfig(configPath, valuePath, 'fmt');
        updated = result.updated ? result.content : undefined;
      } finally {
        fs.rmSync(path.dirname(valuePath), { recursive: true, force: true });
      }
    }
  } catch {
    updated = undefined;
  }
  if (updated === undefined) {
    return { status: 'manual', configFile };
  }
  if (updated === source) {
    return { status: 'present', configFile };
  }
  fs.writeFileSync(configPath, updated);
  return { status: 'added', configFile };
}
