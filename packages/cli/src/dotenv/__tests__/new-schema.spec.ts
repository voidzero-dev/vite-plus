import { describe, expect, it } from 'vitest';

import type { NewSchema, SchemaFacts } from '../new-schema.ts';
import { hasExample, hasOwnValue, newSchema } from '../new-schema.ts';
import { itemValues, readValue } from '../schema-items.ts';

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

interface Project extends Partial<Omit<SchemaFacts, 'env' | 'shellNames'>> {
  /** The text of each env file. */
  envFiles?: ReadonlyArray<string>;
  /** The values of the example files, as varlock resolves them. */
  examples?: Record<string, string>;
  shellNames?: ReadonlyArray<string>;
}

/** The schema of a client app, or of `project`. A value in an env file is its text here. */
function schemaOf({
  envFiles = [],
  examples = {},
  names = [],
  shellNames = [],
  ...facts
}: Project): NewSchema {
  const texts = new Map<string, Map<string, string>>();
  for (const [index, file] of envFiles.entries()) {
    for (const [key, text] of itemValues(file)) {
      texts.set(key, new Map([...(texts.get(key) ?? []), [`.env.${index}`, text]]));
    }
  }
  const values = Array.from(texts, ([key, raws]): [string, Array<string>] => [
    key,
    Array.from(raws.values(), (raw) => readValue(raw).text).filter((text) => text !== ''),
  ]);
  return newSchema({
    typesFiles: ['env.d.ts'],
    publicPrefixes: ['VITE_'],
    example: '',
    names: [...texts.keys(), ...names],
    shellNames: new Set(shellNames),
    env: { texts, values: new Map(values), examples: new Map(Object.entries(examples)) },
    ...facts,
  });
}

/** The lines of the item `key` in `schema`: its comments, and the line with its value. */
function item(key: string, { schema }: Pick<NewSchema, 'schema'>): string {
  const lines = schema.split('\n');
  const end = lines.findIndex((line) => line.startsWith(`${key}=`));
  const start = lines.slice(0, end).findLastIndex((line) => !line.startsWith('#')) + 1;
  return lines.slice(start, end + 1).join('\n');
}

const HEX = '5f2a9c1b7d3e8a604c5f2a9c1b7d3e8a';

describe('hasOwnValue', () => {
  it.each(['sk_live_abc', "'pa$word'", 'pa${word', '"postgres://app:hunter2@$HOST/db"'])(
    'finds the secret in %s',
    (raw) => {
      expect(hasOwnValue(raw)).toBe(true);
    },
  );

  it.each([
    '',
    '""',
    '$OTHER',
    'exec("op read op://app/key")',
    '"postgres://app:${PASSWORD}@db/app"',
    '<your key>',
    'changeme',
  ])('finds no secret in %j', (raw) => {
    expect(hasOwnValue(raw)).toBe(false);
  });
});

describe('hasExample', () => {
  it('compares a value with the `@example` of its item', () => {
    const schema = [
      'DB_USER=postgres',
      '# @sensitive @example="your_password"',
      'DB_PASSWORD=',
      '# @example="dev-secret-1"',
      'API_SECRET=',
      `# @example='a"b' @sensitive`,
      'QUOTED=',
    ].join('\n');
    expect(hasExample(schema, 'API_SECRET', 'dev-secret-1')).toBe(true);
    expect(hasExample(schema, 'API_SECRET', '"dev-secret-1"')).toBe(true);
    expect(hasExample(schema, 'QUOTED', `'a"b'`)).toBe(true);
    // Another item has this value.
    expect(hasExample(schema, 'DB_PASSWORD', 'postgres')).toBe(false);
    expect(hasExample(schema, 'API_SECRET', 'dev-secret')).toBe(false);
    expect(hasExample(schema, 'DB_USER', 'postgres')).toBe(false);
    expect(hasExample(schema, 'OTHER', 'dev-secret-1')).toBe(false);
  });
});

