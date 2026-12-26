import { describe, expect, it } from 'vitest';

import { EXAMPLE_ITEM, isVarlockDraft, textOfDraft } from '../varlock-draft.ts';

/** What `varlock init` writes for an example file and a `.env` with other variables. */
const FROM_EXAMPLE = `# Copy this file to .env
# @defaultRequired=infer @defaultSensitive=false
# @generateTsTypes(path=env.d.ts)
# ---

${EXAMPLE_ITEM}
# The address of the API
# @type=url
VITE_API_URL=http://localhost:3000
# @sensitive @example=<your
STRIPE_API_KEY=<your key>
# @type=port
PORT=3000
# @sensitive @type=number
MAX_TOKENS=4096
REGION=eu

# items added to schema by \`varlock init\`
# that were missing in example, but detected in other .env files
# PLEASE REVIEW THESE!
# ---
# @sensitive @example=<q7Zr2LmN8v>
DB_PASSWORD=
# @type=email
ADMIN_EMAIL=`;

/** What it writes without an example file. */
const FROM_CODE = `# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#${' '}
# @defaultRequired=infer @defaultSensitive=false
# @generateTsTypes(path=env.d.ts)
# ----------

${EXAMPLE_ITEM}

# items added to schema by \`varlock init\`
# that were missing in example, but detected in other .env files
# PLEASE REVIEW THESE!
# ---
# @type=port
PORT=

# items added to schema by \`varlock init\`
# detected by scanning your source code for env var references
# PLEASE REVIEW THESE!
# ---
APP_ONE=
VITE_TWO=`;

describe('isVarlockDraft', () => {
  it('finds the unchanged item that varlock init writes', () => {
    expect(isVarlockDraft(FROM_EXAMPLE)).toBe(true);
    expect(isVarlockDraft(FROM_CODE.replaceAll('\n', '\r\n'))).toBe(true);
    // The item is the end of the draft for an example file that has only comments.
    expect(isVarlockDraft(EXAMPLE_ITEM.trimEnd())).toBe(true);
    expect(isVarlockDraft(FROM_EXAMPLE.replace('delete me!', 'real value'))).toBe(false);
    expect(isVarlockDraft('# @defaultSensitive=false\n# ---\nA=1\n')).toBe(false);
  });
});

describe('textOfDraft', () => {
  it('has the text of the example file, and no value of another file', () => {
    expect(textOfDraft(FROM_EXAMPLE)).toBe(`# Copy this file to .env
# ---

# The address of the API
VITE_API_URL=http://localhost:3000
STRIPE_API_KEY=<your key>
PORT=3000
MAX_TOKENS=4096
REGION=eu

DB_PASSWORD=
ADMIN_EMAIL=`);
    expect(textOfDraft(FROM_CODE.replaceAll('\n', '\r\n'))).toBe(
      '\n\nPORT=\n\nAPP_ONE=\nVITE_TWO=',
    );
    expect(textOfDraft(EXAMPLE_ITEM)).toBe('');
  });

  it('keeps the marks that `varlock init` does not write', () => {
    const marks = `# @sensitive
REGION=eu
# @public @type=enum(a, b)
API_KEY=
# @optional @sensitive
API_TOKEN=
`;
    expect(textOfDraft(`${EXAMPLE_ITEM}${marks}`)).toBe(
      marks.replace('# @optional @sensitive', '# @optional'),
    );
  });
});
