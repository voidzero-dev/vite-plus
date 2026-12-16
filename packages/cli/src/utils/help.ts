import { statSync } from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters, styleText } from 'node:util';

export type CliDoc = {
  usage?: string;
  summary?: ReadonlyArray<string> | string;
  sections: ReadonlyArray<CliSection>;
  documentationUrl?: string;
  localDocumentation?: string;
};

export type CliSection = {
  title: string;
  lines?: ReadonlyArray<string> | string;
  rows?: ReadonlyArray<CliRow>;
};

export type CliRow = {
  label: string;
  description: ReadonlyArray<string> | string;
};

export type RenderCliDocOptions = {
  color?: boolean;
};

const HELP_RIGHT_MARGIN = 4;

function toLines(value?: ReadonlyArray<string> | string): Array<string> {
  if (!value) {
    return [];
  }

  return typeof value === 'string' ? [value] : [...value];
}

function visibleLength(value: string): number {
  return stripVTControlCharacters(value).length;
}

function padVisible(value: string, width: number): string {
  const padding = Math.max(0, width - visibleLength(value));
  return `${value}${' '.repeat(padding)}`;
}

function contentWidth(): number {
  const terminalWidth = process.stdout.columns;
  return Number.isFinite(terminalWidth) ? Math.max(0, terminalWidth - HELP_RIGHT_MARGIN) : Infinity;
}

function wrapLine(line: string, width: number): Array<string> {
  if (!Number.isFinite(width) || width <= 0 || visibleLength(line) <= width) {
    return [line];
  }

  const content = line.trim();
  if (!content) {
    return [line];
  }

  const indent = line.slice(0, line.length - line.trimStart().length);
  const output: Array<string> = [];
  let current = indent;

  for (const [, whitespace, word] of content.matchAll(/(\s*)(\S+)/gu)) {
    const separator = current === indent ? '' : whitespace;
    const candidate = `${current}${separator}${word}`;

    if (current === indent || visibleLength(candidate) <= width) {
      current = candidate;
    } else {
      output.push(current);
      current = `${indent}${word}`;
    }
  }

  output.push(current);
  return output;
}

function renderRows(rows: ReadonlyArray<CliRow>): Array<string> {
  if (rows.length === 0) {
    return [];
  }

  const labelWidth = Math.max(...rows.map((row) => visibleLength(row.label)));
  const descriptionWidth = contentWidth() - labelWidth - 4;
  const output: Array<string> = [];

  for (const row of rows) {
    const descriptionLines = toLines(row.description).flatMap((line) =>
      wrapLine(line, descriptionWidth),
    );

    if (descriptionLines.length === 0) {
      output.push(`  ${row.label}`);
      continue;
    }

    const [firstLine, ...rest] = descriptionLines;
    output.push(`  ${padVisible(row.label, labelWidth)}  ${firstLine}`);

    for (const line of rest) {
      output.push(`  ${' '.repeat(labelWidth)}  ${line}`);
    }
  }

  return output;
}

function heading(label: string, color: boolean): string {
  if (!color) {
    return `${label}:`;
  }

  return label === 'Usage'
    ? styleText('bold', `${label}:`)
    : styleText(['blue', 'bold'], `${label}:`);
}

function renderMutedCommentSuffix(line: string, color: boolean): string {
  if (!color) {
    return line;
  }

  const commentIndex = line.indexOf(' #');
  if (commentIndex === -1) {
    return line;
  }

  return `${line.slice(0, commentIndex)}${styleText('gray', line.slice(commentIndex))}`;
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function findLocalDocumentation(
  docPath: `/${string}`,
  cwd: string = process.cwd(),
): string | undefined {
  const startDir = path.resolve(cwd);
  const relativeDocPath = `${docPath.slice(1)}.md`;
  let dir = startDir;

  for (;;) {
    const candidate = path.join(dir, 'node_modules', 'vite-plus', 'docs', relativeDocPath);
    if (isExistingFile(path.join(dir, 'package.json')) && isExistingFile(candidate)) {
      return path.relative(startDir, candidate).split(path.sep).join('/');
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

export function renderCliDoc(doc: CliDoc, options: RenderCliDocOptions = {}): string {
  const color = options.color ?? true;
  const output: Array<string> = [];

  if (doc.usage) {
    const usage = color ? styleText('bold', doc.usage) : doc.usage;
    output.push(`${heading('Usage', color)} ${usage}`);
  }

  const summaryLines = toLines(doc.summary);
  if (summaryLines.length > 0) {
    if (output.length > 0) {
      output.push('');
    }
    output.push(...summaryLines);
  }

  for (const section of doc.sections) {
    if (output.length > 0) {
      output.push('');
    }
    output.push(heading(section.title, color));

    const lines = toLines(section.lines);
    if (lines.length > 0) {
      output.push(
        ...lines.flatMap((line) => wrapLine(renderMutedCommentSuffix(line, color), contentWidth())),
      );
    }

    if (section.rows && section.rows.length > 0) {
      output.push(...renderRows(section.rows));
    }
  }

  if (doc.documentationUrl) {
    if (output.length > 0) {
      output.push('');
    }
    const localSuffix = doc.localDocumentation ? ` (local: ${doc.localDocumentation})` : '';
    output.push(`${heading('Documentation', color)} ${doc.documentationUrl}${localSuffix}`);
  }

  output.push('');
  return output.join('\n');
}