describe('newSchema', () => {
  it('makes the schema of a client app from its env files', () => {
    const { schema, exposures, moved, removed, copied } = schemaOf({
      envFiles: [
        `VITE_API_URL=https://api.example.com
DATABASE_URL=postgres://user:password@localhost/app
PORT=3000
TOKEN_LIMIT=4096
SESSION_SECRET=1234567890123
CLIENT_REF=${HEX}
`,
        'PORT=8080\n',
      ],
      names: ['NODE_ENV'],
    });
    expect(schema).toBe(`${CLIENT_HEADER}
# @type=url
VITE_API_URL=

# @sensitive
DATABASE_URL=

# @public @dynamic @type=port
PORT=

# @public @dynamic @type=number
TOKEN_LIMIT=

# @sensitive @type=string
SESSION_SECRET=

CLIENT_REF=

# @public
NODE_ENV=
`);
    expect(Object.fromEntries(exposures)).toEqual({
      VITE_API_URL: 'public',
      DATABASE_URL: 'sensitive',
      PORT: 'server',
      TOKEN_LIMIT: 'server',
      SESSION_SECRET: 'sensitive',
      CLIENT_REF: 'unclear',
      NODE_ENV: 'public',
    });
    expect([...moved, ...removed, ...copied]).toEqual([]);
  });

  it('makes the items of a server public and dynamic by default', () => {
    const { schema } = schemaOf({
      publicPrefixes: [],
      envFiles: ['PORT=3000\nTOKEN_LIMIT=4096\nAPI_KEY=abc\nREGION=eu\n'],
    });
    expect(schema).toBe(`${SERVER_HEADER}
# @type=port
PORT=

# @type=number
TOKEN_LIMIT=

# @sensitive
API_KEY=

REGION=
`);
  });

  it('uses the first prefix of the project in the header, and marks the public items without it', () => {
    const { schema, exposures } = schemaOf({
      publicPrefixes: ['REACT_APP_', 'APP_'],
      envFiles: [`REACT_APP_REF=${HEX}\n`],
      names: ['APP_NAME', 'VITE_NAME', 'REF'],
      typesFiles: ['env.varlock.d.ts'],
    });
    expect(schema)
      .toBe(`${CLIENT_HEADER.replace('VITE_', 'REACT_APP_').replace('env.d.ts', 'env.varlock.d.ts')}
REACT_APP_REF=

# @public
APP_NAME=

# @public
VITE_NAME=

REF=
`);
    expect(exposures.get('REF')).toBe('unclear');
  });

  it('keeps the layout of an example file, and its values of public items', () => {
    const { schema, moved, removed, defaults } = schemaOf({
      example: `
# Settings for local work

# The address of the API
VITE_API_URL=http://localhost:3000
VITE_TITLE=Demo
# --- Secrets ---
# Ask the team
STRIPE_KEY=<your key>
API_TOKEN=change-me # Get it at https://shop.test/#keys
WEBHOOK_SECRET=it's "here"
CERTIFICATE=<path>

`,
      envFiles: ['DATABASE_URL=postgres://user:password@localhost/app\nVITE_TITLE=Shop\n'],
    });
    expect(schema).toBe(`${CLIENT_HEADER}
# Settings for local work

# The address of the API
# @type=url
VITE_API_URL=http://localhost:3000
VITE_TITLE=Demo
# --- Secrets ---
# Ask the team
# @sensitive @example="<your key>"
STRIPE_KEY=
# @sensitive @example="change-me"
API_TOKEN= # Get it at https://shop.test/#keys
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
    expect(defaults).toEqual(['VITE_API_URL', 'VITE_TITLE']);
  });

  it.each([
    {
      value: String.raw`C:\Users\me\.ssh`,
      comment: String.raw`# @sensitive @example='C:\Users\me\.ssh'`,
      removed: [],
    },
    // varlock reads `\'` as a quote in the text, not as the end of it.
    { value: 'C:\\Users\\me\\.ssh\\', comment: '# @sensitive', removed: ['SSH_PRIVATE_KEY'] },
  ])('writes only an `@example` that varlock can read for $value', (example) => {
    const created = schemaOf({ example: `SSH_PRIVATE_KEY=${example.value}\n` });
    expect(item('SSH_PRIVATE_KEY', created)).toBe(`${example.comment}\nSSH_PRIVATE_KEY=`);
    expect(created.removed).toEqual(example.removed);
  });

  it('reads an example file with CRLF line endings', () => {
    const { schema } = schemaOf({ example: '# The port\r\nPORT=3000\r\nVITE_A=\r\n' });
    expect(schema).toBe(
      `${CLIENT_HEADER}\n# The port\n# @public @dynamic @type=port\nPORT=3000\nVITE_A=\n`,
    );
  });

  it('never has a value of an env file', () => {
    // `varlock init` copies a value in `<…>` into the schema.
    const secrets = ['<q7Zr2LmN8v>', '<a "b" (c)>', 'your-real-key', 'https://example.com/hunter2'];
    for (const secret of secrets) {
      const { schema } = schemaOf({
        example: 'API_KEY=\n# A comment\nVITE_A=\n',
        envFiles: [`API_KEY='${secret}'\nVITE_A='${secret}'\nTEXT='${secret}'\n`],
        examples: { API_KEY: '', VITE_A: '' },
      });
      expect(schema).not.toContain(secret);
    }
  });

  it('makes no item of a part of a password', () => {
    const { schema } = schemaOf({
      envFiles: [
        'DB_PASSWORD=Mn4Bv${Zq7xKvPw!9%aa\nDATABASE_URL="postgres://app:Mn4${Zq7xKvPw@db.test/shop"\n',
      ],
    });
    expect(schema).not.toContain('Zq7xKvPw');
  });

  it('names no item with a default that the shell sets, or that is an empty text', () => {
    const { defaults } = schemaOf({
      example: 'VITE_A=1\nVITE_B=2\nVITE_C=""\nVITE_D=\n',
      shellNames: ['VITE_A'],
    });
    expect(defaults).toEqual(['VITE_B']);
  });

  it('writes no value that varlock got from the shell or from a command', () => {
    const { schema, moved } = schemaOf({
      example: 'API_KEY="your \\"key\\""\nAPI_TOKEN=$(op read op://app/token)\n',
      examples: { API_KEY: 'the value of the shell', API_TOKEN: 'the output of op' },
    });
    expect(schema).toBe(`${CLIENT_HEADER}
# @sensitive @example='your "key"'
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
    ['API_KEY', 'exec(`op read op://app/key`)', undefined],
    // The value has a secret, or a text that looks like a reference.
    [
      'DATABASE_URL',
      'postgres://acme:hunter2@${DB_HOST}/acme',
      `'postgres://acme:hunter2@\${DB_HOST}/acme'`,
    ],
    ['DB_PASSWORD', "'$hunter2'", "'$hunter2'"],
    ['DB_PASSWORD', String.raw`"pa\$word"`, "'pa$word'"],
    ['DB_PASSWORD', 'prefix-$OTHER', "'prefix-$OTHER'"],
  ])('takes %s=%s for a secret', (key, value, example) => {
    const created = schemaOf({ example: `${key}=${value}\n` });
    expect(created.exposures.get(key)).toBe('sensitive');
    expect(item(key, created)).toBe(
      example === undefined
        ? `# @sensitive\n${key}=${value}`
        : `# @sensitive @example=${example}\n${key}=`,
    );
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
      'yourdomain.com',
      '/data/your/directory',
      '/path/to/data',
      'api-host.xxx.eu',
      'A0XXXXXXX',
      'bucket_name_here',
      'get_a_key_from_aws',
      'https://<name>.vault.azure.net',
      'https://app-[project-id].nhost.app',
      // No app has a domain that is reserved for examples.
      'example.com',
      '"Acme <hello@example.com>"',
    ];
    for (const value of placeholders) {
      const created = schemaOf({ example: `VITE_A=${value}\n` });
      expect(item('VITE_A', created)).toBe(`# @example="${value.replaceAll('"', '')}"\nVITE_A=`);
    }
    for (const value of [
      '"Your new app"',
      '"<b>Acme</b> 2026 <i>all rights</i>"',
      'exchange-metrics',
      '.',
      '<b>Acme</b>',
      'somewhere',
    ]) {
      expect(item('VITE_A', schemaOf({ example: `VITE_A=${value}\n` }))).toBe(`VITE_A=${value}`);
    }
    for (const value of ['https://yourself.example', 'http://[fe80::1]:3000']) {
      expect(item('VITE_A', schemaOf({ example: `VITE_A=${value}\n` }))).toBe(
        `# @type=url\nVITE_A=${value}`,
      );
    }
  });

  it('takes the type from an example with a reserved domain', () => {
    const created = schemaOf({ example: 'VITE_API_URL=https://api.example.com\n' });
    expect(item('VITE_API_URL', created)).toBe(
      '# @type=url @example="https://api.example.com"\nVITE_API_URL=',
    );
    expect(created.moved).toEqual(['VITE_API_URL']);
  });

  it('puts a list without quotes into single quotes, or varlock changes its text', () => {
    const created = schemaOf({
      example: `VITE_LANGS=["en", "de"]
VITE_STAGE=[DEV] # The stage
VITE_NONE={}
VITE_QUOTED='["en"]'
VITE_BOTH=["it's"]
VITE_LINES=[
  "a",
]
`,
    });
    expect(created.schema).toBe(`${CLIENT_HEADER}
VITE_LANGS='["en", "de"]'
VITE_STAGE='[DEV]' # The stage
VITE_NONE='{}'
VITE_QUOTED='["en"]'
VITE_BOTH=["it's"]
VITE_LINES=[
  "a",
]
`);
  });

  it('makes a schema without items when nothing reads a variable', () => {
    const { schema, exposures } = schemaOf({});
    expect(schema).toBe(CLIENT_HEADER);
    expect(exposures.size).toBe(0);
    // An example file that has only comments. A user can remove the `#`.
    expect(schemaOf({ example: '# PORT=3000\n' }).schema).toBe(`${CLIENT_HEADER}\n# PORT=3000\n`);
  });
});

