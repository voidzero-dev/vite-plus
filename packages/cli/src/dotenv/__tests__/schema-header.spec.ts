import { describe, expect, it } from 'vitest';

import type { ModeCheck } from '../schema-header.ts';
import {
  adoptViteSchemaHeader,
  currentEnvVariable,
  environmentsWithEnvFiles,
  generatedOutputs,
  isPublicByDefault,
  itemsSensitiveByDefault,
  markItemsPublic,
  modeMismatchWarning,
  hasExamplePlaceholder,
  removeExamplePlaceholder,
  RUNTIME_ENV_KEYS,
  servesClientApp,
  setsCurrentEnv,
  setTypesFilePath,
  typesFilePath,
} from '../schema-header.ts';

// The header that `varlock init` writes in a project with a package.json.
const INIT_SCHEMA = `# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=false
# @generateTsTypes(path=env.d.ts)
# ----------

# @type=url
API_URL=
`;

// The schema that `varlock init` writes from a `.env.example` that starts with
// a comment block: the header ends with a blank line and has no divider.
const INIT_SCHEMA_FROM_EXAMPLE = `# Put local values in .env.local.
# @defaultRequired=infer @defaultSensitive=false
# @generateTsTypes(path=env.d.ts)

# example env variable injected by \`varlock init\` ⚠️ DELETE THIS ITEM! ⚠️
# @required @sensitive @example="example value"
EXAMPLE_ITEM="delete me!"
# @sensitive
DB_PASSWORD=
`;
// The section that `varlock init` adds for items that only other env files set.
const INIT_ADDED_SECTION = `
# items added to schema by \`varlock init\`
# PLEASE REVIEW THESE!
# ---
REDIS_URL=
`;

describe('adoptViteSchemaHeader', () => {
  it('turns off import.meta.env types and makes only VITE_ variables public by default', () => {
    expect(adoptViteSchemaHeader(INIT_SCHEMA)).toBe(
      INIT_SCHEMA.replace(
        '@defaultSensitive=false',
        "@defaultSensitive=inferFromPrefix('VITE_')",
      ).replace(
        '# @generateTsTypes(path=env.d.ts)',
        '# @generateTsTypes(path=env.d.ts, importMetaEnv=none)',
      ),
    );
  });

  it('keeps @defaultSensitive=false for a project without a client bundle', () => {
    expect(adoptViteSchemaHeader(INIT_SCHEMA, { inferVitePrefix: false })).toBe(
      INIT_SCHEMA.replace(
        '# @generateTsTypes(path=env.d.ts)',
        '# @generateTsTypes(path=env.d.ts, importMetaEnv=none)',
      ),
    );
  });

  it('finds a header that ends with a blank line instead of a divider', () => {
    expect(adoptViteSchemaHeader(INIT_SCHEMA_FROM_EXAMPLE)).toBe(
      INIT_SCHEMA_FROM_EXAMPLE.replace(
        '@defaultSensitive=false',
        "@defaultSensitive=inferFromPrefix('VITE_')",
      ).replace(
        '# @generateTsTypes(path=env.d.ts)',
        '# @generateTsTypes(path=env.d.ts, importMetaEnv=none)',
      ),
    );
  });

  it('keeps an importMetaEnv option and fills empty options', () => {
    const schema = '# @generateTsTypes(path=env.d.ts, importMetaEnv=loose)\n# ---\n';
    expect(adoptViteSchemaHeader(schema)).toBe(schema);
    expect(adoptViteSchemaHeader('# @generateTsTypes()\n# ---\n')).toBe(
      '# @generateTsTypes(importMetaEnv=none)\n# ---\n',
    );
  });

  it('changes only the header', () => {
    const schema =
      '# @defaultSensitive=true\n# ---\n# @generateTsTypes(path=env.d.ts)\n# @defaultSensitive=false\nAPI_URL=\n';

    expect(adoptViteSchemaHeader(schema)).toBe(schema);
    expect(adoptViteSchemaHeader('# @generateTsTypes(path=env.d.ts)\nAPI_URL=\n')).toBe(
      '# @generateTsTypes(path=env.d.ts)\nAPI_URL=\n',
    );
    // A divider after the first item starts a section, not the end of the header.
    expect(
      adoptViteSchemaHeader(
        '# @defaultSensitive=false\n\n# @generateTsTypes(path=env.d.ts)\nA=\n# ---\nB=\n',
      ),
    ).toBe(
      "# @defaultSensitive=inferFromPrefix('VITE_')\n\n# @generateTsTypes(path=env.d.ts)\nA=\n# ---\nB=\n",
    );
    expect(adoptViteSchemaHeader(`${INIT_SCHEMA}${INIT_ADDED_SECTION}`)).toBe(
      `${adoptViteSchemaHeader(INIT_SCHEMA)}${INIT_ADDED_SECTION}`,
    );
  });
});

