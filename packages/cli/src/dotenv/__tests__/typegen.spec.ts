import { describe, expect, it } from 'vitest';

import { addVitePlusDotenvTypes } from '../typegen.ts';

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
