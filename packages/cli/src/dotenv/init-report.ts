// The text that `vp dotenv init` prints: what it made, what it changed, and
// what is left to do. It names variables and files, and never shows a value.

import path from 'node:path';

import { log, warnMsg } from '../utils/terminal.ts';
import type { ChangedItem, ChangedSource } from './changed-values.ts';
import type { Exposure } from './classify.ts';
import { hasPublicPrefix, hasSecretName, isShortValue } from './classify.ts';
import type { EnvFiles, EnvFileValues, ExampleInUse } from './env-files.ts';
import { environmentOf } from './env-files.ts';
import type { LoadedEnvGraph } from './integration.ts';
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

/** The first of `names`, and the number of the others, such as `3 more`. */
function shortened(names: ReadonlyArray<string>): ReadonlyArray<string> {
  // One more name is as long as the text about it.
  return names.length > MOST_NAMES + 1
    ? [...names.slice(0, MOST_NAMES), `${names.length - MOST_NAMES} more`]
    : names;
}

/** A line with `names`, below the first line of the report. */
function row(label: string, names: ReadonlyArray<string>): Array<string> {
  const shown = shortened(names);
  const text = shown === names ? names.join(', ') : listed(shown);
  return names.length === 0 ? [] : [`  ${label.padEnd(16)} ${text}`];
}

/** Print what `init` collected, below the `rows` about the items. */
export function printReport(report: Report, rows: ReadonlyArray<string> = []): void {
  const changed = row('changed', [...new Set(report.changed)]);
  for (const line of [...rows, ...changed, ...new Set(report.notes)]) {
    log(line);
  }
  // Two tsconfigs can inherit the entry that the user must change.
  for (const warning of new Set(report.warnings)) {
    warnMsg(warning);
  }
}

/** The first line for a new schema with `count` items, from `files` and also from the code. */
export function createdMessage(count: number, files: EnvFiles, isFromCode: boolean): string {
  const names = [...files.examples, ...files.loaded, ...(isFromCode ? ['the source code'] : [])];
  const from = names.length === 0 ? '' : ` from ${listed(shortened(names))}`;
  return `Created ${DOTENV_SCHEMA_FILE} with ${count === 1 ? '1 item' : `${count} items`}${from}`;
}

export interface ExposureText {
  rows: Array<string>;
  notes: Array<string>;
}

