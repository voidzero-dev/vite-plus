// The variables that the code of a project reads. `varlock audit` finds them, and
// compares them with a schema.

import fs from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import type { RunVarlock } from './env-files.ts';
import { EXAMPLE_ITEM } from './varlock-draft.ts';
import { DOTENV_SCHEMA_FILE } from './varlock.ts';

/** The keys that Vite and its plugins put on `import.meta.env`. They are no variables of the environment. */
const VITE_KEYS = /^(?:MODE|DEV|PROD|SSR|BASE_URL|LEGACY)$/;
/** The keys that dotenvx and dotenv-vault read. */
const DOTENV_KEYS = /^DOTENV_(?:KEY|ME|VAULT|PRIVATE_KEY|PUBLIC_KEY)(?:_\w+)?$/;

/** The names in the output of `varlock audit`, or `undefined` when it found an error. */
function missingNames(output: string): Array<string> | undefined {
  const text = stripVTControlCharacters(output);
  const list = /^Missing in schema[^\n]*\n((?: {2}- [^\n]*\n)*)/m.exec(text)?.[1];
  if (list === undefined) {
    return /^Unused in schema/m.test(text) ? [] : undefined;
  }
  return Array.from(list.matchAll(/^ {2}- (\S+)/gm), ([, name]) => name);
}

/** What `varlock audit` finds in the code. */
export interface CodeNames {
  names: Array<string>;
  /** The directories in which varlock does not look, such as one with the name `vendor`. */
  skipped: Array<string>;
}

/**
 * The names of the variables that the code in `directory` and `appDirectories` reads,
 * without those that the env files in `directory` have. `undefined` when varlock cannot look.
 */
export async function namesInCode(
  directory: string,
  appDirectories: ReadonlyArray<string>,
  varlock: RunVarlock,
): Promise<CodeNames | undefined> {
  const file = path.join(directory, DOTENV_SCHEMA_FILE);
  const before = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  // The audit needs a schema with an item. If this process stops before the end, the
  // next `vp dotenv init` takes the file for a draft of `varlock init`.
  fs.writeFileSync(file, EXAMPLE_ITEM);
  const audit = async (targets: ReadonlyArray<string>) => {
    const { stdout, stderr } = await varlock(['audit', ...targets]);
    const names = missingNames(`${stdout.toString('utf8')}\n${stderr.toString('utf8')}`);
    return names?.filter((name) => !VITE_KEYS.test(name) && !DOTENV_KEYS.test(name));
  };
  try {
    // Without a target, varlock looks in the directory of the schema. It leaves out a
    // directory with a schema or a `package.json` below a target, so it needs each one.
    const apps = new Set(appDirectories.map((app) => path.relative(directory, app)));
    apps.delete('');
    const names = await audit(apps.size === 0 ? [] : ['.', ...apps]);
    if (names !== undefined || apps.size === 0) {
      return names && { names, skipped: [] };
    }
    // One target in which varlock never looks makes the audit fail for all of them.
    const own = await audit(['.']);
    if (own === undefined) {
      return undefined;
    }
    const results = await Promise.all(
      Array.from(apps, async (app) => ({ app, found: await audit([app]) })),
    );
    return {
      names: [...new Set([...own, ...results.flatMap(({ found }) => found ?? [])])],
      skipped: results.flatMap(({ app, found }) =>
        found === undefined ? [path.resolve(directory, app)] : [],
      ),
    };
  } finally {
    if (before === undefined) {
      fs.rmSync(file, { force: true });
    } else {
      fs.writeFileSync(file, before);
    }
  }
}