describe('the decorators in an example file', () => {
  it('decide who may read an item', () => {
    const { schema, exposures } = schemaOf({
      example: `# @sensitive
MAX_USERS=40
REGION=eu # @sensitive
# @public
CLIENT_REF=${HEX}
# @sensitive=false
API_TOKEN=public-token
# @public @dynamic
DB_PASSWORD=
# @dynamic
PORT=3000
# @static
HOST=localhost
`,
    });
    expect(schema).toBe(`${CLIENT_HEADER}
# @sensitive
# @type=string @example="40"
MAX_USERS=
# @example="eu"
REGION= # @sensitive
# @public
CLIENT_REF=${HEX}
# @sensitive=false
API_TOKEN=public-token
# @public @dynamic
DB_PASSWORD=
# @dynamic
# @public @type=port
PORT=3000
# @static
# @public
HOST=localhost
`);
    expect(Object.fromEntries(exposures)).toEqual({
      MAX_USERS: 'sensitive',
      REGION: 'sensitive',
      CLIENT_REF: 'public',
      API_TOKEN: 'public',
      DB_PASSWORD: 'server',
      PORT: 'server',
      HOST: 'server',
    });
  });

  it('keep the type and the example of the user', () => {
    const created = schemaOf({
      example: '# @type=enum(a, b)\nKIND=a\n# @example=sk_live_1\nAPI_KEY=change-me\n',
    });
    expect(item('KIND', created)).toBe('# @type=enum(a, b)\n# @public @dynamic\nKIND=a');
    expect(item('API_KEY', created)).toBe('# @example=sk_live_1\n# @sensitive\nAPI_KEY=');
  });

  it('give way to the header, which sets the same root decorators', () => {
    const { schema } = schemaOf({
      example: `# Settings
# @defaultSensitive=false @currentEnv=$APP_ENV
# @generateTsTypes(path=types/env.d.ts)
# ---

APP_ENV=development
`,
    });
    // varlock takes one `@defaultSensitive`, also in two comment blocks.
    expect(schema).toBe(`${CLIENT_HEADER}
# Settings
# @currentEnv=$APP_ENV
# ---

# @public @dynamic
APP_ENV=development
`);
  });
});

