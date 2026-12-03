import { describe, expect, it } from 'vitest';

import { addVitePlusDotenvTypes, adoptVitePlusTypegen } from '../typegen.ts';

// The shape of varlock 1.25's `@generateTsTypes` output with `exposeEnv=global`.
const GLOBAL_TYPES = `/* eslint-disable */
// @ts-nocheck
export type CoercedEnvSchema = {
  API_PORT: number;
};

type _CoercedEnvSchema_3a158ead = CoercedEnvSchema;

declare module 'varlock/env' {
  export interface TypedEnvSchema extends Readonly<_CoercedEnvSchema_3a158ead> {}
  export interface PublicTypedEnvSchema extends Readonly<Pick<_CoercedEnvSchema_3a158ead, 'API_PORT'>> {}
}

export type EnvSchemaAsStrings = { API_PORT: string };
`;

describe('addVitePlusDotenvTypes', () => {
  it('adds the same augmentation for vite-plus/dotenv and keeps the varlock/env one', () => {
    const types = addVitePlusDotenvTypes(GLOBAL_TYPES);

    expect(types).toContain(`declare module 'varlock/env' {
  export interface TypedEnvSchema extends Readonly<_CoercedEnvSchema_3a158ead> {}`);
    expect(types).toContain(`}

declare module 'vite-plus/dotenv' {
  export interface TypedEnvSchema extends Readonly<_CoercedEnvSchema_3a158ead> {}
  export interface PublicTypedEnvSchema extends Readonly<Pick<_CoercedEnvSchema_3a158ead, 'API_PORT'>> {}
}
`);
    expect(addVitePlusDotenvTypes(types)).toBe(types);
  });

  it('imports ENV from vite-plus/dotenv with exposeEnv=local', () => {
    const local = "import { ENV as _ENV } from 'varlock/env';\n\nexport const ENV = _ENV;\n";

    expect(addVitePlusDotenvTypes(local)).toBe(
      "import { ENV as _ENV } from 'vite-plus/dotenv';\n\nexport const ENV = _ENV;\n",
    );
  });

  it('leaves output without varlock/env unchanged', () => {
    const none = 'export type CoercedEnvSchema = { API_PORT: number };\n';

    expect(addVitePlusDotenvTypes(none)).toBe(none);
  });
});

describe('adoptVitePlusTypegen', () => {
  // The header that `varlock init` writes in a project with a package.json.
  const INIT_SCHEMA = `# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=false
# @generateTsTypes(path=env.d.ts)
# ----------

# @type=url
API_URL=
`;

  it('switches the init schema to the Vite+ generator', () => {
    expect(adoptVitePlusTypegen(INIT_SCHEMA)).toBe(
      INIT_SCHEMA.replace(
        '# @generateTsTypes(path=env.d.ts)',
        '# @plugin(vite-plus) @generateVitePlusTypes(path=env.d.ts, importMetaEnv=none)',
      ),
    );
  });

  it('keeps an importMetaEnv option and an existing plugin decorator', () => {
    const schema =
      '# @plugin(vite-plus)\n# @generateTsTypes(path=env.d.ts, importMetaEnv=loose)\n# ---\n';

    expect(adoptVitePlusTypegen(schema)).toBe(
      '# @plugin(vite-plus)\n# @generateVitePlusTypes(path=env.d.ts, importMetaEnv=loose)\n# ---\n',
    );
  });

  it('changes only the header', () => {
    const schema =
      '# @defaultSensitive=false\n# ---\n# @generateTsTypes(path=env.d.ts)\nAPI_URL=\n';

    expect(adoptVitePlusTypegen(schema)).toBe(schema);
    expect(adoptVitePlusTypegen('# @generateTsTypes(path=env.d.ts)\nAPI_URL=\n')).toBe(
      '# @generateTsTypes(path=env.d.ts)\nAPI_URL=\n',
    );
  });
});
