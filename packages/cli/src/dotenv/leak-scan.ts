// Finds the values of sensitive env items in files: in the output of a build
// (`build-scan.ts`) and in the files of a project (`scan.ts`).

import { constants } from 'node:buffer';
import fs from 'node:fs';

import type { LoadedEnvGraph } from './integration.ts';
import { loadedText } from './integration.ts';

/** The first place of a sensitive value in one file. */
export interface Leak {
  /** The item of the schema. */
  key: string;
  file: string;
  line: number;
  column: number;
}

/** The texts that a file must not have, for one sensitive item. */
export interface SensitiveItem {
  key: string;
  texts: ReadonlyArray<Buffer>;
}

// Shorter values, such as a region, occur in text that has nothing to do with
// the env config. An entry of a list or an object, such as `admin` in a list of
// roles, is often a word, so it must be longer.
export const MIN_LENGTH = 5;
const MIN_ENTRY_LENGTH = 12;

/** The strings in the entries of an array or an object. */
function entryStrings(value: unknown): Array<string> {
  if (typeof value !== 'object' || value === null) {
    return [];
  }
  return Object.values(value).flatMap((entry: unknown) =>
    typeof entry === 'string' ? [entry] : entryStrings(entry),
  );
}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeJson(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

/** The forms that `text` can have in a file, such as in a JavaScript string. */
function writtenForms(text: string): Array<string> {
  const json = escapeJson(text);
  const forms = [
    text,
    json,
    json.replaceAll(String.raw`\"`, '"'),
    json.replaceAll(String.raw`\"`, '"').replaceAll("'", String.raw`\'`),
    text.replaceAll(/[\\`]|\$\{/g, String.raw`\$&`),
    text.replaceAll(/[&<>]/g, (char) => HTML_ENTITIES[char]),
    text.replaceAll(/[&<>"']/g, (char) => HTML_ENTITIES[char]),
    encodeURIComponent(Buffer.from(text).toString()),
  ];
  // One line of a key in PEM format identifies the key, whatever stands for
  // the line breaks.
  const keyLines = text.includes('\n')
    ? text.split(/\r?\n/).filter((line) => /^[\w+/=-]{32,}$/.test(line))
    : [];
  // A source map has the source code in a JSON string.
  return [...forms, ...forms.map(escapeJson), ...keyLines];
}

/**
 * The sensitive items of `config` that have a text to look for.
 * `@sensitive={preventLeaks=false}` turns the scan off for one item.
 */
export function sensitiveItems(config: LoadedEnvGraph['config']): Array<SensitiveItem> {
  return Object.entries(config)
    .filter(([, item]) => item.isSensitive && item.preventLeaks !== false)
    .map(([key, item]) => {
      const texts = [loadedText(item) ?? ''].filter((text) => text.length >= MIN_LENGTH);
      const entries = entryStrings(item.value).filter((text) => text.length >= MIN_ENTRY_LENGTH);
      const forms = new Set([...texts, ...entries].flatMap(writtenForms));
      return { key, texts: Array.from(forms, (text) => Buffer.from(text)) };
    })
    .filter(({ texts }) => texts.length > 0);
}

const SAMPLE_SIZE = 8192;

/** Whether `content` has a NUL character near its start, as an image has. */
export function isBinary(content: Buffer): boolean {
  return content.subarray(0, SAMPLE_SIZE).includes(0);
}

/**
 * The content of a text file, or `undefined` for a file that the scan skips: a
 * binary file, such as an image, or a file that is too large for a string.
 */
export function readText(file: string): Buffer | undefined {
  const descriptor = fs.openSync(file, 'r');
  try {
    const sample = Buffer.alloc(SAMPLE_SIZE);
    const length = fs.readSync(descriptor, sample);
    const isSkipped =
      isBinary(sample.subarray(0, length)) ||
      fs.fstatSync(descriptor).size > constants.MAX_STRING_LENGTH;
    return isSkipped ? undefined : fs.readFileSync(file);
  } finally {
    fs.closeSync(descriptor);
  }
}

/** The offset of the first text of `item` in `content`, or `undefined`. */
function firstOffset(content: Buffer, item: SensitiveItem): number | undefined {
  const offsets = item.texts.map((text) => content.indexOf(text)).filter((offset) => offset !== -1);
  return offsets.length > 0 ? Math.min(...offsets) : undefined;
}

/** A file in a data URL, such as an inline source map or a small asset. */
interface DataUrl {
  offset: number;
  content: Buffer;
}

function dataUrls(content: Buffer): Array<DataUrl> {
  if (!content.includes(';base64,')) {
    return [];
  }
  return Array.from(content.toString('latin1').matchAll(/;base64,([\w+/]+)/g), (match) => ({
    offset: match.index,
    content: Buffer.from(match[1], 'base64'),
  })).filter((url) => !isBinary(url.content));
}

/** The items that `content` has a text of: the first place of each one. */
export function findLeaks(
  file: string,
  content: Buffer,
  items: ReadonlyArray<SensitiveItem>,
): Array<Leak> {
  if (items.length === 0 || isBinary(content)) {
    return [];
  }
  const urls = dataUrls(content);
  return items.flatMap((item) => {
    const offset =
      firstOffset(content, item) ??
      urls.find((url) => firstOffset(url.content, item) !== undefined)?.offset;
    if (offset === undefined) {
      return [];
    }
    const before = content.subarray(0, offset).toString('utf8');
    const line = before.split('\n').length;
    return [{ key: item.key, file, line, column: before.length - before.lastIndexOf('\n') }];
  });
}

/**
 * The first `limit` of `leaks` as lines of a report. They name the items and
 * never show a value.
 */
export function leakLines(
  leaks: ReadonlyArray<Leak>,
  displayPath: (file: string) => string,
  limit = 20,
): Array<string> {
  const lines = leaks
    .slice(0, limit)
    .map(({ key, file, line, column }) => `  ${key}: ${displayPath(file)}:${line}:${column}`);
  return leaks.length > limit ? [...lines, `  and ${leaks.length - limit} more`] : lines;
}
