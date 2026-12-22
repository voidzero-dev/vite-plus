import { describe, expect, it } from 'vitest';

import type { DraftFacts } from '../new-schema.ts';
import { adaptDraft, hasExamplePlaceholder } from '../new-schema.ts';

const PLACEHOLDER = `# example env variable injected by \`varlock init\` ⚠️ DELETE THIS ITEM! ⚠️
# @required @sensitive @example="example value"
EXAMPLE_ITEM="delete me!"
`;

const HEADER = `# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=false
# @generateTsTypes(path=env.d.ts)
# ----------
`;

const CLIENT_HEADER = `# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ----------
`;

const SERVER_HEADER = CLIENT_HEADER.replace(
  "@defaultSensitive=inferFromPrefix('VITE_')",
  '@defaultSensitive=false @defaultDynamic=true',
);

/** The note that `varlock init` puts above the items that it adds from env files. */
const NOTE = `
# items added to schema by \`varlock init\`
# that were missing in example, but detected in other .env files
# PLEASE REVIEW THESE!
# ---
`;

/** The same note for the items that it finds in the source code. */
const CODE_NOTE = NOTE.replace(
  'that were missing in example, but detected in other .env files',
  'detected by scanning your source code for env var references',
);

function facts(
  values: Record<string, Array<string>>,
  overrides: Partial<Omit<DraftFacts, 'values'>> = {},
): DraftFacts {
  return {
    clientApp: true,
    examples: new Map(),
    values: new Map(Object.entries(values)),
    ...overrides,
  };
}

describe('hasExamplePlaceholder', () => {
  it('finds the unchanged item that varlock init writes', () => {
    expect(hasExamplePlaceholder(`${HEADER}\n${PLACEHOLDER}`)).toBe(true);
    expect(hasExamplePlaceholder(PLACEHOLDER.replace('delete me!', 'real value'))).toBe(false);
    expect(hasExamplePlaceholder(HEADER)).toBe(false);
  });
});

