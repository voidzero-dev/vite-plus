// The env files next to a schema, and the values that they have.

import fs from 'node:fs';

import type { RunCommandResult } from '../utils/command.ts';
import { parseEnvGraph } from './env-graph.ts';
import { loadedText } from './integration.ts';
import { loadGraphArgs } from './varlock.ts';

export const ENV_FILE = /^\.env(?:\.|$)/;
/** varlock takes these for notes and types, and not for env files. */
const OTHER_FILE = /\.(?:md|d\.ts)$/;
const EXAMPLE_FILE = /^\.env\.(?:example|sample)/;

// The last part of an env file name that names no environment: the files of
// varlock and other tools, templates, encrypted copies, backups, and other formats.
const NO_ENVIRONMENT =
  /^(?:schema|local|defaults?|keys|vault|me|examples?|sample|template|tpl|dist|enc|encrypted|gpg|age|sops|op|bak|backup|old|orig|save|swp|tmp|json|ya?ml|md|ts|js|sh)$/;

/** The env files of a directory. */
export interface EnvFiles {
  /** The files that varlock loads, in one environment or in all. */
  loaded: ReadonlyArray<string>;
  /** The files that say which variables a project needs, as `.env.example`. */
  examples: ReadonlyArray<string>;
  /** Directories with the name of an env file, which varlock cannot read. */
  directories: ReadonlyArray<string>;
}

/** The environment of an env file, such as `production` for `.env.production.local`. */
function environmentOf(fileName: string): string | undefined {
  const name = /^\.env\.([^.]+)(?:\.local)?$/.exec(fileName)?.[1];
  return name === undefined || NO_ENVIRONMENT.test(name) ? undefined : name;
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
  return {
    loaded: files
      .filter(
        (name) => name === '.env' || name === '.env.local' || environmentOf(name) !== undefined,
      )
      .toSorted(),
    examples: files.filter((name) => EXAMPLE_FILE.test(name)).toSorted(),
    directories: directories.toSorted(),
  };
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

/**
 * Read `files` with the parser of varlock: `load` runs its CLI. Each file has
 * its own load, because a later file hides the values of an earlier one.
 */
export async function readEnvFiles(
  files: EnvFiles,
  load: (argv: Array<string>) => Promise<RunCommandResult>,
): Promise<EnvFileValues> {
  const values = new Map<string, Array<string>>();
  const examples = new Map<string, string>();
  const problems: Array<string> = [];
  const names = [...files.loaded, ...files.examples];
  const results = await Promise.all(
    names.map(async (name) => await load(loadGraphArgs(undefined, '--path', name))),
  );
  for (const [index, name] of names.entries()) {
    const graph = parseEnvGraph(results[index].stdout.toString('utf8'));
    const reason = graph === undefined ? 'varlock cannot read this file.' : graph.errors?.root?.[0];
    if (graph === undefined || reason !== undefined) {
      problems.push(readProblem(name, results[index], reason ?? ''));
      continue;
    }
    for (const [key, item] of Object.entries(graph.config)) {
      const text = loadedText(item) ?? '';
      if (!files.examples.includes(name)) {
        values.set(key, [...(values.get(key) ?? []), text]);
      } else if (!examples.has(key)) {
        examples.set(key, text);
      }
    }
  }
  return { values, examples, problems };
}
