import { describe, expect, it } from 'vitest';

import type { ModeCheck } from '../schema-header.ts';
import {
  addModeEnvironment,
  adoptVitePlusSchemaHeader,
  currentEnvVariable,
  detectViteUsage,
  environmentNames,
  followsViteMode,
  modeMismatchWarning,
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

describe('adoptVitePlusSchemaHeader', () => {
  it('switches the init schema to the Vite+ generator and the VITE_ prefix default', () => {
    expect(adoptVitePlusSchemaHeader(INIT_SCHEMA)).toBe(
      INIT_SCHEMA.replace(
        '@defaultSensitive=false',
        "@defaultSensitive=inferFromPrefix('VITE_')",
      ).replace(
        '# @generateTsTypes(path=env.d.ts)',
        '# @plugin(vite-plus) @generateVitePlusTypes(path=env.d.ts, importMetaEnv=none)',
      ),
    );
  });

  it('keeps @defaultSensitive=false for a project without a client bundle', () => {
    expect(adoptVitePlusSchemaHeader(INIT_SCHEMA, { inferVitePrefix: false })).toBe(
      INIT_SCHEMA.replace(
        '# @generateTsTypes(path=env.d.ts)',
        '# @plugin(vite-plus) @generateVitePlusTypes(path=env.d.ts, importMetaEnv=none)',
      ),
    );
  });

  it('finds a header that ends with a blank line instead of a divider', () => {
    expect(adoptVitePlusSchemaHeader(INIT_SCHEMA_FROM_EXAMPLE)).toBe(
      INIT_SCHEMA_FROM_EXAMPLE.replace(
        '@defaultSensitive=false',
        "@defaultSensitive=inferFromPrefix('VITE_')",
      ).replace(
        '# @generateTsTypes(path=env.d.ts)',
        '# @plugin(vite-plus) @generateVitePlusTypes(path=env.d.ts, importMetaEnv=none)',
      ),
    );
  });

  it('keeps an importMetaEnv option and an existing plugin decorator', () => {
    const schema =
      '# @plugin(vite-plus)\n# @generateTsTypes(path=env.d.ts, importMetaEnv=loose)\n# ---\n';

    expect(adoptVitePlusSchemaHeader(schema)).toBe(
      '# @plugin(vite-plus)\n# @generateVitePlusTypes(path=env.d.ts, importMetaEnv=loose)\n# ---\n',
    );
  });

  it('changes only the header', () => {
    const schema =
      '# @defaultSensitive=true\n# ---\n# @generateTsTypes(path=env.d.ts)\n# @defaultSensitive=false\nAPI_URL=\n';

    expect(adoptVitePlusSchemaHeader(schema)).toBe(schema);
    expect(adoptVitePlusSchemaHeader('# @generateTsTypes(path=env.d.ts)\nAPI_URL=\n')).toBe(
      '# @generateTsTypes(path=env.d.ts)\nAPI_URL=\n',
    );
    // A divider after the first item starts a section, not the end of the header.
    expect(
      adoptVitePlusSchemaHeader(
        '# @defaultSensitive=false\n\n# @generateTsTypes(path=env.d.ts)\nA=\n# ---\nB=\n',
      ),
    ).toBe(
      "# @defaultSensitive=inferFromPrefix('VITE_')\n\n# @generateTsTypes(path=env.d.ts)\nA=\n# ---\nB=\n",
    );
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

describe('addModeEnvironment', () => {
  const adopted = adoptVitePlusSchemaHeader(INIT_SCHEMA);

  it('adds @currentEnv and an APP_ENV item that follows the Vite mode', () => {
    const schema = addModeEnvironment(adopted, ['development', 'production', 'test', 'staging']);

    expect(currentEnvVariable(schema)).toBe('APP_ENV');
    expect(followsViteMode(schema)).toBe(true);
    expect(schema).toContain(
      '# ----------\n\n# The environment, which selects the .env.[env] files to load.',
    );
    expect(schema).toContain(
      '# @public @type=enum(development, production, test, staging)\nAPP_ENV=fallback(viteMode(), development)\n\n# @type=url\nAPI_URL=\n',
    );
  });

  it('adds them to a header without a divider and leaves later sections alone', () => {
    const schema = addModeEnvironment(
      adoptVitePlusSchemaHeader(INIT_SCHEMA_FROM_EXAMPLE + INIT_ADDED_SECTION),
      ['development', 'production', 'test'],
    );

    expect(currentEnvVariable(schema)).toBe('APP_ENV');
    expect(schema).toContain(
      '# @plugin(vite-plus) @generateVitePlusTypes(path=env.d.ts, importMetaEnv=none)\n# @currentEnv=$APP_ENV\n\n# The environment, which selects the .env.[env] files to load.',
    );
    expect(schema).toContain(
      'APP_ENV=fallback(viteMode(), development)\n\n# example env variable injected by',
    );
    expect(schema.endsWith(INIT_ADDED_SECTION)).toBe(true);
  });

  it('keeps a schema that selects its environment or cannot call viteMode()', () => {
    const withCurrentEnv = adopted.replace('# ----------', '# @currentEnv=$NODE_ENV\n# ----------');
    expect(addModeEnvironment(withCurrentEnv, ['development'])).toBe(withCurrentEnv);
    const withItem = `${adopted}APP_ENV=development\n`;
    expect(addModeEnvironment(withItem, ['development'])).toBe(withItem);
    expect(addModeEnvironment(INIT_SCHEMA, ['development'])).toBe(INIT_SCHEMA);
  });
});

describe('detectViteUsage', () => {
  it('finds a client app in Vite commands or an index.html', () => {
    for (const command of [
      'vp dev',
      'vp build && vp preview',
      'vite build',
      'vite',
      'vite --port 3000',
    ]) {
      expect(detectViteUsage({ script: command }, false), command).toEqual({
        clientApp: true,
        runsVite: true,
      });
    }
    expect(detectViteUsage({}, true)).toEqual({ clientApp: true, runsVite: true });
  });

  it('tells a server or a library from a client app', () => {
    const server = { dev: 'egg-bin dev', test: 'egg-bin test', lint: 'vp lint', fmt: 'vp fmt' };
    expect(detectViteUsage(server, false)).toEqual({ clientApp: false, runsVite: false });
    expect(detectViteUsage({ test: 'vp test' }, false)).toEqual({
      clientApp: false,
      runsVite: true,
    });
    expect(detectViteUsage({ test: 'vitest run' }, false)).toEqual({
      clientApp: false,
      runsVite: true,
    });
    for (const command of ['vp run build', 'vitepress dev', 'vite-node a.ts']) {
      expect(detectViteUsage({ script: command }, false), command).toEqual({
        clientApp: false,
        runsVite: false,
      });
    }
  });
});

describe('environmentNames', () => {
  it('lists the default modes, then the environments of .env files', () => {
    expect(
      environmentNames([
        '.env',
        '.env.local',
        '.env.schema',
        '.env.example',
        '.env.staging',
        '.env.qa.local',
        '.env.production',
        'package.json',
      ]),
    ).toEqual(['development', 'production', 'test', 'qa', 'staging']);
  });
});

describe('modeMismatchWarning', () => {
  const build: Pick<ModeCheck, 'defaultMode' | 'command'> = {
    defaultMode: 'production',
    command: 'build',
  };
  const check = (overrides: Partial<ModeCheck>): string | undefined =>
    modeMismatchWarning({
      ...build,
      mode: 'production',
      currentEnvVariable: 'APP_ENV',
      currentEnvValue: 'development',
      followsMode: false,
      modeFileExists: false,
      setInEnvironment: false,
      viteModeValue: undefined,
      ...overrides,
    });

  it('stays quiet when the environment matches the mode', () => {
    expect(check({ mode: 'staging', currentEnvValue: 'staging' })).toBeUndefined();
  });

  it('checks the default mode only when Vite would read .env.[mode]', () => {
    expect(check({})).toBeUndefined();
    expect(check({ modeFileExists: true })).toContain(
      'Vite mode "production" does not select the varlock environment: APP_ENV is "development", so varlock does not load .env.production',
    );
    // A variable set for this run chooses the environment on purpose.
    expect(check({ modeFileExists: true, setInEnvironment: true })).toBeUndefined();
  });

  it('suggests viteMode() or a variable when the schema does not follow the mode', () => {
    expect(check({ mode: 'staging' })).toBe(
      'Vite mode "staging" does not select the varlock environment: APP_ENV is "development", so varlock does not load .env.staging, and its values override the ones Vite reads from that file. To follow the Vite mode, set `APP_ENV=fallback(viteMode(), development)` in .env.schema, or run `APP_ENV=staging vp build`.',
    );
  });

  it('names why the environment does not follow viteMode()', () => {
    const staging = { mode: 'staging', followsMode: true, viteModeValue: 'staging' };
    expect(check({ ...staging, setInEnvironment: true })).toContain(
      'APP_ENV is "development" in the environment, which takes priority over viteMode()',
    );
    expect(check(staging)).toContain(
      'APP_ENV is "development" from an env file or an earlier source in .env.schema',
    );
    expect(check({ ...staging, viteModeValue: undefined })).toContain(
      'viteMode() returns nothing, because Vite did not start through vp dev, vp build, vp preview, or vp test',
    );
    expect(check({ ...staging, viteModeValue: 'production' })).toContain(
      'viteMode() returns "production" from the command line, and `mode` in vite.config.ts does not change it',
    );
  });

  it('points to @currentEnv when the schema has none', () => {
    expect(
      check({ mode: 'staging', currentEnvVariable: undefined, currentEnvValue: undefined }),
    ).toContain('add `@currentEnv=$APP_ENV` and `APP_ENV=fallback(viteMode(), development)`');
    expect(
      check({ currentEnvVariable: undefined, currentEnvValue: undefined, modeFileExists: true }),
    ).toContain('.env.schema has no @currentEnv, so varlock does not load .env.production');
  });
});