describe('adaptDraft', () => {
  it('makes the schema of a client app from its env files', () => {
    const draft = `${HEADER}
${PLACEHOLDER}

${NOTE}# @type=url
VITE_API_URL=
# @type=url
DATABASE_URL=
# @type=port
PORT=
# @sensitive @type=number
TOKEN_LIMIT=
# @sensitive
SESSION_SECRET=
CLIENT_REF=`;
    const { schema, exposures, moved, removed } = adaptDraft(
      draft,
      facts({
        VITE_API_URL: ['https://api.example.com'],
        DATABASE_URL: ['postgres://user:password@localhost/app'],
        PORT: ['3000', '8080'],
        TOKEN_LIMIT: ['4096'],
        SESSION_SECRET: ['1234567890123'],
        CLIENT_REF: ['5f2a9c1b7d3e8a604c5f2a9c1b7d3e8a'],
      }),
    );
    expect(schema).toBe(`${CLIENT_HEADER}
# @type=url
VITE_API_URL=

# @sensitive
DATABASE_URL=

# @type=port
# @public @dynamic
PORT=

# @type=number
# @public @dynamic
TOKEN_LIMIT=

# @sensitive
# @type=string
SESSION_SECRET=

CLIENT_REF=
`);
    expect(Object.fromEntries(exposures)).toEqual({
      VITE_API_URL: 'public',
      DATABASE_URL: 'sensitive',
      PORT: 'server',
      TOKEN_LIMIT: 'server',
      SESSION_SECRET: 'sensitive',
      CLIENT_REF: 'unclear',
    });
    expect([...moved, ...removed]).toEqual([]);
  });

  it('makes the items of a server public and dynamic by default', () => {
    const draft = `${HEADER}\n${PLACEHOLDER}${NOTE}# @type=port\nPORT=\n# @sensitive\nTOKEN_LIMIT=\nAPI_KEY=\n`;
    const { schema } = adaptDraft(
      draft,
      facts({ PORT: ['3000'], TOKEN_LIMIT: ['4096'], API_KEY: ['abc'] }, { clientApp: false }),
    );
    expect(schema).toBe(`${SERVER_HEADER}
# @type=port
PORT=

TOKEN_LIMIT=

# @sensitive
API_KEY=
`);
  });

  it('keeps the layout of an example file, and its values of public items', () => {
    // varlock puts the header into the first comment block of the example file.
    const draft = `# Settings for local work
# @defaultRequired=infer @defaultSensitive=false
# @generateTsTypes(path=env.d.ts)

${PLACEHOLDER}
# The address of the API
VITE_API_URL=http://localhost:3000
VITE_TITLE=Demo
# --- Secrets ---
# Ask the team
# @sensitive @example=<your
STRIPE_KEY=<your key>
# @sensitive
API_TOKEN=change-me
WEBHOOK_SECRET=it's "here"
CERTIFICATE=<path>
${NOTE}DATABASE_URL=`;
    const { schema, moved, removed } = adaptDraft(
      draft,
      facts({ DATABASE_URL: ['postgres://user:password@localhost/app'] }),
    );
    expect(schema).toBe(`# Settings for local work
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)

# The address of the API
VITE_API_URL=http://localhost:3000
VITE_TITLE=Demo
# --- Secrets ---
# Ask the team
# @sensitive
# @example="<your key>"
STRIPE_KEY=
# @sensitive
# @example="change-me"
API_TOKEN=
# @sensitive
WEBHOOK_SECRET=
# @example="<path>"
CERTIFICATE=

# @sensitive
DATABASE_URL=
`);
    expect(moved).toEqual(['STRIPE_KEY', 'API_TOKEN', 'CERTIFICATE']);
    // No quotes can take this value.
    expect(removed).toEqual(['WEBHOOK_SECRET']);
  });

  it('writes no value that varlock got from the shell or from a command', () => {
    const draft = `${HEADER}\n${PLACEHOLDER}
# @sensitive
API_KEY="your \\"key\\""
# @sensitive
API_TOKEN=$(op read op://app/token)
`;
    const examples = new Map([
      ['API_KEY', 'the value of the shell'],
      ['API_TOKEN', 'the output of op'],
    ]);
    const { schema, moved } = adaptDraft(draft, facts({}, { examples }));
    expect(schema).toBe(`${CLIENT_HEADER}
# @sensitive
# @example='your "key"'
API_KEY=
# @sensitive
API_TOKEN=$(op read op://app/token)
`);
    expect(moved).toEqual(['API_KEY']);
  });

  it.each([
    // The value comes from another item or from a command, so the schema has no secret.
    ['DATABASE_URL', 'postgres://${DB_USER}:${DB_PASSWORD}@${DB_HOST}/acme', undefined],
    ['UPSTREAM', '"amqp://acme:$MQ_PASSWORD@mq"', undefined],
    ['API_KEY', '$OTHER_KEY', undefined],
    ['API_KEY', '"${OTHER_KEY}"', undefined],
    ['API_KEY', 'exec(`op read op://app/key`)', undefined],
    // The value has a secret, or a text that looks like a reference.
    [
      'DATABASE_URL',
      'postgres://acme:hunter2@${DB_HOST}/acme',
      `'postgres://acme:hunter2@\${DB_HOST}/acme'`,
    ],
    ['DB_PASSWORD', "'$ecret'", "'$ecret'"],
    ['DB_PASSWORD', String.raw`"pa\$word"`, "'pa$word'"],
    ['DB_PASSWORD', 'prefix-$OTHER', "'prefix-$OTHER'"],
  ])('takes %s=%s for a secret', (key, value, example) => {
    const { schema, exposures } = adaptDraft(
      `${HEADER}\n${PLACEHOLDER}\n${key}=${value}\n`,
      facts({}),
    );
    expect(exposures.get(key)).toBe('sensitive');
    expect(schema).toContain(
      example === undefined
        ? `\n# @sensitive\n${key}=${value}\n`
        : `\n# @sensitive @example=${example}\n${key}=\n`,
    );
  });

  it('keeps the secrets that the user marked', () => {
    const draft = `${HEADER}\n${PLACEHOLDER}\n# @sensitive\nMAX_USERS=40\n# @sensitive\nREGION=eu\n`;
    const { schema } = adaptDraft(draft, facts({}, { clientApp: false }));
    expect(schema).toContain('# @sensitive\n# @type=string @example="40"\nMAX_USERS=\n');
    expect(schema).toContain('# @sensitive\n# @example="eu"\nREGION=\n');
  });

  it('takes no text that asks for a value for the default', () => {
    const placeholders = [
      'your-api-key',
      'pk_test_xxx',
      'https://your-domain.example',
      'changeme',
      'replace-with-id',
      '...',
      '"<your key>"',
    ];
    for (const value of placeholders) {
      const { schema } = adaptDraft(`${HEADER}\n${PLACEHOLDER}\nVITE_A=${value}\n`, facts({}));
      const text = value.replaceAll('"', '');
      expect(schema).toContain(`\n# @example="${text}"\nVITE_A=\n`);
    }
    for (const value of [
      '"Your new app"',
      '"<b>Acme</b> 2026 <i>all rights</i>"',
      'https://yourself.example',
      'exchange-metrics',
      '.',
    ]) {
      const { schema } = adaptDraft(`${HEADER}\n${PLACEHOLDER}\nVITE_A=${value}\n`, facts({}));
      expect(schema).toContain(`\nVITE_A=${value}\n`);
    }
  });

  it('says where `varlock init` found each item', () => {
    const { sources } = adaptDraft(
      `${HEADER}\n${PLACEHOLDER}\nA=1\n${NOTE}B=\n${CODE_NOTE}C=\nD=\n`,
      facts({ B: ['1'] }),
    );
    expect(Object.fromEntries(sources)).toEqual({
      A: 'example',
      B: 'env-files',
      C: 'code',
      D: 'code',
    });
  });

  it('leaves out the keys that Vite sets, unless an env file has them', () => {
    const draft = `${HEADER}\n${PLACEHOLDER}${CODE_NOTE}MODE=\nDEV=\nBASE_URL=\nNODE_ENV=\n`;
    const { schema, exposures } = adaptDraft(draft, facts({ BASE_URL: ['/app/'] }));
    expect(schema).toBe(`${CLIENT_HEADER}
# @public @dynamic
BASE_URL=

# @public
NODE_ENV=
`);
    expect([...exposures.keys()]).toEqual(['BASE_URL', 'NODE_ENV']);
  });

  it('leaves out the keys of dotenvx and dotenv-vault', () => {
    const draft = `${HEADER}\n${PLACEHOLDER}${NOTE}DOTENV_VAULT=\nDOTENV_ME=\nDOTENV_PRIVATE_KEY_CI=\nPORT=\n`;
    const { exposures } = adaptDraft(draft, facts({ PORT: ['3000'] }));
    expect([...exposures.keys()]).toEqual(['PORT']);
  });

  it('keeps the marks of a draft that the user changed', () => {
    const draft = `${HEADER}\n${PLACEHOLDER}\n# @public\nCLIENT_REF=\n# @type=enum(a, b)\nKIND=a\n`;
    const { schema, exposures } = adaptDraft(draft, facts({ KIND: ['a'] }));
    expect(schema).toContain('# @public\nCLIENT_REF=\n');
    expect(schema).toContain('# @type=enum(a, b)\n# @public @dynamic\nKIND=a\n');
    expect(exposures.get('CLIENT_REF')).toBe('public');
  });

  it('makes a schema without items when nothing reads a variable', () => {
    const { schema, exposures } = adaptDraft(`${HEADER}\n${PLACEHOLDER}\n`, facts({}));
    expect(schema).toBe(CLIENT_HEADER);
    expect(exposures.size).toBe(0);
  });
});
