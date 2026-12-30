import type {
  ArrayExpression,
  ArrowFunctionExpression,
  Function,
  Node,
  ObjectExpression,
  ObjectProperty,
  Program,
  Span,
} from '@oxc-project/types';

import {
  isString,
  memberName,
  objectProperty,
  parseSource,
  propertyName,
  unwrapTypeExpression,
} from '../ast-utils.ts';

interface Binding {
  declaration: Node;
  references: Array<Node>;
  constant: boolean;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

type NodeByType = { [Variant in Node as Variant['type']]: Variant };
type Visitors = { [Type in keyof NodeByType]?: (node: NodeByType[Type]) => void };

export function isNode(value: unknown): value is Node {
  return typeof value === 'object' && value !== null && 'type' in value && 'start' in value;
}

export interface VitestV5Finding {
  file: string;
  line: number;
  column: number;
  code: string;
  severity: 'review' | 'block';
  message: string;
}

export interface RewriteResult {
  content: string;
  findings: Array<VitestV5Finding>;
}

export interface SourceOptions {
  preserveV4: boolean;
  reviewV4?: boolean;
  browser?: boolean;
  browserPossible?: boolean;
  globals?: boolean;
  reviewGlobals?: boolean;
  ownershipReason?: string;
  temporalPolyfill?: boolean;
}

export function isModuleExports(editor: SourceEditor, node: Node): boolean {
  return (
    node.type === 'MemberExpression' &&
    !node.computed &&
    node.object.type === 'Identifier' &&
    node.object.name === 'module' &&
    propertyName(node.property) === 'exports' &&
    !editor.binding(node.object)
  );
}

/** Consider both possible project lists without evaluating environment-dependent
 * config code. Unknown spreads stay in the list for a localized review. */
export function projectElements(node: ArrayExpression): Array<Node | null> {
  const expand = (value: Node): Array<Node | null> | undefined => {
    if (value.type === 'ArrayExpression') {
      return projectElements(value);
    }
    if (value.type === 'ConditionalExpression') {
      const consequent = expand(value.consequent);
      const alternate = expand(value.alternate);
      // Conditional exclusions affect sibling string projects. Flattening them
      // would incorrectly exclude files when that branch is inactive.
      if (
        consequent &&
        alternate &&
        ![...consequent, ...alternate].some(
          (entry) => isString(entry) && entry.value.startsWith('!'),
        )
      ) {
        return [...consequent, ...alternate];
      }
    }
    return undefined;
  };
  return node.elements.flatMap((entry) =>
    entry?.type === 'SpreadElement' ? (expand(entry.argument) ?? [entry]) : [entry],
  );
}

export function importedName(
  editor: SourceEditor,
  node: Node | null | undefined,
  sources: ReadonlySet<string>,
): string | undefined {
  if (
    node?.type === 'MemberExpression' &&
    !node.optional &&
    !node.computed &&
    node.object.type === 'Identifier'
  ) {
    const declaration = editor.binding(node.object)?.declaration;
    const parent = declaration && editor.parent(declaration);
    if (
      declaration?.type === 'ImportNamespaceSpecifier' &&
      parent?.type === 'ImportDeclaration' &&
      parent.importKind !== 'type' &&
      sources.has(parent.source.value)
    ) {
      return propertyName(node.property);
    }
  }
  if (node?.type !== 'Identifier') {
    return undefined;
  }
  const declaration = editor.binding(node)?.declaration;
  const parent = declaration && editor.parent(declaration);
  if (declaration?.type !== 'ImportSpecifier' || parent?.type !== 'ImportDeclaration') {
    return undefined;
  }
  if (declaration.importKind === 'type' || parent.importKind === 'type') {
    return undefined;
  }
  if (sources.has(parent.source.value)) {
    return propertyName(declaration.imported);
  }
  return undefined;
}

export const ROOT_TEST_SOURCES = new Set(['vitest', 'vite-plus/test', '@vitest/runner']);
export const CONFIG_SOURCES = new Set([
  'vitest/config',
  'vite-plus',
  'vite-plus/test/config',
  'vite',
]);
export const NODE_SOURCES = new Set(['vitest/node', 'vite-plus/test/node']);

export function testApiName(
  editor: SourceEditor,
  node: Node | null | undefined,
  globals = false,
): string | undefined {
  const imported = importedName(editor, node, ROOT_TEST_SOURCES);
  if (imported) {
    return imported;
  }
  if (node?.type === 'MemberExpression' && !node.optional && isImportMetaVitest(node.object)) {
    return memberName(node);
  }
  const binding = node && editor.binding(node);
  const property = binding?.declaration;
  const pattern = property && editor.parent(property);
  const declaration = pattern && editor.parent(pattern);
  if (
    binding?.constant &&
    property?.type === 'Property' &&
    !property.computed &&
    property.value.type === 'Identifier' &&
    pattern?.type === 'ObjectPattern' &&
    declaration?.type === 'VariableDeclarator' &&
    isImportMetaVitest(declaration.init)
  ) {
    return propertyName(property.key);
  }
  if (globals && node?.type === 'Identifier' && !editor.binding(node)) {
    return node.name;
  }
  return undefined;
}

export function isImportMetaVitest(node: Node | null | undefined): boolean {
  return (
    node?.type === 'MemberExpression' &&
    !node.optional &&
    memberName(node) === 'vitest' &&
    node.object.type === 'MetaProperty' &&
    node.object.meta.name === 'import' &&
    node.object.property.name === 'meta'
  );
}

export interface AddedProperty {
  key: string;
  value: string | Array<AddedProperty>;
  comment?: string;
}

function printAddedProperty(property: AddedProperty, indent: string, newline: string): string {
  const comment = property.comment
    ? `${property.comment.replaceAll('\n', `${newline}${indent}`)}${newline}${indent}`
    : '';
  const value =
    typeof property.value === 'string'
      ? property.value
      : printAddedObject(property.value, indent, newline);
  return `${comment}${property.key}: ${value}`;
}

/** Format generated objects without reindenting copied expressions or string literals. */
export function printAddedObject(
  properties: Array<AddedProperty>,
  indent = '',
  newline = '\n',
): string {
  const childIndent = `${indent}  `;
  return `{${newline}${properties
    .map((property) => `${childIndent}${printAddedProperty(property, childIndent, newline)}`)
    .join(`,${newline}`)}${newline}${indent}}`;
}

/** Offset edits retain comments and formatting outside the precise changed span. */
export class SourceEditor {
  readonly ast: Program;
  readonly comments: Array<Span>;
  readonly findings: Array<VitestV5Finding> = [];
  private readonly nodes: Array<Node> = [];
  private readonly parents = new Map<Node, Node>();
  private readonly bindings = new Map<number, Binding>();
  private readonly names = new Set<string>();
  private readonly edits: Array<Edit> = [];
  private readonly firstEditBySpan = new Map<string, Edit>();
  private readonly additions = new Map<ObjectExpression, Map<string, AddedProperty>>();
  private readonly reported = new Set<string>();
  private lineStarts?: Array<number>;