describe('an item that can be empty', () => {
  it('is optional when its default refers to an item without a value', () => {
    // As in a Laravel app. Without `@optional`, varlock asks for a value of both.
    const created = schemaOf({
      example: `PUSHER_APP_KEY=
VITE_PUSHER_APP_KEY="\${PUSHER_APP_KEY}"
APP_NAME=Shop
VITE_APP_NAME="\${APP_NAME}"
VITE_BOTH=\${APP_NAME}\${PUSHER_APP_KEY}
VITE_CHAIN=$VITE_PUSHER_APP_KEY
VITE_TEXT=x\${PUSHER_APP_KEY}
VITE_FALLBACK=\${PUSHER_APP_KEY:-x}
VITE_CALL=exec("cat key")
`,
    });
    const isOptional = (key: string) => item(key, created).includes('@optional');
    expect(['VITE_PUSHER_APP_KEY', 'VITE_CHAIN'].filter(isOptional)).toHaveLength(2);
    expect(['PUSHER_APP_KEY', 'APP_NAME', 'VITE_APP_NAME', 'VITE_BOTH'].filter(isOptional)).toEqual(
      [],
    );
    expect(['VITE_TEXT', 'VITE_FALLBACK', 'VITE_CALL'].filter(isOptional)).toEqual([]);
  });

  it('is optional when its default refers to an example value or to itself', () => {
    const created = schemaOf({
      example: 'API_KEY=change-me\nVITE_KEY=$API_KEY\nVITE_A=$VITE_B\nVITE_B=$VITE_A\n',
    });
    expect(item('VITE_KEY', created)).toBe('# @optional\nVITE_KEY=$API_KEY');
    expect(item('VITE_A', created)).toBe('# @optional\nVITE_A=$VITE_B');
  });

  it('is optional when an env file sets it to an empty text', () => {
    const created = schemaOf({
      example: 'VITE_A=http://localhost:3000\nVITE_B=demo\nVITE_C=$VITE_B\nVITE_D=\n',
      envFiles: ['VITE_A=""\nVITE_B= # not here\nVITE_D=""\n'],
    });
    expect(item('VITE_A', created)).toBe('# @type=url @optional\nVITE_A=http://localhost:3000');
    expect(item('VITE_B', created)).toBe('# @optional\nVITE_B=demo');
    expect(item('VITE_C', created)).toBe('# @optional\nVITE_C=$VITE_B');
    // An item without a default is optional anyway.
    expect(item('VITE_D', created)).toBe('VITE_D=');
  });

  it('follows the mark of the user', () => {
    const created = schemaOf({
      example: '# @required\nVITE_A=$KEY\n# @optional\nVITE_B=$KEY\nKEY=\n',
    });
    expect(item('VITE_A', created)).toBe('# @required\nVITE_A=$KEY');
    expect(item('VITE_B', created)).toBe('# @optional\nVITE_B=$KEY');
  });
});

