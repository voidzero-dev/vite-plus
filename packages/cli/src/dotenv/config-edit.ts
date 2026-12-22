// Text edits of a Vite config object that keep the style of the file: its
// quotes, indentation, semicolons, and whether an object spans lines.

import type { ArrayExpression, Node, ObjectExpression, Program, Span } from '@oxc-project/types';

import {
  isString,
  memberName,
  propertyName,
  unwrapTypeExpression,
} from '../migration/ast-utils.ts';
import { SourceEditor } from '../migration/vitest-v5/ast.ts';

const CONFIG_HELPERS = new Set(['defineConfig', 'defineProject']);

/** Whether `name` is a function of `vite-plus`, `vite`, or `vitest/config` that takes a config. */
export function isConfigHelper(name: string | undefined): boolean {
  return name !== undefined && CONFIG_HELPERS.has(name);
}

const OTHER_CONFIG_MODULE =
  /^(?:vite|rolldown-vite|vitest|vite-plus\/test|@voidzero-dev\/vite-plus(?:-core|-test)?)(?:\/|$)/;

/**
 * Whether the `defineConfig` of `module` is not the one of `vite-plus`. A module
 * of the user, or an alias of the package, can return the one of `vite-plus`.
 */
export function isOtherConfigModule(module: string): boolean {
  return OTHER_CONFIG_MODULE.test(module);
}

/** Whether `node` is a call such as `defineConfig(...)` or `vite.defineConfig(...)`. */
function isDefineConfigCall(node: Node | undefined): boolean {
  return (
    node?.type === 'CallExpression' &&
    isConfigHelper(node.callee.type === 'Identifier' ? node.callee.name : memberName(node.callee))
  );
}

/**
 * Whether `object` is a Vite config: the argument of `defineConfig(...)`, the
 * default export, or the object that a `defineConfig` callback returns.
 */
function isConfigObject(editor: SourceEditor, object: ObjectExpression): boolean {
  const parent = editor.parent(editor.withType(object));
  if (parent?.type === 'ExportDefaultDeclaration' || isDefineConfigCall(parent)) {
    return true;
  }
  // A callback returns the object from its body, or an arrow function as its expression body.
  const callback =
    parent?.type === 'ReturnStatement' || parent?.type === 'ArrowFunctionExpression'
      ? editor.functionParent(object)
      : undefined;
  return callback !== undefined && isDefineConfigCall(editor.parent(editor.withType(callback)));
}

export interface ConfigSource {
  /** The Vite config object literals, in source order. */
  objects: Array<ObjectExpression>;
  /** The types that the config objects must satisfy, as in `{ ... } satisfies UserConfig`. */
  satisfiesTypes: Array<Node>;
  /** The top-level statements of the file. */
  body: Program['body'];
  /** The comments in the file. */
  comments: ReadonlyArray<Span>;
  /** The quote of the first string literal, or `"`, the formatter default. */
  quote: '"' | "'";
}

/** Parse a Vite config `file` for edits that keep its style. */
export function parseConfig(
  file: string,
  source: string,
  editor: SourceEditor = new SourceEditor(file, source),
): ConfigSource {
  const objects: Array<ObjectExpression> = [];
  const satisfiesTypes: Array<Node> = [];
  let quote: ConfigSource['quote'] | undefined;
  editor.visit({
    ObjectExpression(object) {
      if (isConfigObject(editor, object)) {
        objects.push(object);
      }
    },
    TSSatisfiesExpression(node) {
      const object = unwrapTypeExpression(node);
      if (object.type === 'ObjectExpression' && isConfigObject(editor, object)) {
        satisfiesTypes.push(node.typeAnnotation);
      }
    },
    Literal(node) {
      const first = source[node.start];
      quote ??= isString(node) && (first === "'" || first === '"') ? first : undefined;
    },
  });
  const { ast, comments } = editor;
  return { objects, satisfiesTypes, body: ast.body, comments, quote: quote ?? '"' };
}

/** The values of the `key` properties of `objects`. */
export function propertyValues(objects: ReadonlyArray<ObjectExpression>, key: string): Array<Node> {
  return objects.flatMap((object) =>
    object.properties.flatMap((property) =>
      property.type === 'Property' && propertyName(property.key) === key ? [property.value] : [],
    ),
  );
}

/** A line break as `source` has them, and the indentation of the line that contains `offset`. */
export function newLineAt(source: string, offset: number): string {
  const lineStart = source.lastIndexOf('\n', offset - 1) + 1;
  const indent = /^[ \t]*/.exec(source.slice(lineStart))?.[0] ?? '';
  return `${source.includes('\r\n') ? '\r\n' : '\n'}${indent}`;
}

/**
 * The end of a comment that follows `offset` on the same line, such as
 * `// build output` after `'dist',`, or `offset` when there is none. Text
 * inserted there stays off that comment.
 */
export function afterTrailingComment(
  source: string,
  offset: number,
  comments: ReadonlyArray<Span>,
): number {
  const comment = comments.find(
    (candidate) =>
      candidate.start >= offset &&
      /^[ \t]*$/.test(source.slice(offset, candidate.start)) &&
      !source.slice(candidate.start, candidate.end).includes('\n'),
  );
  return comment?.end ?? offset;
}

/**
 * `source` with `entry`, such as `fmt: { ... }`, added as the first entry of
 * `literal`, on its own line when the literal spans lines. The comments above the
 * first entry stay with it.
 */
export function insertFirstEntry(
  source: string,
  literal: ArrayExpression | ObjectExpression,
  entry: string,
  comments: ReadonlyArray<Span>,
): string {
  const isObject = literal.type === 'ObjectExpression';
  const firstStart = (isObject ? literal.properties[0] : literal.elements[0])?.start;
  const end = firstStart ?? literal.end - 1;
  const multiline = source.slice(literal.start, end).includes('\n');
  // In a literal that spans lines, a comment on the line of `{` or `[` belongs to that line.
  const leading = comments.find(
    (comment) =>
      comment.start > literal.start &&
      comment.end <= end &&
      (!multiline || source.slice(literal.start, comment.start).includes('\n')),
  );
  const insert = (offset: number, text: string) =>
    `${source.slice(0, offset)}${text}${source.slice(offset)}`;
  // An empty literal gets the entry after `{` or `[`, unless a comment on a
  // line of its own takes the place of the first entry. Objects pad their
  // braces with spaces, and arrays do not.
  if (firstStart === undefined && (leading === undefined || !multiline)) {
    const hasComments = comments.some(
      (comment) => comment.start > literal.start && comment.end < literal.end,
    );
    if (hasComments) {
      const spaced = /\s/.test(source[literal.start + 1] ?? '');
      return insert(literal.start + 1, isObject ? ` ${entry}` : `${entry}${spaced ? '' : ' '}`);
    }
    const [open, close] = isObject ? ['{ ', ' }'] : ['[', ']'];
    return `${source.slice(0, literal.start)}${open}${entry}${close}${source.slice(literal.end)}`;
  }
  const anchor = leading?.start ?? end;
  const separator = multiline ? newLineAt(source, anchor) : ' ';
  return insert(anchor, `${entry},${separator}`);
}

/** `value` as a string literal in `quote`. */
export function stringLiteral(value: string, quote: ConfigSource['quote']): string {
  const escaped = value.replaceAll('\\', String.raw`\\`).replaceAll(quote, `\\${quote}`);
  return `${quote}${escaped}${quote}`;
}
