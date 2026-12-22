// The text that `vp dotenv init` prints: what it made, what it changed, and
// what is left to do. It names variables and files, and never shows a value.

import { log, warnMsg } from '../utils/terminal.ts';
import type { Exposure } from './classify.ts';
import { hasPublicPrefix, isShortValue } from './classify.ts';
import type { EnvFiles, EnvFileValues } from './env-files.ts';
import { environmentsOf } from './env-files.ts';
import type { LoadedEnvGraph } from './integration.ts';
import { setsCurrentEnv } from './schema-header.ts';
import { DOTENV_SCHEMA_FILE } from './varlock.ts';

/** What a run did and what is left to do. `init` prints it at the end, in one block. */
export interface Report {
  /** The files that changed, apart from the schema. */
  changed: Array<string>;
  notes: Array<string>;
  warnings: Array<string>;
}

/** `names` as part of a sentence, such as `A, B, and C`. */
export function listed(names: ReadonlyArray<string>): string {
  return names.length < 3
    ? names.join(' and ')
    : `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`;
}

const MOST_NAMES = 6;

/** A line with `names`, below the first line of the report. */
function row(label: string, names: ReadonlyArray<string>): Array<string> {
  if (names.length === 0) {
    return [];
  }
  // One more name is as long as the text about it.
  const shown = names.length > MOST_NAMES + 1 ? names.slice(0, MOST_NAMES) : names;
  const rest = names.length - shown.length;
  return [`  ${label.padEnd(16)} ${shown.join(', ')}${rest > 0 ? `, and ${rest} more` : ''}`];
}

/** Print what `init` collected, below the `rows` about the items. */
export function printReport(report: Report, rows: ReadonlyArray<string> = []): void {
  const changed = row('changed', [...new Set(report.changed)]);
  for (const line of [...rows, ...changed, ...report.notes]) {
    log(line);
  }
  for (const warning of report.warnings) {
    warnMsg(warning);
  }
}

/** The first line for a new schema, which has the items `keys`. */
export function createdMessage(
  keys: ReadonlyArray<string>,
  files: EnvFiles,
  { values, examples }: EnvFileValues,
): string {
  const sources = [...files.examples.slice(0, 1), ...files.loaded];
  if (keys.some((key) => !values.has(key) && !examples.has(key))) {
    sources.push('the source code');
  }
  const count = keys.length === 1 ? '1 item' : `${keys.length} items`;
  return `Created ${DOTENV_SCHEMA_FILE} with ${count} from ${listed(sources)}`;
}

export interface ExposureText {
  rows: Array<string>;
  notes: Array<string>;
}

/** Who can read the items of a new schema: the rows of names, and what they mean. */
export function describeExposures(
  exposures: ReadonlyArray<[string, Exposure]>,
  isClientApp: boolean,
): ExposureText {
  const keysOf = (...values: Array<Exposure>) =>
    exposures.flatMap(([key, exposure]) => (values.includes(exposure) ? [key] : []));
  const secrets = keysOf('sensitive');
  const settings = keysOf('server');
  const unclear = keysOf('unclear');
  const notes: Array<string> = [];
  if (!isClientApp) {
    notes.push('varlock masks only the values of sensitive items in logs.');
    if (unclear.length > 0) {
      notes.push('Unclear items are public. Mark the secrets among them `@sensitive`.');
    }
    return {
      rows: [
        ...row('sensitive', secrets),
        ...row('public', keysOf('public', 'server')),
        ...row('unclear', unclear),
      ],
      notes,
    };
  }
  if (settings.length > 0) {
    notes.push('Server code reads public dynamic items at run time. Client code cannot read them.');
  }
  if (unclear.length > 0) {
    notes.push(
      'Unclear items are sensitive, as each item without the `VITE_` prefix. Mark those that are no secret `@public`.',
    );
  }
  return {
    rows: [
      ...row('public', keysOf('public')),
      ...row('public, dynamic', settings),
      ...row('sensitive', secrets),
      ...row('unclear', unclear),
    ],
    notes,
  };
}

/** The note about `keys`, whose value was an example. */
export function exampleValuesNote(keys: ReadonlyArray<string>): Array<string> {
  const isOne = keys.length === 1;
  return keys.length === 0
    ? []
    : [
        `The example ${isOne ? 'value' : 'values'} of ${listed(keys)} ${isOne ? 'is an' : 'are'} \`@example\` now, because varlock uses a value in the schema as the default.`,
      ];
}

/** How the commands select the env files of an environment, for a schema without `@currentEnv`. */
export function environmentNote(
  files: EnvFiles,
  schema: string,
  isClientApp: boolean,
): Array<string> {
  const environments = environmentsOf(files);
  if (setsCurrentEnv(schema) || environments.length === 0) {
    return [];
  }
  const names = listed(environments.map((name) => `.env.${name}`));
  const example = environments.includes('production') ? 'production' : environments[0];
  const command = `\`vp dotenv check --env ${example}\``;
  return [
    isClientApp
      ? `The Vite commands load ${names} in the Vite mode of the same name. The \`vp dotenv\` commands load ${environments.length === 1 ? 'it' : 'them'} with \`--env\`, as in ${command}.`
      : `The \`vp dotenv\` commands load ${names} with \`--env\`, as in ${command}.`,
  ];
}

/** The warnings about secrets that client code had until now, or whose text is also in other code. */
export function secretWarnings(
  secrets: ReadonlyArray<string>,
  { values }: EnvFileValues,
): Array<string> {
  const warnings: Array<string> = [];
  const exposed = secrets.filter(hasPublicPrefix);
  if (exposed.length > 0) {
    warnings.push(
      `${listed(exposed)} ${exposed.length === 1 ? 'has' : 'have'} a public prefix, but the value looks like a secret, so client code cannot read it now. If it is no secret, mark it \`@public\`. If it is one, use it only in server code, under a name without the prefix, and replace it: the builds until now contain it.`,
    );
  }
  const short = secrets.filter((key) =>
    values.get(key)?.some((value) => value !== '' && isShortValue(value)),
  );
  if (short.length > 0) {
    warnings.push(
      `${listed(short)} ${short.length === 1 ? 'has a short value' : 'have short values'}. varlock stops each response of \`vp dev\` and each build that has the text of a secret, also as a part of other text. Use a longer value.`,
    );
  }
  return warnings;
}

/**
 * The warning about a load of `env` with errors. It names only the items: the
 * text of an error can have a part of a value.
 */
export function loadErrorWarning(graph: LoadedEnvGraph | undefined, env?: string): Array<string> {
  if (graph !== undefined && graph.errors === undefined) {
    return [];
  }
  const errors = Object.entries(graph?.errors?.configItems ?? {});
  const place = env === undefined ? '' : ` in the env files of ${env}`;
  const sentences = [
    errors.length === 0
      ? `varlock reports errors${place}.`
      : `varlock reports errors for ${listed(errors.map(([key]) => key))}${place}.`,
    `Run \`vp dotenv check${env === undefined ? '' : ` --env ${env}`}\` to see them.`,
  ];
  if (errors.some(([, message]) => /^ref\(\)|resolver function/.test(message))) {
    sentences.push('Put a value with `$` or `(` in single quotes, or varlock runs it.');
  }
  return [sentences.join(' ')];
}
