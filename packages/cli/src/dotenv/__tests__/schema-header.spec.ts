import { describe, expect, it } from 'vitest';

import {
  adoptVitePlusSchemaHeader,
  currentEnvVariable,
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

  it('finds nothing without a header, a decorator, or a plain variable', () => {
    expect(currentEnvVariable('# @currentEnv=$APP_ENV\nAPP_ENV=development\n')).toBeUndefined();
    expect(currentEnvVariable('# @defaultSensitive=false\n# ---\n')).toBeUndefined();
    expect(currentEnvVariable('# @currentEnv=fallback($VERCEL_ENV, dev)\n# ---\n')).toBeUndefined();
  });
});

describe('modeMismatchWarning', () => {
  const build = { defaultMode: 'production', command: 'build' };

  it('stays quiet for the default mode and for a matching environment', () => {
    expect(
      modeMismatchWarning({
        ...build,
        mode: 'production',
        currentEnvVariable: 'APP_ENV',
        currentEnvValue: 'development',
      }),
    ).toBeUndefined();
    expect(
      modeMismatchWarning({
        ...build,
        mode: 'staging',
        currentEnvVariable: 'APP_ENV',
        currentEnvValue: 'staging',
      }),
    ).toBeUndefined();
  });

  it('names the variable to set when the mode and the environment differ', () => {
    expect(
      modeMismatchWarning({
        ...build,
        mode: 'staging',
        currentEnvVariable: 'APP_ENV',
        currentEnvValue: 'development',
      }),
    ).toBe(
      'Vite mode "staging" does not select the varlock environment: APP_ENV is "development", and the values varlock resolves override the ones Vite reads from .env.staging. Run `APP_ENV=staging vp build` to load .env.staging through the schema.',
    );
  });

  it('points to @currentEnv when the schema has none', () => {
    expect(
      modeMismatchWarning({
        ...build,
        mode: 'staging',
        currentEnvVariable: undefined,
        currentEnvValue: undefined,
      }),
    ).toContain('Use `@currentEnv` in the schema');
  });
});
