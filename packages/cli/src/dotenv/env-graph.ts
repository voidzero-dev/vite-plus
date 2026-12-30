// The env graph of `varlock load`, as the `vp dotenv` commands read and show it.

import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import type { JsonObject, JsonValue } from '../utils/json-value.ts';
import { isObjectValue, parseJsonValue } from '../utils/json-value.ts';
import { displayRelative } from '../utils/path.ts';
import type { LoadedEnvGraph, LoadedEnvItem } from './integration.ts';
import { loadedPaths, loadedText } from './integration.ts';

export type DotenvFormat = 'env' | 'json' | 'shell';

function isEnvGraph(output: JsonValue): output is JsonObject & LoadedEnvGraph {
  return isObjectValue(output) && isObjectValue(output.config);
}

/**
 * The graph that `varlock load --format json-full --compact` printed, or
 * `undefined`. varlock prints it in one line, after it has loaded the plugins
 * of the schema, which can print other lines, or text without a line break.
 */
export function parseEnvGraph(stdout: string): LoadedEnvGraph | undefined {
  for (const line of stdout.split('\n').toReversed()) {
    for (let start = line.indexOf('{'); start !== -1; start = line.indexOf('{', start + 1)) {
      try {
        const output = parseJsonValue(line.slice(start));
        if (isEnvGraph(output)) {
          return output;
        }
      } catch {
        // Not JSON.
      }
    }
  }
  return undefined;
}

/**
 * The files that varlock loaded, relative to `cwd` and in load order:
 * `.env.schema`, `.env`, `.env.local`, `.env.[env]`, and `.env.[env].local`.
 */
export function loadedFiles(graph: LoadedEnvGraph, cwd: string): Array<string> {
  return loadedPaths(graph)
    .toReversed()
    .map((file) => displayRelative(file, cwd));
}

/**
 * The warning for `--env <name>` when neither `.env.<name>` nor `.env.<name>.local` is
 * one of `files`, which varlock loads: it accepts any name, so a typo passes silently.
 */
export function unmatchedEnvWarning(files: ReadonlyArray<string>, env: string): string | undefined {
  const names = new Set([`.env.${env}`, `.env.${env}.local`]);
  return files.some((file) => names.has(path.basename(file)))
    ? undefined
    : `varlock loaded no .env.${env} or .env.${env}.local file for \`--env ${env}\`. Check the environment name.`;
}

/**
 * The pass line of `vp dotenv check`: the number of config items, how many of
 * them have a value, and the files that varlock loaded, which show the
 * environment that the check covered. A schema can declare optional items that
 * no file sets, so the two numbers can differ.
 */
export function checkPassMessage(graph: LoadedEnvGraph, cwd: string): string {
  const items = Object.values(graph.config);
  const withValue = items.filter((item) => item.value !== undefined).length;
  const count = `${items.length} config ${items.length === 1 ? 'item' : 'items'}`;
  return `Found no errors in ${count} (${withValue} ${withValue === 1 ? 'has' : 'have'} a value), loaded from ${loadedFiles(graph, cwd).join(', ')}`;
}

const SUMMARY_ITEM = /^\S+ ([^\s*]+)\*?(?: |$)/;

/**
 * The items of `graph` that have a warning in `summary`, the text of
 * `varlock load --summary-file`. The graph has no warnings, such as the one for
 * a public item whose value has a secret in it.
 */
export function itemsWithWarnings(graph: LoadedEnvGraph, summary: string): Array<string> {
  const keys = new Set<string>();
  let key: string | undefined;
  for (const line of stripVTControlCharacters(summary).split('\n')) {
    const item = SUMMARY_ITEM.exec(line)?.[1];
    if (item !== undefined && Object.hasOwn(graph.config, item)) {
      key = item;
    } else if (key !== undefined && line.startsWith('   - [WARNING] ')) {
      keys.add(key);
    }
  }
  return [...keys];
}

/**
 * The warning of `varlock run` for the sensitive numbers of `graph`: it masks
 * only text in the output of the command. It says nothing for a graph that it gets.
 */
