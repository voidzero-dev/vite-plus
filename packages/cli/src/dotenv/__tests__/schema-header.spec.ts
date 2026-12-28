import { describe, expect, it } from 'vitest';

import type { ModeCheck } from '../schema-header.ts';
import {
  currentEnvReferences,
  currentEnvVariable,
  generatedOutputs,
  hasOtherImports,
  importsSchema,
  isPublicByDefault,
  modeMismatchWarning,
  setsCurrentEnv,
  viteSchemaHeader,
  wholeImports,
  withoutViteDecorators,
} from '../schema-header.ts';

describe('viteSchemaHeader', () => {
  it('makes only the variables with the prefix public by default, and turns off import.meta.env types', () => {
    expect(viteSchemaHeader('env.d.ts', 'VITE_'))
      .toBe(`# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ----------
`);
  });

  it('makes public items dynamic in a project without a client app', () => {
    const header = viteSchemaHeader('env.varlock.d.ts', undefined);
    expect(header).toContain(
      '\n# @defaultRequired=infer @defaultSensitive=false @defaultDynamic=true\n',
    );
    expect(generatedOutputs(header)).toEqual([
      { decorator: '@generateTsTypes', types: true, path: 'env.varlock.d.ts' },
    ]);
  });
});

describe('withoutViteDecorators', () => {
  it('removes the decorators of the Vite+ header, and the lines that this empties', () => {
    for (const prefix of ['VITE_', undefined]) {
      const header = viteSchemaHeader('env.d.ts', prefix);
      expect(withoutViteDecorators(`# Settings\n${header}\n# @type=url\nA=\n`)).toBe(
        `# Settings
# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# ----------

# @type=url
A=
`,
      );
    }
  });

  it('keeps the other decorators, also on the same line', () => {
    expect(
      withoutViteDecorators(
        `# @currentEnv=$APP_ENV @defaultRequired=infer @import(./shared/)
# @defaultSensitive @defaultDynamic="maybe" @disable
# @generateTypes(lang=ts, path='a (b).d.ts')
# ---
A=
`,
      ),
    ).toBe('# @currentEnv=$APP_ENV @import(./shared/)\n# @disable\n# ---\nA=\n');
  });

  it('changes only the header, and no text', () => {
    const text = `# Add @defaultSensitive=false here, or @generateTsTypes(path=x)
# @docs(https://example.com) # @defaultSensitive=false

A=1
# ---
# @defaultSensitive=false
B=
`;
    expect(withoutViteDecorators(text)).toBe(text);
    expect(withoutViteDecorators('# @defaultRequired=infer\nA=\n')).toBe(
      '# @defaultRequired=infer\nA=\n',
    );
    expect(withoutViteDecorators('')).toBe('');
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

describe('isPublicByDefault', () => {
  it('reads @defaultSensitive=false from the header', () => {
    expect(isPublicByDefault(viteSchemaHeader('env.d.ts', undefined))).toBe(true);
    expect(isPublicByDefault(viteSchemaHeader('env.d.ts', 'VITE_'))).toBe(false);
    expect(isPublicByDefault('# @defaultSensitive=true\n# ---\n')).toBe(false);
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

describe('currentEnvReferences', () => {
  it('reads the names in the value of `@currentEnv`', () => {
    expect(currentEnvReferences('# @currentEnv=$APP_ENV @defaultRequired=infer\n# ---\n')).toEqual([
      'APP_ENV',
    ]);
    // `@envFlag` takes the name of the item too.
    for (const value of ['APP_ENV', '"APP_ENV"', '$APP_ENV', 'ref("APP_ENV")']) {
      expect(currentEnvReferences(`# @envFlag=${value} @x=y\n# ---\n`)).toEqual(['APP_ENV']);
    }
    const call =
      '# @currentEnv=if(eq(${CI_KIND}, "a)"), ref(A_ENV), $B_ENV) @public=$OTHER\n# ---\n';
    expect(currentEnvReferences(call)).toEqual(['CI_KIND', 'A_ENV', 'B_ENV', 'OTHER']);
    expect(currentEnvReferences('# @currentEnv=production\n# ---\n')).toEqual([]);
    expect(currentEnvReferences('# ---\nA=$B\n')).toEqual([]);
  });

  it('reads a call with line breaks', () => {
    const header =
      '# @currentEnv=fallback(\n#   $APP_ENV,\n#   $VARLOCK_ENV,\n# )\n# @x=$OTHER\n# ---\n';
    expect(currentEnvReferences(header)).toEqual(['APP_ENV', 'VARLOCK_ENV']);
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

describe('wholeImports', () => {
  it('lists the paths of the imports that take each item', () => {
    const header = [
      '# @import(./a/) @import("./b c/", allowMissing=true)',
      "# @import('./.env.d')",
      '# @import(./e/, pick=[TOKEN]) @import(./f/, omit=[TOKEN]) @import(./g/, TOKEN)',
      '# @import(./h/, enabled=forEnv(test)) @import(./i/, allowMissing=true, pick=[TOKEN])',
      '# A text about @import(./j/)',
      '# ---',
      '# @import(./k/)',
      'TOKEN=',
    ];
    expect(wholeImports(header.join('\n'))).toEqual(['./a/', './b c/', './.env.d']);
    expect(wholeImports('TOKEN=')).toEqual([]);
  });
});

describe('hasOtherImports', () => {
  it('finds an import that `wholeImports` does not have', () => {
    expect(hasOtherImports('# @import(./a/) @import(./b/, pick=[TOKEN])\n# ---\n', 1)).toBe(true);
    expect(hasOtherImports('# @import(./a/, enabled=forEnv(test))\n# ---\n', 0)).toBe(true);
    expect(hasOtherImports('# @import(./a/) @import(./b/, allowMissing=true)\n# ---\n', 2)).toBe(
      false,
    );
    expect(hasOtherImports('# @setValuesBulk(\n#   exec("x")) @import(./a/)\n# ---\n', 0)).toBe(
      true,
    );
    expect(hasOtherImports('TOKEN=', 0)).toBe(false);
  });

  it('finds `@disable` in the header, also with a condition', () => {
    expect(hasOtherImports('# @disable\n# ---\nA=1\n', 0)).toBe(true);
    expect(hasOtherImports('# @defaultRequired=false @disable=forEnv(test)\n# ---\n', 0)).toBe(
      true,
    );
    expect(hasOtherImports('# @disableProcessEnvInjection\n# ---\n', 0)).toBe(false);
    expect(hasOtherImports('# ---\n# @disable\nA=1\n', 0)).toBe(false);
  });
});

describe('importsSchema', () => {
  it('finds an import in the header, whatever its options are', () => {
    expect(importsSchema('# @import(../shared/)\n')).toBe(true);
    expect(importsSchema('# @import(\n#   ../shared/, pick=[TOKEN]\n# )\n# ---\nA=\n')).toBe(true);
    expect(importsSchema('# A text about @import(../shared/)\n# ---\n')).toBe(false);
    expect(importsSchema('A=1\n')).toBe(false);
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
