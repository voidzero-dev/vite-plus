// Finds the values of sensitive env items in files: in the output of a build
// (`build-scan.ts`) and in the files of a project (`scan.ts`).

import { constants } from 'node:buffer';
import fs from 'node:fs';

import type { LoadedEnvGraph, LoadedEnvItem } from './integration.ts';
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
// the env config. So do a number, such as a port or a timeout, `false`, and an
// entry of a list or an object, such as `admin` in a list of roles.
const MIN_LENGTH = 5;
const MIN_COMMON_LENGTH = 12;

function isLongEnough(text: string): boolean {
  const isCommon = text === 'false' || !Number.isNaN(Number(text));
  return text.length >= (isCommon ? MIN_COMMON_LENGTH : MIN_LENGTH);
}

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

/** The characters that a template engine writes as an entity, in text or in an attribute. */
const HTML_CHARACTERS = [/[&<]/g, /[&<>]/g, /[&<"]/g, /[&<>"']/g];

/** The characters that a serializer of the server state escapes, for JSON in a `<script>`. */
const SCRIPT_CHARACTERS = [/</g, /[<>/]/g, /[<>&]/g];

function unicodeEscape(char: string): string {
  return `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
}

function escapeJson(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

/** The first line of an OpenSSH key: the format and the type, equal in many keys. */
const OPENSSH_START = 'b3BlbnNzaC1rZXktdjE';

/** The forms that `text` can have in a file, such as in a JavaScript string. */
function writtenForms(text: string): Array<string> {
  const json = escapeJson(text);
  const html = HTML_CHARACTERS.map((characters) =>
    text.replaceAll(characters, (char) => HTML_ENTITIES[char]),
  );
  const script = SCRIPT_CHARACTERS.map((characters) => json.replaceAll(characters, unicodeEscape));
  const forms = [
    text,
    json,
    json.replaceAll(String.raw`\"`, '"'),
    json.replaceAll(String.raw`\"`, '"').replaceAll("'", String.raw`\'`),
    text.replaceAll(/[\\`]|\$\{/g, String.raw`\$&`),
    ...html,
    // React writes a single quote like this.
    ...html.map((form) => form.replaceAll('&#39;', '&#x27;')),
    ...script,
    ...script.map((form) => form.replaceAll(/\\u00../g, (escape) => escape.toLowerCase())),
    encodeURIComponent(Buffer.from(text).toString()),
    new URLSearchParams([['', text]]).toString().slice(1),
  ];
  // One line of a key in PEM format identifies the key, whatever stands for
  // the line breaks. An env file often has the key on one line, with `\n`.
  const keyLines = text
    .split(/\r?\n|\\+[rn]/)
    .filter((line) => /^[\w+/=-]{32,}$/.test(line) && !line.startsWith(OPENSSH_START));
  // A source map has the source code in a JSON string.
  return [...forms, ...forms.map(escapeJson), ...keyLines];
}

/** Whether no file may have the value of `item`. `@sensitive={preventLeaks=false}` allows it. */
export function isSecret(item: LoadedEnvItem | undefined): boolean {
  return item?.isSensitive === true && item.preventLeaks !== false;
}

/**
 * The secrets of `config` that have a text to look for, with the values that
 * `otherValues` has for them.
 */
export function sensitiveItems(
  config: LoadedEnvGraph['config'],
  otherValues: ReadonlyArray<ReadonlyMap<string, string | undefined>> = [],
): Array<SensitiveItem> {
  return Object.entries(config)
    .filter(([, item]) => isSecret(item))
    .map(([key, item]) => {
      const values = [loadedText(item), ...otherValues.map((variables) => variables.get(key))];
      const texts = [
        ...values.flatMap((value = '') => {
          // A value from a file can end with a line break, which a copy does not have.
          const text = value.trim();
          return isLongEnough(text) ? [text] : [];
        }),
        ...entryStrings(item.value).filter((entry) => entry.length >= MIN_COMMON_LENGTH),
      ];
      const forms = new Set(texts.flatMap(writtenForms));
      return { key, texts: Array.from(forms, (form) => Buffer.from(form)) };
    })
    .filter(({ texts }) => texts.length > 0);
}

const SAMPLE_SIZE = 8192;
const UTF16_MARK = Buffer.from([0xff, 0xfe]);

/**
 * The text in `content`, or `undefined` for binary content, such as an image,
 * which has a NUL character near its start. UTF-16 has them too: `>` of Windows
 * PowerShell writes it.
 */
export function textOf(content: Buffer): Buffer | undefined {
  if (content.subarray(0, UTF16_MARK.length).equals(UTF16_MARK)) {
    return Buffer.from(content.toString('utf16le', UTF16_MARK.length));
  }
  return content.subarray(0, SAMPLE_SIZE).includes(0) ? undefined : content;
}

/**
 * The text of `file`, or `undefined` for a file that the scan skips: a binary
 * file, or a file that is too large for a string.
 */
export function readText(file: string): Buffer | undefined {
  const descriptor = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(SAMPLE_SIZE);
    const sample = buffer.subarray(0, fs.readSync(descriptor, buffer));
    if (
      textOf(sample) === undefined ||
      fs.fstatSync(descriptor).size > constants.MAX_STRING_LENGTH
    ) {
      return undefined;
    }
    // The rest comes from the same descriptor, because a pipe has it only once.
    return textOf(Buffer.concat([sample, fs.readFileSync(descriptor)]));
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
  }));
}

/** The items that the text `content` has a value of: the first place of each one. */
export function findLeaks(
  file: string,
  content: Buffer,
  items: ReadonlyArray<SensitiveItem>,
): Array<Leak> {
  if (items.length === 0) {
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