describe('removeExamplePlaceholder', () => {
  it('removes the item that varlock init writes after the header', () => {
    const schema = `# @defaultSensitive=false
# ----------

# example env variable injected by \`varlock init\` ⚠️ DELETE THIS ITEM! ⚠️
# @required @sensitive @example="example value"
EXAMPLE_ITEM="delete me!"


# @type=url
API_URL=
`;
    expect(removeExamplePlaceholder(schema)).toBe(`# @defaultSensitive=false
# ----------

# @type=url
API_URL=
`);
  });

  it('keeps the decorators of the next item', () => {
    expect(removeExamplePlaceholder(INIT_SCHEMA_FROM_EXAMPLE))
      .toBe(`# Put local values in .env.local.
# @defaultRequired=infer @defaultSensitive=false
# @generateTsTypes(path=env.d.ts)

# @sensitive
DB_PASSWORD=
`);
  });

  it('keeps an item that the user changed', () => {
    const schema = `# example env variable injected by \`varlock init\` ⚠️ DELETE THIS ITEM! ⚠️
# @required @sensitive
EXAMPLE_ITEM="real value"
`;
    expect(removeExamplePlaceholder(schema)).toBe(schema);
  });
});

describe('hasExamplePlaceholder', () => {
  it('finds the unchanged item that varlock init writes', () => {
    expect(hasExamplePlaceholder(INIT_SCHEMA_FROM_EXAMPLE)).toBe(true);
    expect(hasExamplePlaceholder(removeExamplePlaceholder(INIT_SCHEMA_FROM_EXAMPLE))).toBe(false);
  });

  it('ignores an item that the user changed', () => {
    expect(
      hasExamplePlaceholder(`# example env variable injected by \`varlock init\` ⚠️ DELETE THIS ITEM! ⚠️
# @required @sensitive
EXAMPLE_ITEM="real value"
`),
    ).toBe(false);
  });
});

describe('typesFilePath', () => {
  it('reads the path of @generateTsTypes', () => {
    expect(typesFilePath(INIT_SCHEMA)).toBe('env.d.ts');
    expect(
      typesFilePath("# @generateTsTypes(path='src/env.d.ts', importMetaEnv=none)\n# ---\nA=\n"),
    ).toBe('src/env.d.ts');
    expect(
      typesFilePath('# @generateTsTypes(importMetaEnv=none, path="types/env.d.ts")\n\nA=\n'),
    ).toBe('types/env.d.ts');
  });

  it('reads the deprecated @generateTypes(lang=ts, ...)', () => {
    const legacy = '# @generateTypes(lang=ts, path=env.d.ts)\n# ---\nA=\n';
    expect(typesFilePath(legacy)).toBe('env.d.ts');
    expect(setTypesFilePath(legacy, 'env.varlock.d.ts')).toBe(
      '# @generateTypes(lang=ts, path=env.varlock.d.ts)\n# ---\nA=\n',
    );
    expect(typesFilePath('# @generateTypes(lang=py, path=env.py)\n# ---\nA=\n')).toBeUndefined();
  });

  it('is undefined without the decorator in the header', () => {
    expect(typesFilePath('# @defaultSensitive=false\n# ---\nA=\n')).toBeUndefined();
    expect(typesFilePath('A=\n# @generateTsTypes(path=env.d.ts)\nB=\n')).toBeUndefined();
  });
});

describe('generatedOutputs', () => {
  it('lists each decorator of the header that writes a file, in order', () => {
    expect(
      generatedOutputs(
        '# @generateTsTypes(path=types/env.d.ts)\n' +
          "# @generateTypes(lang=ts, path='legacy.d.ts')\n" +
          '# @generatePythonEnv(path="env.py")\n' +
          '# @generateTsTypes(importMetaEnv=none, path=env.d.ts)\n# ---\nA=\n',
      ),
    ).toEqual([
      { decorator: '@generateTsTypes', types: true, path: 'types/env.d.ts' },
      { decorator: '@generateTypes', types: true, path: 'legacy.d.ts' },
      { decorator: '@generatePythonEnv', types: false, path: 'env.py' },
      { decorator: '@generateTsTypes', types: true, path: 'env.d.ts' },
    ]);
  });

  it('has no path for a value that is not plain', () => {
    for (const value of [
      "concat('env', '.d.ts')",
      "concat('env', fallback('.d.ts', '.ts'))",
      '$TYPES_FILE',
      '"$DIR/env.d.ts"',
    ]) {
      expect(
        generatedOutputs(`# @generateTsTypes(path=${value}, importMetaEnv=none)\n# ---\nA=\n`),
      ).toEqual([{ decorator: '@generateTsTypes', types: true, path: undefined }]);
    }
    // varlock rejects a decorator without `path`, so it writes no file.
    expect(generatedOutputs('# @generateTsTypes(importMetaEnv=none)\n# ---\nA=\n')).toEqual([
      { decorator: '@generateTsTypes', types: true, path: undefined },
    ]);
  });

  it('skips what writes no file', () => {
    // varlock rejects `@generateTypes` for another language.
    expect(generatedOutputs('# @generateTypes(lang=py, path=env.py)\n# ---\nA=\n')).toEqual([]);
    expect(generatedOutputs('A=\n# @generateTsTypes(path=env.d.ts)\nB=\n')).toEqual([]);
    expect(generatedOutputs('# @defaultSensitive=false\n# ---\nA=\n')).toEqual([]);
  });
});

