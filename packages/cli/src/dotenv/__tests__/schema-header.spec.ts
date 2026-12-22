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

  it('knows the generators of other languages and of plugins by their prefix', () => {
    const schema = '# @generatePwshEnv(path=env.ps1) @generateZodSchema(path=env.ts)\n# ---\nA=\n';
    expect(generatedOutputs(schema)).toEqual([
      { decorator: '@generatePwshEnv', types: false, path: 'env.ps1' },
      { decorator: '@generateZodSchema', types: false, path: 'env.ts' },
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
    expect(moved).toContain('# @generateTsTypes(path=env.varlock.d.ts, importMetaEnv=none)');
    expect(moved.slice(moved.indexOf('# @type=url'))).toBe(
      adopted.slice(adopted.indexOf('# @type=url')),
    );
    expect(
      setTypesFilePath('# @generateTsTypes(lang=ts, path="env.d.ts")\n# ---\n', 'x.d.ts'),
    ).toBe('# @generateTsTypes(lang=ts, path=x.d.ts)\n# ---\n');
    expect(
      setTypesFilePath('# @generateTypes(lang=ts, path=env.d.ts)\n# ---\nA=\n', 'env.varlock.d.ts'),
    ).toBe('# @generateTypes(lang=ts, path=env.varlock.d.ts)\n# ---\nA=\n');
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

describe('a decorator in the header', () => {
  const selector = '@currentEnv=$APP_ENV';

  // What varlock does with each form: it ignores a decorator after text.
  it.each<[string, string, boolean]>([
    ['alone', `# ${selector}\n`, true],
    ['without a space', `#${selector}\r\n`, true],
    ['after another one', `# @defaultRequired=false ${selector}\n`, true],
    ['after an argument with a hash', `# @docs("https://x.dev/#a") ${selector}\n`, true],
    [
      'after a decorator on several lines',
      `# @generateTsTypes(\n#   path=a.d.ts\n# ) ${selector}\n`,
      true,
    ],
    ['in text', `# Add ${selector} here\n`, false],
    ['in text with parentheses', `# see (the docs) ${selector}\n`, false],
    ['in a comment', `# @defaultRequired=false # ${selector}\n`, false],
  ])('counts %s', (_, header, counts) => {
    expect(setsCurrentEnv(`${header}# ---\nAPP_ENV=\n`)).toBe(counts);
  });
});

describe('modeMismatchWarning', () => {
  const check: ModeCheck = {
    mode: 'production',
    defaultMode: 'production',
    command: 'build',
    variable: 'APP_ENV',
    environment: 'development',
    modeFiles: [],
    files: [],
  };

  it('names the files that varlock does not load, and how to select the mode', () => {
    expect(modeMismatchWarning({ ...check, modeFiles: ['.env.production'] })).toBe(
      'The Vite mode is "production", but varlock does not load .env.production, because `@currentEnv=$APP_ENV` selects "development". To select "production", run `APP_ENV=production vp build`.',
    );
    const modeFiles = ['.env.staging', '.env.staging.local'];
    expect(modeMismatchWarning({ ...check, mode: 'staging', modeFiles })).toBe(
      'The Vite mode is "staging", but varlock does not load .env.staging and .env.staging.local, because `@currentEnv=$APP_ENV` selects "development". To select "staging", run `APP_ENV=staging vp build --mode staging`.',
    );
  });

  it('names the files that varlock loads when the mode has none', () => {
    expect(modeMismatchWarning({ ...check, files: ['.env.development'] })).toContain(
      'but varlock loads .env.development, because',
    );
  });

  it('suggests no variable for a function, and has a text for no environment', () => {
    const computed = { ...check, variable: undefined, environment: undefined };
    expect(modeMismatchWarning({ ...computed, modeFiles: ['.env.production'] })).toBe(
      'The Vite mode is "production", but varlock does not load .env.production, because `@currentEnv` has no value.',
    );
  });
});