/** Who can read the items of a new schema: the rows of names, and what they mean. */
export function describeExposures(
  exposures: ReadonlyArray<[string, Exposure]>,
  publicPrefix: string | undefined,
): ExposureText {
  const keysOf = (...values: Array<Exposure>) =>
    exposures.flatMap(([key, exposure]) => (values.includes(exposure) ? [key] : []));
  const secrets = keysOf('sensitive');
  const settings = keysOf('server');
  const unclear = keysOf('unclear');
  const notes: Array<string> = [];
  if (publicPrefix === undefined) {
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
      `Unclear items are sensitive, as each item without the \`${publicPrefix}\` prefix. Mark those that are no secret \`@public\`.`,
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

/** The notes about the items whose value was an example: those with an `@example` now, and the others. */
export function exampleValuesNote(
  moved: ReadonlyArray<string>,
  removed: ReadonlyArray<string>,
): Array<string> {
  const notes: Array<string> = [];
  if (moved.length > 0) {
    const [value, are] = moved.length === 1 ? ['value', 'is an'] : ['values', 'are'];
    notes.push(
      `The example ${value} of ${listed(shortened(moved))} ${are} \`@example\` now, because varlock uses a value in the schema as the default.`,
    );
  }
  if (removed.length > 0) {
    const [value, reason] = removed.length === 1 ? ['value', 'it does'] : ['values', 'they do'];
    notes.push(
      `The schema has no example ${value} for ${listed(shortened(removed))}, because ${reason} not fit into an \`@example\`.`,
    );
  }
  return notes;
}

/**
 * The notes about `keys`, the items with a default in the schema: where no env
 * file sets them, the app had no value until now. `environments` are those with
 * env files of their own, and `examples` the example files that varlock can load too.
 */
export function defaultsNotes(
  keys: ReadonlyArray<string>,
  { texts }: Pick<EnvFileValues, 'texts'>,
  environments: ReadonlyArray<string>,
  examples: ReadonlyArray<ExampleInUse> = [],
): Array<string> {
  // An import can be for one environment or for some of the items.
  const selected = examples.filter(({ use }) => use === 'selected');
  const names = [...new Set(['development', 'production', ...environments])].toSorted();
  const groups = new Map<string, Array<string>>();
  for (const key of keys) {
    const sources = new Set([
      ...Array.from(texts.get(key)?.keys() ?? [], environmentOf),
      ...selected.flatMap((example) => (example.texts.has(key) ? [example.environment] : [])),
    ]);
    const missing = names.filter((name) => !sources.has(name));
    // Each environment loads `.env` and `.env.local`.
    if (sources.has(undefined) || missing.length === 0) {
      continue;
    }
    const place = sources.size === 0 ? 'No env file here' : `In ${listed(missing)}, no env file`;
    groups.set(place, [...(groups.get(place) ?? []), key]);
  }
  return Array.from(
    groups,
    ([place, group]) =>
      `${place} sets ${listed(shortened(group))}, so the app now gets ${group.length === 1 ? 'its value' : 'their values'} in ${DOTENV_SCHEMA_FILE}.`,
  );
}

const KEEP_REASONS = {
  selected: 'varlock loads it as an env file too, because `@currentEnv` can select it',
  import: 'another file imports it',
  link: 'an env file here is a link to it',
};

/**
 * Whether the user can delete `name`, the example file whose text the new schema has. The schema
 * does not have the values of its secrets, which varlock can still read from `example`.
 */
export function exampleFileNote(name: string, example: ExampleInUse | undefined): string {
  const replaced = `${DOTENV_SCHEMA_FILE} takes the place of ${name}`;
  if (example === undefined) {
    return `${replaced}, which you can delete.`;
  }
  const { environment, use } = example;
  return use === 'uncertain'
    ? `${replaced}. Delete that file only if no environment has the name \`${environment}\`: varlock would load it there.`
    : `Keep ${name}: ${KEEP_REASONS[use]}.`;
}

/** The note about the items that are public because of another one, in `copied` by key. */
export function copiedValuesNote(copied: ReadonlyMap<string, string>): Array<string> {
  const [first, ...others] = copied;
  if (first === undefined) {
    return [];
  }
  if (others.length === 0) {
    const [key, other] = first;
    return [
      `${key} is public, because ${other} gives its value to client code. If it is a secret, remove ${other}, and replace the secret.`,
    ];
  }
  return [
    `${listed(shortened([...copied.keys()]))} are public, because ${listed(shortened([...copied.values()]))} give their values to client code. If one of them is a secret, remove the variable for client code, and replace the secret.`,
  ];
}

/**
 * How the commands select `files`, the env files of an environment such as
 * `.env.production`, for a schema without `@currentEnv`.
 */
export function environmentNote(files: ReadonlyArray<string>, isClientApp: boolean): Array<string> {
  const environments = files.map((file) => path.extname(file).slice(1));
  const [first] = environments;
  if (first === undefined) {
    return [];
  }
  const example = environments.includes('production') ? 'production' : first;
  const command = `\`vp dotenv check --env ${example}\``;
  return [
    isClientApp
      ? `The Vite commands load ${listed(files)} in the Vite mode of the same name. The \`vp dotenv\` commands load ${files.length === 1 ? 'it' : 'them'} with \`--env\`, as in ${command}.`
      : `The \`vp dotenv\` commands load ${listed(files)} with \`--env\`, as in ${command}.`,
  ];
}

/**
 * The warnings about secrets that client code had until now, that it can still
 * have because of their name, or whose text is also in other code.
 */
export function secretWarnings(
  exposures: ReadonlyArray<[string, Exposure]>,
  { values }: EnvFileValues,
  publicPrefixes: ReadonlyArray<string>,
): Array<string> {
  const keysOf = (exposure: Exposure) =>
    exposures.flatMap(([key, value]) => (value === exposure ? [key] : []));
  const secrets = keysOf('sensitive');
  const warnings: Array<string> = [];
  const exposed = secrets.filter((key) => hasPublicPrefix(key, publicPrefixes));
  if (exposed.length > 0) {
    warnings.push(
      `${listed(shortened(exposed))} ${exposed.length === 1 ? 'has' : 'have'} a public prefix, but the value looks like a secret, so client code cannot read it now. If it is no secret, mark it \`@public\`. If it is one, use it only in server code, under a name without the prefix, and replace it: the builds until now contain it.`,
    );
  }
  const isSwitch = (key: string) =>
    values.get(key)?.some((value) => value === 'true' || value === 'false') ?? false;
  const named = keysOf('public').filter((key) => hasSecretName(key) && !isSwitch(key));
  if (named.length > 0) {
    warnings.push(
      named.length === 1
        ? `${named[0]} has the name of a secret, but the prefix makes it public, so the build puts the value into client code. If it is a secret, use it only in server code, under a name without the prefix, and replace it.`
        : `${listed(shortened(named))} have names of secrets, but the prefix makes them public, so the build puts the values into client code. Use each secret among them only in server code, under a name without the prefix, and replace it.`,
    );
  }
  const short = [...secrets, ...keysOf('unclear')].filter((key) =>
    values.get(key)?.some(isShortValue),
  );
  if (short.length > 0) {
    warnings.push(
      `${listed(shortened(short))} ${short.length === 1 ? 'has a short value' : 'have short values'}. varlock stops each response of \`vp dev\` and each build that has the text of a secret, also as a part of other text. Use a longer value, or mark an item that is no secret \`@public @dynamic\`.`,
    );
  }
  return warnings;
}

/**
 * The warning about `files`, which Git has although they have the values of the secrets `keys`.
 * The new schema has the values of `copied` too, as an `@example`.
 */
export function trackedSecretsWarning(
  files: ReadonlyArray<string>,
  keys: ReadonlyArray<string>,
  copied: ReadonlyArray<string>,
): Array<string> {
  if (files.length === 0) {
    return [];
  }
  const [have, file] = files.length === 1 ? ['has', 'file'] : ['have', 'files'];
  const [value, it, secret] =
    keys.length === 1 ? ['value', 'it', 'secret'] : ['values', 'them', 'secrets'];
  const copies =
    copied.length === 0
      ? ''
      : ` Also remove the \`@example\` of ${listed(shortened(copied))} from ${DOTENV_SCHEMA_FILE}, which has the same ${copied.length === 1 ? 'value' : 'values'}.`;
  return [
    `Git does not ignore ${listed(files)}, which ${have} the ${value} of ${listed(shortened(keys))}. Add the ${file} to .gitignore, or keep the ${value} in a file that Git ignores.${copies} If a commit has ${it} already, also run \`git rm --cached ${files.join(' ')}\`, and replace the ${secret}.`,
  ];
}

/** The warning about `keys`, whose unquoted value in an env file is a list or an object for varlock. */
export function listsWarning(keys: ReadonlyArray<string>): Array<string> {
  if (keys.length === 0) {
    return [];
  }
  const [value, list] =
    keys.length === 1
      ? ['the value', 'a list, which has another text']
      : ['the values', 'lists, which have other texts'];
  return [
    `varlock reads ${value} of ${listed(shortened(keys))} as ${list}. To keep the text, put it in single quotes.`,
  ];
}

/** The warning about `files`, such as `.env.prod.eu`, which Vite loads for a mode and varlock cannot load. */
export function unloadableWarning(
  files: ReadonlyArray<string>,
  isClientApp: boolean,
): Array<string> {
  const [first] = files;
  if (first === undefined) {
    return [];
  }
  const it = files.length === 1 ? 'it' : 'them';
  const newName = first
    .slice('.env.'.length)
    .replace(/\.local$/, '')
    .replaceAll('.', '-');
  return [
    `varlock cannot load ${listed(files)}, because the name of an environment has no dot. Rename ${it}${isClientApp ? ' and the Vite mode' : ''}, as in .env.${newName}.`,
  ];
}

/**
 * The warnings about `items`, for which the app gets another value with the schema, in the
 * environment `env`: one for each pair of files, and one for the texts that varlock reads in
 * another way.
 */
export function changedValuesWarning(
  items: ReadonlyArray<ChangedItem>,
  env?: string,
): Array<string> {
  const byFiles = new Map<
    string,
    { source: ChangedSource; from: Set<string>; keys: Set<string> }
  >();
  const inSameFile: Array<string> = [];
  for (const { key, source } of items) {
    if (source === undefined) {
      inSameFile.push(key);
      continue;
    }
    const files = JSON.stringify([source.taken, source.left]);
    const known = byFiles.get(files) ?? { source, from: new Set(), keys: new Set() };
    known.from.add(source.key);
    known.keys.add(key);
    byFiles.set(files, known);
  }
  const warnings = Array.from(byFiles.values(), ({ source, from, keys }) => {
    const value = keys.size === 1 ? 'another value' : 'other values';
    const isSame = from.size === keys.size && [...from].every((key) => keys.has(key));
    const ofKeys = isSame ? '' : ` of ${listed(shortened([...keys]))}`;
    return `varlock ${otherFiles(source, listed(shortened([...from])), env)}, so the app gets ${value}${ofKeys} now.`;
  });
  if (inSameFile.length > 0) {
    const place = env === undefined ? '' : ` in the env files of ${env}`;
    warnings.push(
      `varlock reads ${listed(shortened(inSameFile))}${place} in another way than Vite, so the app gets ${inSameFile.length === 1 ? 'another value' : 'other values'} now. For varlock, \`KEY=\` sets no value (for an empty text, write \`KEY=""\`), and a \`$\` in single quotes is a text (for a reference, use double quotes).`,
    );
  }
  return warnings;
}

/** What varlock does with `names`, and Vite does not in the mode `env`, because it loads other files. */
function otherFiles({ taken, left }: ChangedSource, names: string, env?: string): string {
  const inMode = env === undefined ? '' : ` in the mode \`${env}\``;
  if (taken === undefined) {
    return `does not take ${names} from ${left}, as Vite does${inMode}`;
  }
  if (left !== undefined) {
    return `takes ${names} from ${taken}, and not from ${left} as Vite does${inMode}`;
  }
  const mode = env === undefined ? environmentOf(taken) : undefined;
  return `takes ${names} from ${taken}, which Vite ${mode === undefined ? `does not load${inMode}` : `loads only in the mode \`${mode}\``}`;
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
  if (errors.some(([, message]) => message.startsWith('ref()'))) {
    sentences.push(
      `Put a value with a plain \`$\` in single quotes. For a reference, such as \`$NAME\`, add \`# @public\` and \`NAME=\` to ${DOTENV_SCHEMA_FILE}, also for a variable of the shell.`,
    );
  }
  if (errors.some(([, message]) => message.includes('resolver function'))) {
    sentences.push('Put a text with `(` in single quotes, or varlock runs it as a function.');
  }
  return [sentences.join(' ')];
}