describe('setTypesFilePath', () => {
  it('replaces the path of @generateTsTypes in the header', () => {
    const adopted = adoptViteSchemaHeader(INIT_SCHEMA);
    const moved = setTypesFilePath(adopted, 'env.varlock.d.ts');
    expect(typesFilePath(moved)).toBe('env.varlock.d.ts');
    expect(moved).toContain('# @generateTsTypes(path=env.varlock.d.ts, importMetaEnv=none)');
    expect(moved.slice(moved.indexOf('# @type=url'))).toBe(
      adopted.slice(adopted.indexOf('# @type=url')),
    );
    expect(
      typesFilePath(
        setTypesFilePath('# @generateTsTypes(lang=ts, path="env.d.ts")\n# ---\n', 'x.d.ts'),
      ),
    ).toBe('x.d.ts');
    expect(setTypesFilePath('A=1\n', 'x.d.ts')).toBe('A=1\n');
  });
});

describe('isPublicByDefault', () => {
  it('reads @defaultSensitive=false from the header', () => {
    expect(isPublicByDefault(INIT_SCHEMA)).toBe(true);
    expect(isPublicByDefault(adoptViteSchemaHeader(INIT_SCHEMA))).toBe(false);
    expect(isPublicByDefault('# @defaultSensitive=true\n# ---\n')).toBe(false);
  });
});

describe('environmentsWithEnvFiles', () => {
  it('lists the environments that have env files', () => {
    expect(
      environmentsWithEnvFiles([
        '.env',
        '.env.local',
        '.env.schema',
        '.env.example',
        '.env.template',
        '.env.production',
        '.env.staging.local',
        '.env.production.local',
        'package.json',
      ]),
    ).toEqual(['production', 'staging']);
  });
});

describe('markItemsPublic', () => {
  it('marks the runtime keys that the code scan adds, and keeps their decorators', () => {
    const schema = `# @defaultSensitive=inferFromPrefix('VITE_')
# ---

# items added to schema by \`varlock init\`
# detected by scanning your source code for env var references
# ---
NODE_ENV=
# @type=url
BASE_URL=
# @sensitive
MODE=
DATABASE_URL=
`;
    const { schema: marked, marked: keys } = markItemsPublic(schema, RUNTIME_ENV_KEYS);
    expect(keys).toEqual(['NODE_ENV', 'BASE_URL']);
    expect(marked).toBe(`# @defaultSensitive=inferFromPrefix('VITE_')
# ---

# items added to schema by \`varlock init\`
# detected by scanning your source code for env var references
# ---
# @public
NODE_ENV=
# @type=url
# @public
BASE_URL=
# @sensitive
MODE=
DATABASE_URL=
`);
    expect(itemsSensitiveByDefault(marked, 'VITE_')).toEqual(['DATABASE_URL']);
  });

  it('keeps CRLF line endings', () => {
    const schema = '# @defaultSensitive=false\r\n# ---\r\nDEV=\r\n';
    expect(markItemsPublic(schema, ['DEV']).schema).toBe(
      '# @defaultSensitive=false\r\n# ---\r\n# @public\r\nDEV=\r\n',
    );
  });
});

describe('itemsSensitiveByDefault', () => {
  it('lists the items without the prefix and without their own sensitivity', () => {
    const schema = `# @defaultSensitive=inferFromPrefix('VITE_')
# ---

# @type=url
VITE_API_URL=
# @type=port
API_PORT=
HOST=localhost
# @sensitive
STRIPE_SECRET_KEY=
# @public
APP_NAME=demo
LOG_LEVEL=info # @public

# items added to schema by \`varlock init\`
# ---
# @type=url
DATABASE_URL=
`;
    expect(itemsSensitiveByDefault(schema, 'VITE_')).toEqual(['API_PORT', 'HOST', 'DATABASE_URL']);
  });

  it('does not take a comment block that a blank line separates as decorators', () => {
    expect(itemsSensitiveByDefault('# @public\n\nA=1\n', 'VITE_')).toEqual(['A']);
  });
});