  constructor(
    readonly file: string,
    readonly source: string,
  ) {
    const parsed = parseSource(file, source);
    this.ast = parsed.program;
    this.comments = parsed.comments;
    const identifiers = new Map<number, Node>();
    const index = (node: Node, parent?: Node) => {
      this.nodes.push(node);
      if (parent) {
        this.parents.set(node, parent);
      }
      if (node.type === 'Identifier') {
        identifiers.set(node.start, node);
        this.names.add(node.name);
      }
      for (const value of Object.values(node)) {
        for (const child of Array.isArray(value) ? value : [value]) {
          if (isNode(child)) {
            index(child, node);
          }
        }
      }
    };
    index(this.ast);
    for (const binding of parsed.bindings) {
      const identifier = identifiers.get(binding.start);
      const declaration = identifier && this.parent(identifier);
      if (!declaration) {
        continue;
      }
      const references = binding.references.map((start) => identifiers.get(start)).filter(isNode);
      const resolved = { declaration, references, constant: binding.constant };
      for (const start of [binding.start, ...binding.references]) {
        this.bindings.set(start, resolved);
      }
    }
  }

  visit(visitors: Visitors): void {
    function dispatch<Type extends keyof NodeByType>(type: Type, node: NodeByType[Type]) {
      visitors[type]?.(node);
    }
    for (const node of this.nodes) {
      dispatch(node.type, node);
    }
  }

  parent(node: Node): Node | undefined {
    return this.parents.get(node);
  }

  /** `node` with the type expressions around it, such as `node as Plugin`. */
  withType(node: Node): Node {
    const parent = this.parent(node);
    return parent && unwrapTypeExpression(parent) !== parent ? this.withType(parent) : node;
  }

  functionParent(node: Node): Function | ArrowFunctionExpression | undefined {
    let parent = this.parent(node);
    while (parent) {
      if (
        parent.type === 'FunctionDeclaration' ||
        parent.type === 'FunctionExpression' ||
        parent.type === 'ArrowFunctionExpression'
      ) {
        return parent;
      }
      parent = this.parent(parent);
    }
    return undefined;
  }

  binding(node: Node): Binding | undefined {
    return node.type === 'Identifier' ? this.bindings.get(node.start) : undefined;
  }

  uniqueName(base: string, preferBase = false): string {
    let name = preferBase && !this.names.has(base) ? base : `_${base}`;
    let suffix = 2;
    while (this.names.has(name)) {
      name = `_${base}${suffix++}`;
    }
    this.names.add(name);
    return name;
  }

  text(node: Node): string {
    return this.source.slice(node.start, node.end);
  }

  replace(node: Node, text: string): void {
    this.edit(node.start, node.end, text);
  }

  edit(start: number, end: number, text: string): void {
    const key = `${start}:${end}`;
    const same = this.firstEditBySpan.get(key);
    if (same?.text === text) {
      return;
    }
    if (same && start === end) {
      same.text += text;
      return;
    }
    const edit = { start, end, text };
    this.edits.push(edit);
    if (!same) {
      this.firstEditBySpan.set(key, edit);
    }
  }