describe('an item whose value client code has', () => {
  it('is public when the item with the public prefix has the same value or refers to it', () => {
    const { exposures, copied } = schemaOf({
      example: 'REVERB_APP_KEY=\nVITE_REVERB_APP_KEY="${REVERB_APP_KEY}"\n',
      envFiles: [
        `SENTRY_DSN=https://key@sentry.test/1
VITE_SENTRY_DSN=https://key@sentry.test/1
API_HOST=api.shop.test
VITE_API_URL=https://\${API_HOST}/v1
`,
      ],
    });
    expect(Object.fromEntries(exposures)).toEqual({
      REVERB_APP_KEY: 'server',
      VITE_REVERB_APP_KEY: 'public',
      SENTRY_DSN: 'server',
      VITE_SENTRY_DSN: 'public',
      API_HOST: 'server',
      VITE_API_URL: 'public',
    });
    // Those that have the name of a secret.
    expect(Object.fromEntries(copied)).toEqual({
      REVERB_APP_KEY: 'VITE_REVERB_APP_KEY',
      SENTRY_DSN: 'VITE_SENTRY_DSN',
    });
  });

  it('stays a secret with the name or the value of one, and when two values are equal by accident', () => {
    const { exposures, copied } = schemaOf({
      envFiles: [
        `API_SECRET=a-long-secret-value
VITE_API_SECRET=a-long-secret-value
MAPS_KEY=sk_live_51H8x9k2eZvKYlo2C
VITE_MAPS_KEY=$MAPS_KEY
SESSION_KEY=development-only
VITE_STAGE=development-only
SENTRY_DSN=https://key@sentry.test/1
VITE_SENTRY_DSN=https://other@sentry.test/2
`,
      ],
    });
    const secrets = ['API_SECRET', 'MAPS_KEY', 'SESSION_KEY', 'SENTRY_DSN'];
    expect(secrets.map((key) => exposures.get(key))).toEqual(secrets.map(() => 'sensitive'));
    expect(copied.size).toBe(0);
  });

  it('keeps the mark of the user, and is nothing special for a server', () => {
    const text = 'APP_KEY=\nVITE_APP_KEY=$APP_KEY\n';
    expect(schemaOf({ example: `# @sensitive\n${text}` }).exposures.get('APP_KEY')).toBe(
      'sensitive',
    );
    const ofServer = schemaOf({ example: text, publicPrefixes: [] });
    expect(ofServer.exposures.get('APP_KEY')).toBe('sensitive');
  });
});

describe('a reference to a variable without an item', () => {
  it('gets an item, because varlock rejects it otherwise', () => {
    const { schema } = schemaOf({
      example: 'DATA_DIR=${home}/data\nAPI_KEY=$OTHER_KEY\n',
      envFiles: ['VITE_VERSION=$npm_package_version\nVITE_USER="$USER"\nVITE_LINK=$API_HOST/v1\n'],
      shellNames: ['USER', 'PATH'],
    });
    expect(schema).toBe(`${CLIENT_HEADER}
DATA_DIR=\${home}/data
# @sensitive @optional
API_KEY=$OTHER_KEY

VITE_VERSION=

VITE_USER=

VITE_LINK=

# @public @dynamic
home=

# @sensitive
OTHER_KEY=

# @public @dynamic
npm_package_version=

# @public @dynamic
USER=

# @public @dynamic
API_HOST=
`);
  });

  it('gets no item when it can be a part of a password, or a text', () => {
    const { exposures } = schemaOf({
      envFiles: [
        `DB_PASSWORD=pa$word1
OTHER_PASSWORD=pa\\$WORD_1
QUOTED='\${API_HOST}'
STAGE=$VARLOCK_ENV
`,
      ],
    });
    expect([...exposures.keys()]).toEqual(['DB_PASSWORD', 'OTHER_PASSWORD', 'QUOTED', 'STAGE']);
  });
});