describe('currentEnvVariable', () => {
  it('reads the variable that @currentEnv names in the header', () => {
    expect(currentEnvVariable('# @defaultSensitive=false\n# @currentEnv=$APP_ENV\n# ---\n')).toBe(
      'APP_ENV',
    );
    expect(currentEnvVariable('# @currentEnv=$APP_ENV @defaultRequired=infer\n# ---\n')).toBe(
      'APP_ENV',
    );
  });

  it('reads every comment block before the first item', () => {
    expect(currentEnvVariable('# intro\n\n# @currentEnv=$APP_ENV\n\nAPP_ENV=dev\n')).toBe(
      'APP_ENV',
    );
    expect(currentEnvVariable('# @currentEnv=$APP_ENV\n# ======\nAPP_ENV=dev\n')).toBe('APP_ENV');
  });

  it('finds nothing without a header, a decorator, or a plain variable', () => {
    expect(currentEnvVariable('# @currentEnv=$APP_ENV\nAPP_ENV=development\n')).toBeUndefined();
    expect(currentEnvVariable('# @defaultSensitive=false\n# ---\n')).toBeUndefined();
    expect(currentEnvVariable('# @currentEnv=fallback($VERCEL_ENV, dev)\n# ---\n')).toBeUndefined();
  });
});

describe('setsCurrentEnv', () => {
  it('finds @currentEnv or @envFlag in the header, also with a function', () => {
    expect(setsCurrentEnv('# @currentEnv=$APP_ENV\n# ---\nAPP_ENV=dev\n')).toBe(true);
    expect(setsCurrentEnv('# @currentEnv=fallback($VERCEL_ENV, dev)\n# ---\n')).toBe(true);
    expect(setsCurrentEnv('# @envFlag=APP_ENV\n# ---\n')).toBe(true);
    expect(setsCurrentEnv('# @defaultSensitive=false\n# ---\n')).toBe(false);
    expect(setsCurrentEnv('A=1\n# @currentEnv=$APP_ENV\n')).toBe(false);
  });
});

describe('servesClientApp', () => {
  it('finds a client app in Vite commands or an index.html', () => {
    for (const command of [
      'vp dev',
      'vp build && vp preview',
      'vite build',
      'vite',
      'vite --port 3000',
    ]) {
      expect(servesClientApp({ script: command }, false), command).toBe(true);
    }
    expect(servesClientApp({}, true)).toBe(true);
  });

  it('tells a server or a library from a client app', () => {
    const server = { dev: 'egg-bin dev', test: 'egg-bin test', lint: 'vp lint', fmt: 'vp fmt' };
    expect(servesClientApp(server, false)).toBe(false);
    for (const command of [
      'vp test',
      'vitest run',
      'vp run build',
      'vitepress dev',
      'vite-node a.ts',
    ]) {
      expect(servesClientApp({ script: command }, false), command).toBe(false);
    }
  });
});

function check(overrides: Partial<ModeCheck>, files: Array<string> = []): string | undefined {
  return modeMismatchWarning({
    mode: 'production',
    defaultMode: 'production',
    command: 'build',
    hasCurrentEnv: true,
    currentEnvVariable: 'APP_ENV',
    currentEnvValue: 'development',
    setInEnvironment: false,
    envFileExists: (name) => files.includes(name),
    ...overrides,
  });
}

describe('modeMismatchWarning', () => {
  it('stays quiet when the environment matches the mode or no env file differs', () => {
    expect(check({ mode: 'staging', currentEnvValue: 'staging' }, ['staging'])).toBeUndefined();
    expect(check({})).toBeUndefined();
    // A variable set for this run chooses the environment on purpose.
    expect(check({ setInEnvironment: true }, ['production'])).toBeUndefined();
  });

  it('names the files that varlock loads instead and how to select the mode', () => {
    expect(check({}, ['production'])).toBe(
      'varlock loads .env.development for Vite mode "production", because APP_ENV is "development". To load .env.production, run `APP_ENV=production vp build`.',
    );
    expect(check({}, ['development'])).toContain('varlock loads .env.development');
    expect(check({ mode: 'staging', currentEnvValue: undefined }, ['staging'])).toBe(
      'varlock loads no .env.[env] files for Vite mode "staging", because APP_ENV is not set. To load .env.staging, run `APP_ENV=staging vp build --mode staging`.',
    );
  });

  it('points to @currentEnv when the schema has none', () => {
    const noCurrentEnv = {
      hasCurrentEnv: false,
      currentEnvVariable: undefined,
      currentEnvValue: undefined,
    };
    expect(check(noCurrentEnv)).toBeUndefined();
    expect(check(noCurrentEnv, ['production'])).toContain(
      'varlock does not load .env.production for Vite mode "production", because .env.schema has no @currentEnv',
    );
    // A computed @currentEnv has no variable to suggest.
    expect(check({ ...noCurrentEnv, hasCurrentEnv: true }, ['production'])).toBeUndefined();
  });
});