  add(
    object: ObjectExpression,
    key: string,
    value: AddedProperty['value'],
    comment?: string,
  ): void {
    if (objectProperty(object, key)) {
      return;
    }
    let additions = this.additions.get(object);
    if (!additions) {
      additions = new Map();
      this.additions.set(object, additions);
    }
    additions.set(key, { key, value, comment });
  }

  /**
   * The offset of the comma in the text between two items of a list, which has
   * only trivia and punctuation. A comma in a comment does not count.
   */
  commaBetween(start: number, end: number): number | undefined {
    return this.offsetBetween(',', start, end);
  }

  /** The offset of the first `character` between two nodes, outside of a comment. */
  offsetBetween(character: string, start: number, end: number): number | undefined {
    for (let index = start; index < end; index++) {
      const comment = this.comments.find((span) => span.start <= index && index < span.end);
      if (comment) {
        index = comment.end - 1;
      } else if (this.source[index] === character) {
        return index;
      }
    }
    return undefined;
  }

  remove(object: ObjectExpression, prop: ObjectProperty): void {
    const index = object.properties.indexOf(prop);
    const nextStart = object.properties[index + 1]?.start ?? object.end - 1;
    const previousEnd = object.properties[index - 1]?.end ?? object.start + 1;
    const followingComma = this.commaBetween(prop.end, nextStart);
    const precedingComma = this.commaBetween(previousEnd, prop.start);
    this.replace(prop, '');
    const comma = followingComma ?? precedingComma;
    if (comma !== undefined) {
      this.edit(comma, comma + 1, '');
    }
  }

  report(
    node: Node | undefined,
    code: string,
    message: string,
    severity: VitestV5Finding['severity'] = 'review',
  ): void {
    const start = node?.start ?? 0;
    const lineStarts = (this.lineStarts ??= [
      0,
      ...Array.from(
        this.source.matchAll(/\r\n|[\r\n\u2028\u2029]/g),
        (match) => match.index + match[0].length,
      ),
    ]);
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (lineStarts[mid] <= start) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    const line = low + 1;
    const column = start - lineStarts[low] + 1;
    const key = `${line}:${column}:${code}:${message}`;
    if (!this.reported.has(key)) {
      this.reported.add(key);
      this.findings.push({ file: this.file, line, column, code, severity, message });
    }
  }

  finish(): RewriteResult {
    for (const [object, additions] of this.additions) {
      const start = object.start + 1;
      const first = object.properties[0]?.start ?? object.end - 1;
      const prefix = this.source.slice(start, first);
      const newline = this.source.includes('\r\n') ? '\r\n' : '\n';
      const multilinePrefix = prefix.includes('\n');
      const multiline =
        multilinePrefix ||
        [...additions.values()].some(({ comment, value }) => comment || Array.isArray(value));
      const indent =
        this.source.slice(this.source.lastIndexOf('\n', first) + 1, first).match(/^[\t ]*/)?.[0] ??
        '';
      let objectIndent = indent;
      if (!multilinePrefix) {
        // Nested inline objects share a source line. Account for their depth
        // when generated comments expand them onto separate lines.
        const lineStart = this.source.lastIndexOf('\n', object.start) + 1;
        let parent = this.parent(object);
        while (parent && parent.start >= lineStart) {
          if (parent.type === 'ObjectExpression') {
            objectIndent += '  ';
          }
          parent = this.parent(parent);
        }
      }
      const propertyIndent =
        multilinePrefix && object.properties.length ? indent : `${objectIndent}  `;
      const entries = Array.from(additions.values(), (property) =>
        printAddedProperty(property, propertyIndent, newline),
      );
      // A generated line comment must end before the original inline properties
      // or closing brace. Keep the original trivia, including existing comments.
      const suffix =
        multiline && !multilinePrefix
          ? `${newline}${object.properties.length ? propertyIndent : objectIndent}`
          : '';
      this.edit(
        start,
        multiline && !multilinePrefix && /^\s*$/.test(prefix) ? first : start,
        multiline
          ? `${newline}${propertyIndent}${entries.join(`,${newline}${propertyIndent}`)}${object.properties.length ? ',' : ''}${suffix}`
          : ` ${entries.join(', ')}${object.properties.length ? ',' : ''} `,
      );
    }
    const edits = this.edits.toSorted((a, b) => b.start - a.start || b.end - a.end);
    let result = this.source;
    let previousStart = this.source.length + 1;
    for (const edit of edits) {
      if (edit.end > previousStart) {
        this.report(
          undefined,
          'overlapping-edits',
          'Review the overlapping Vitest transformations; this file was not changed.',
        );
        return { content: this.source, findings: this.findings };
      }
      result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
      previousStart = edit.start;
    }
    if (result !== this.source) {
      try {
        parseSource(this.file, result);
      } catch {
        this.report(
          undefined,
          'unsafe-syntax',
          'The proposed transform did not parse. Review this file manually; it was not changed.',
        );
        return { content: this.source, findings: this.findings };
      }
    }
    return { content: result, findings: this.findings };
  }
}
