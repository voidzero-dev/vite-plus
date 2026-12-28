// The schema that a plain `varlock init` writes: the example file with the marks
// that varlock takes from the names. varlock then offers to delete the example
// file, so `vp dotenv init` starts from the text of such a draft.

import fs from 'node:fs';
import path from 'node:path';

import { withoutViteDecorators } from './schema-header.ts';
import { editItems, itemDecorators } from './schema-items.ts';
import { DOTENV_SCHEMA_FILE, varlockLoadPaths } from './varlock.ts';

/** The item that `varlock init` writes first, and asks the user to delete. */
export const EXAMPLE_ITEM = `# example env variable injected by \`varlock init\` ⚠️ DELETE THIS ITEM! ⚠️
# @required @sensitive @example="example value"
EXAMPLE_ITEM="delete me!"
`;

const EXAMPLE_ITEM_LINES =
  /^# example env variable injected by `varlock init`[^\n]*\n#[^\n]*\nEXAMPLE_ITEM="delete me!"[ \t]*(?:\n|$)/m;

/** Whether `schema` has the unchanged example item of `varlock init`, so no one adapted it. */
export function isVarlockDraft(schema: string): boolean {
  return EXAMPLE_ITEM_LINES.test(schema.replaceAll('\r\n', '\n'));
}

/** Whether the schema in `directory` is a draft of `varlock init`, or of a `vp dotenv init` that did not end. */
export function hasDraft(directory: string): boolean {
  try {
    return (
      varlockLoadPaths(directory) === undefined &&
      isVarlockDraft(fs.readFileSync(path.join(directory, DOTENV_SCHEMA_FILE), 'utf8'))
    );
  } catch {
    return false;
  }
}

/** The comment lines of `varlock init` around its root decorators. */
const HEADER_COMMENT = /^# This env file uses @env-spec[^\n]*\n(?:#[ \t]*\n)*(?:# -+\n)?/m;
/** The note above the items that `varlock init` adds from other env files or from the code. */
const REVIEW_NOTE =
  /^# items added to schema by `varlock init`\n(?:#[^\n]*\n)*?# PLEASE REVIEW THESE!\n# ---\n/gm;
/** `varlock init` copies such a value of an env file, which can be a secret. */
const COPIED_VALUE = /^#[ \t]*@example=<.*\n|[ \t]+@example=<.*$/gm;

const GUESSED_SECRET = /SECRET|API_KEY|PASSWORD|TOKEN|PRIVATE|CREDENTIALS/;
const GUESSED_TYPE = /^(?:boolean|email|number|port|url)$/;

/** `draft` without what `varlock init` added to the text of the example file. */
export function textOfDraft(draft: string): string {
  const text = withoutViteDecorators(draft.replaceAll('\r\n', '\n'))
    .replace(EXAMPLE_ITEM_LINES, '')
    .replace(HEADER_COMMENT, '')
    .replaceAll(REVIEW_NOTE, '')
    .replaceAll(COPIED_VALUE, '')
    .replaceAll(/\n{3,}/g, '\n\n');
  const guesses = Array.from(itemDecorators(text), ([key, decorators]): [string, object] => [
    key,
    {
      remove: [
        ...(GUESSED_SECRET.test(key) ? ['sensitive'] : []),
        ...(GUESSED_TYPE.test(decorators.value('type') ?? '') ? ['type'] : []),
      ],
    },
  ]);
  return editItems(text, new Map(guesses));
}
