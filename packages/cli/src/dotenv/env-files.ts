// The env files next to a schema, and the values that they have.

import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import type { RunCommandResult } from '../utils/command.ts';
import { parseEnvGraph } from './env-graph.ts';
import { loadedText } from './integration.ts';
import { DOTENV_SCHEMA_FILE, loadGraphArgs } from './varlock.ts';

export const ENV_FILE = /^\.env(?:\.|$)/;
/** varlock takes these for notes and types, and not for env files. */
const OTHER_FILE = /\.(?:md|d\.ts)$/;
/** The files that `varlock init` can copy, in its order of preference. */
const EXAMPLE_FILES = [
  /^\.env\.example$/,
  /^\.env\.example\./,
  /^\.env\.sample$/,
  /^\.env\.sample\./,
  /^\.env\.(?:example|sample)/,
];
/** varlock loads no file whose name has more parts, such as `.env.example.docker`. */
const LOADABLE = /^\.env\.[^.]+(?:\.local)?$/;

// The last part of an env file name that names no environment: the files of
// varlock and other tools, templates, encrypted copies, backups, and other formats.
const NO_ENVIRONMENT =
  /^(?:schema|local|defaults?|keys|vault|me|examples?|sample|template|tpl|dist|enc|encrypted|gpg|age|sops|op|bak|backup|old|orig|save|swp|tmp|json|ya?ml|md|ts|js|sh)$/;

/** The env files of a directory. */
export interface EnvFiles {
  /** The files that varlock loads, in one environment or in all. */
  loaded: ReadonlyArray<string>;
  /**
   * The files that say which variables a project needs, as `.env.example`.
   * `varlock init` copies the first one, and only reads the names in the others.
   */
  examples: ReadonlyArray<string>;
  /** Files such as `.env.template`, in which `varlock init` also reads the names. */
  others: ReadonlyArray<string>;
  /** Directories with the name of an env file, which varlock cannot read. */
  directories: ReadonlyArray<string>;
}

/** The environment of an env file, such as `production` for `.env.production.local`. */
function environmentOf(fileName: string): string | undefined {
  const name = /^\.env\.([^.]+)(?:\.local)?$/.exec(fileName)?.[1];
  return name === undefined || NO_ENVIRONMENT.test(name) ? undefined : name;
}

/** Whether varlock loads the file `name`, in one environment or in all. */
function isLoaded(name: string): boolean {
  return name === '.env' || name === '.env.local' || environmentOf(name) !== undefined;
}

/** The place of the example file `name` in the preference of `varlock init`, or -1. */
function exampleRank(name: string): number {
  return EXAMPLE_FILES.findIndex((pattern) => pattern.test(name));
}

/** The env files in `directory`, without `.env.schema`. */
export function findEnvFiles(directory: string): EnvFiles {
  const files: Array<string> = [];
  const directories: Array<string> = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    // A named pipe, such as the `.env` of 1Password, asks the user for each read.
    if (!ENV_FILE.test(entry.name) || OTHER_FILE.test(entry.name) || entry.isFIFO()) {
      continue;
    }
    (entry.isDirectory() ? directories : files).push(entry.name);
  }
  const examples = files.filter((name) => exampleRank(name) !== -1).toSorted();
  return {
    loaded: files.filter((name) => isLoaded(name) && !examples.includes(name)).toSorted(),
    examples: examples.toSorted((left, right) => exampleRank(left) - exampleRank(right)),
    others: files
      .filter((name) => name !== DOTENV_SCHEMA_FILE && !isLoaded(name) && !examples.includes(name))
      .toSorted(),
    directories: directories.toSorted(),
  };
}

/** The files among `names` that `varlock init` could not read, as its output `text` says. */
export function skippedFiles(text: string, names: ReadonlyArray<string>): Array<string> {
  const skipped = new Set(
    stripVTControlCharacters(text)
      .split('\n')
      .flatMap((line) => (line.startsWith('Unable to parse ') ? [path.basename(line.trim())] : [])),
  );
  return names.filter((name) => skipped.has(name));
}

/** The environments that have env files of their own, in `files`. */
export function environmentsOf({ loaded }: EnvFiles): Array<string> {
  const environments = new Set(loaded.flatMap((name) => environmentOf(name) ?? []));
  return [...environments].toSorted();
}

/** The values in the env files of a project. */
export interface EnvFileValues {
  /** The values of each variable in the files that varlock loads. */
  values: ReadonlyMap<string, ReadonlyArray<string>>;
  /** The value of each variable in the example file, `''` for none. */
  examples: ReadonlyMap<string, string>;
  /** The files with a value of each variable, of those that varlock loads. */
  sources: ReadonlyMap<string, ReadonlyArray<string>>;
  /** Why varlock cannot read a file, with the position. Not with text of the file. */
  problems: ReadonlyArray<string>;
}

/** Why varlock could not read the env file `name`. */
function readProblem(name: string, { stderr }: RunCommandResult, reason: string): string {
  // varlock prints the source line below the position. It can have a secret.
  const position = /📂 [^\n]*?(:\d+:\d+)\s*$/mu.exec(stderr.toString('utf8'))?.[1] ?? '';
  const text = reason.replace(`${name}: `, '').replace(/^Parse error: /, '');
  return text.includes(String.raw`\u{FEFF}`) || text.includes('\uFEFF')
    ? `${name} starts with a byte order mark. Save it as UTF-8 without one.`
    : `${name}${position}: ${text}`;
}

/** Run the varlock CLI, without the variables `without` in its environment. */
export type RunVarlock = (
  argv: ReadonlyArray<string>,
  without?: ReadonlyArray<string>,
) => Promise<RunCommandResult>;

/** Load the env file `name` alone, with the values that the file itself has. */
async function loadFile(name: string, load: RunVarlock) {
  const argv = loadGraphArgs(undefined, '--path', name);
  const result = await load(argv);
  const graph = parseEnvGraph(result.stdout.toString('utf8'));
  if (graph?.overrideKeys === undefined || graph.overrideKeys.length === 0) {
    return { result, graph };
  }
  // A variable of the shell wins over the file, and it can be a real secret.
  const own = await load(argv, graph.overrideKeys);
  return { result: own, graph: parseEnvGraph(own.stdout.toString('utf8')) };
}

/**
 * Read `files` with the parser of varlock: `load` runs its CLI. Each file has
 * its own load, because a later file hides the values of an earlier one.
 */
export async function readEnvFiles(files: EnvFiles, load: RunVarlock): Promise<EnvFileValues> {
  const values = new Map<string, Array<string>>();
  const examples = new Map<string, string>();
  const sources = new Map<string, Array<string>>();
  const problems: Array<string> = [];
  const names = [...files.loaded, ...files.examples.filter((name) => LOADABLE.test(name))];
  const results = await Promise.all(names.map(async (name) => await loadFile(name, load)));
  for (const [index, name] of names.entries()) {
    const { result, graph } = results[index];
    const reason = graph === undefined ? 'varlock cannot read this file.' : graph.errors?.root?.[0];
    if (graph === undefined || reason !== undefined) {
      problems.push(readProblem(name, result, reason ?? ''));
      continue;
    }
    for (const [key, item] of Object.entries(graph.config)) {
      const text = loadedText(item) ?? '';
      if (!files.examples.includes(name)) {
        values.set(key, [...(values.get(key) ?? []), text]);
        if (text !== '') {
          sources.set(key, [...(sources.get(key) ?? []), name]);
        }
      } else if (!examples.has(key)) {
        examples.set(key, text);
      }
    }
  }
  return { values, examples, sources, problems };
}
