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

/**
 * The names of the variables that the code in `directory` and `appDirectory` reads,
 * without those that the env files in `directory` have. `undefined` when varlock cannot look.
 */
export async function namesInCode(
  directory: string,
  appDirectory: string,
  varlock: RunVarlock,
): Promise<Array<string> | undefined> {
  const file = path.join(directory, DOTENV_SCHEMA_FILE);
  const before = fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  // The audit needs a schema with an item. If this process stops before the end, the
  // next `vp dotenv init` takes the file for a draft of `varlock init`.
  fs.writeFileSync(file, EXAMPLE_ITEM);
  try {
    // Without a target, varlock looks in the directory of the schema. It leaves out a
    // directory with a schema below a target, so it needs both.
    const target = path.relative(directory, appDirectory);
    const { stdout, stderr } = await varlock(target === '' ? ['audit'] : ['audit', '.', target]);
    const names = missingNames(`${stdout.toString('utf8')}\n${stderr.toString('utf8')}`);
    return names?.filter((name) => !VITE_KEYS.test(name) && !DOTENV_KEYS.test(name));
  } finally {
    if (before === undefined) {
      fs.rmSync(file, { force: true });
    } else {
      fs.writeFileSync(file, before);
    }
  }
}