export function unmaskedNumbersWarning(graph: LoadedEnvGraph): string | undefined {
  const keys = Object.entries(graph.config).flatMap(([key, item]) =>
    item.isSensitive && typeof item.value === 'number' ? [key] : [],
  );
  return keys.length === 0
    ? undefined
    : `The output of the command can show ${keys.join(', ')}, because varlock does not mask a number. Set \`@type=string\`, or mark the item \`@public\`.`;
}

/**
 * The variables that make `varlock run` use `graph` and not load the env
 * itself: it has no `--env` option.
 */
export function injectedEnv(graph: LoadedEnvGraph): NodeJS.ProcessEnv {
  const setting = '_VARLOCK_USE_INJECTED_ENV';
  return {
    [setting]: '1',
    __VARLOCK_ENV: JSON.stringify({
      ...graph,
      // varlock removes `@internal` items from the environment of the command.
      // As one of them, the setting does not reach a `varlock run` below it,
      // which can be in a package with another schema.
      config: { ...graph.config, [setting]: { value: '1', isInternal: true } },
    }),
  };
}

/**
 * The notation of `value` in an env file, or `undefined` when varlock reads
 * none back. A value without a special character has no quotes, because
 * `docker run --env-file` keeps them. Single quotes are literal, line breaks
 * included, but varlock does not end them after a backslash. In double quotes,
 * `\n` is a line break, and a backslash has no escape.
 */
function envNotation(value: string): string | undefined {
  if (/^[\w@%+=:,./-]*$/.test(value)) {
    return value;
  }
  if (!/['\r]|\\$/.test(value)) {
    return `'${value}'`;
  }
  if (!/\\n|\\$/.test(value)) {
    return `"${value.replaceAll(/["$]/g, String.raw`\$&`).replaceAll('\n', String.raw`\n`)}"`;
  }
  return /^[^\s'"`#$()][^'"`#$()\r\n]*$/.test(value) ? value : undefined;
}

// Always with quotes: zsh replaces `=ls` with the path of the command.
function quoteShellValue(value: string): string {
  return `'${value.replaceAll("'", String.raw`'\''`)}'`;
}

/**
 * The text of `item` for `vp dotenv print`. varlock masks only `value`: the
 * `envStr` of a sensitive list still has the plaintext.
 */
function printedText(item: LoadedEnvItem, isMasked: boolean): string | undefined {
  if (!isMasked || !item.isSensitive || item.value === undefined) {
    return loadedText(item);
  }
  return typeof item.value === 'string' ? item.value : '[REDACTED]';
}

/** The lines of an env file with `items`. Throws for a value without a notation. */
function renderEnvFile(items: ReadonlyArray<[string, string | undefined]>): string {
  const lines = items.map(([key, text = '']) => ({ key, notation: envNotation(text) }));
  const failed = lines.flatMap(({ key, notation }) => (notation === undefined ? [key] : []));
  if (failed.length > 0) {
    throw new Error(
      `An env file has no notation for the value of ${failed.join(', ')}. Use \`--format json\`.`,
    );
  }
  return lines.map(({ key, notation }) => `${key}=${notation}`).join('\n');
}

/**
 * The lines of `vp dotenv print`. `isMasked` says that varlock masked the
 * sensitive values of `graph` (`--agent`).
 */
export function renderValues(
  graph: LoadedEnvGraph,
  format: DotenvFormat,
  isMasked: boolean,
): string {
  const items = Object.entries(graph.config);
  if (format === 'json') {
    return JSON.stringify(
      Object.fromEntries(items.map(([key, { value }]) => [key, value])),
      null,
      2,
    );
  }
  const texts = items.map(([key, item]): [string, string | undefined] => [
    key,
    printedText(item, isMasked),
  ]);
  if (format === 'env') {
    return renderEnvFile(texts);
  }
  // An `export` of an empty value would set the variable, which varlock does
  // only for `@injectUndefinedAsEmpty`.
  const exportsEmpty = graph.settings?.injectUndefinedAsEmpty === true;
  return texts
    .flatMap(([key, text]) =>
      text !== undefined || exportsEmpty ? [`export ${key}=${quoteShellValue(text ?? '')}`] : [],
    )
    .join('\n');
}
