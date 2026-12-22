// The env graph of `varlock load`, as the `vp dotenv` commands read and show it.

import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import type { JsonObject } from '../utils/json-value.ts';
import { isObjectValue } from '../utils/json-value.ts';
import { displayRelative } from '../utils/path.ts';
import type { LoadedEnvGraph, LoadedEnvItem } from './integration.ts';
import { loadedPaths, loadedText } from './integration.ts';
import { parseLoadOutput } from './varlock.ts';

export type DotenvFormat = 'env' | 'json' | 'shell';

function isEnvGraph(output: JsonObject): output is JsonObject & LoadedEnvGraph {
  return isObjectValue(output.config);
}

/** The graph that `varlock load --format json-full` printed, or `undefined`. */
export function parseEnvGraph(stdout: string): LoadedEnvGraph | undefined {
  const output = parseLoadOutput(stdout);
  return output !== undefined && isEnvGraph(output) ? output : undefined;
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
 * The warning for `--env <name>` when varlock loaded neither `.env.<name>` nor
 * `.env.<name>.local`: varlock accepts any name, so a typo passes silently.
 */
export function unmatchedEnvWarning(graph: LoadedEnvGraph, env: string): string | undefined {
  const names = new Set([`.env.${env}`, `.env.${env}.local`]);
  return loadedPaths(graph).some((file) => names.has(path.basename(file)))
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

/** Values that every reader of env files and every shell takes as they are. */
const SAFE_VALUE = /^[\w@%+=:,./-]*$/;

/**
 * Quote `value` as `varlock load --format env` does, except that a safe value
 * has no quotes: `docker run --env-file` keeps them. Single quotes are literal
 * in env files, without expansion of `$` and without escapes.
 */
function quoteEnvValue(value: string): string {
  if (SAFE_VALUE.test(value)) {
    return value;
  }
  return /['\n]/.test(value)
    ? `"${value.replaceAll(/["$]/g, String.raw`\$&`).replaceAll('\n', String.raw`\n`)}"`
    : `'${value}'`;
}

function quoteShellValue(value: string): string {
  return SAFE_VALUE.test(value) ? value : `'${value.replaceAll("'", String.raw`'\''`)}'`;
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
  // An `export` of an empty value would set the variable, which varlock does
  // only for `@injectUndefinedAsEmpty`.
  const exportsEmpty = graph.settings?.injectUndefinedAsEmpty === true;
  return items
    .flatMap(([key, item]) => {
      const text = printedText(item, isMasked);
      if (format === 'env') {
        return [`${key}=${quoteEnvValue(text ?? '')}`];
      }
      return text !== undefined || exportsEmpty
        ? [`export ${key}=${quoteShellValue(text ?? '')}`]
        : [];
    })
    .join('\n');
}
