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
  possibleImports,
  setsCurrentEnv,
  viteSchemaHeader,
  wholeImports,
  withoutViteDecorators,
} from '../schema-header.ts';

describe('viteSchemaHeader', () => {
  it('makes only the variables with the prefix public by default, and turns off import.meta.env types', () => {
    expect(viteSchemaHeader(['env.d.ts'], 'VITE_'))
      .toBe(`# This env file uses @env-spec - see https://varlock.dev/env-spec for more info
#
# @defaultRequired=infer @defaultSensitive=inferFromPrefix('VITE_')
# @generateTsTypes(path=env.d.ts, importMetaEnv=none)
# ----------
`);
  });

  it('writes the types to each of the files', () => {
    const files = ['frontend/env.d.ts', 'admin/env.varlock.d.ts'];
    const header = viteSchemaHeader(files, 'VITE_');
    expect(generatedOutputs(header).map(({ path }) => path)).toEqual(files);
    expect(generatedOutputs(withoutViteDecorators(header))).toEqual([]);
  });

  it.each([
    ['front end/env.d.ts', `'front end/env.d.ts'`],
    ['a,b (old)/env.d.ts', `'a,b (old)/env.d.ts'`],
    [`team's app/env.d.ts`, `"team's app/env.d.ts"`],
    ['../@acme/web-app_2/env.d.ts', '../@acme/web-app_2/env.d.ts'],
  ])('writes the path %s as varlock reads it', (file, value) => {
    const header = viteSchemaHeader([file], 'VITE_');
    expect(header).toContain(`\n# @generateTsTypes(path=${value}, importMetaEnv=none)\n`);
    expect(generatedOutputs(header).map(({ path }) => path)).toEqual([file]);
  });

  it('makes public items dynamic in a project without a client app', () => {
    const header = viteSchemaHeader(['env.varlock.d.ts'], undefined);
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
      const header = viteSchemaHeader(['env.d.ts'], prefix);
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

  it('reads no comment in a call', () => {
    const header = `# @generateTsTypes(
#   # path=old.d.ts, executeWhenImported=true,
#   path='a #1.d.ts', # auto=false
# )
# ---
`;
    const output = { decorator: '@generateTsTypes', types: true, path: 'a #1.d.ts' };
    expect(generatedOutputs(header, 'load')).toEqual([output]);
    expect(generatedOutputs(header, 'import')).toEqual([]);
    // A path or an option that the user turned off, before and behind the one that counts.
    const other = `# @generateTsTypes( # path=a.d.ts
#   # path=src/env.d.ts,
#   path=env.d.ts # auto=false
# )
# ---
`;
    expect(generatedOutputs(other, 'load')).toEqual([{ ...output, path: 'env.d.ts' }]);
    expect(generatedOutputs(other.replace('# auto', ', auto'), 'load')).toEqual([]);
    expect(generatedOutputs(other.replace('# auto', ', auto'), 'codegen')).toHaveLength(1);
    // Only a line in a call can have a space before its `#`.
    const indented = other.replaceAll('\n#   ', '\n \t#   ');
    expect(generatedOutputs(indented, 'load')).toEqual([{ ...output, path: 'env.d.ts' }]);
    expect(generatedOutputs(indented.replace('# auto', ', auto'), 'load')).toEqual([]);
    // A tab does not end a bare text, so the value of `auto` is not `false` here.
    const tab = '# @generateTsTypes(path=env.d.ts, auto=false\t# note\n# )\n# ---\n';
    expect(generatedOutputs(tab, 'load')).toEqual([{ ...output, path: 'env.d.ts' }]);
    expect(generatedOutputs(tab.replace('\t', ' '), 'load')).toEqual([]);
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
    expect(isPublicByDefault(viteSchemaHeader(['env.d.ts'], undefined))).toBe(true);
    expect(isPublicByDefault(viteSchemaHeader(['env.d.ts'], 'VITE_'))).toBe(false);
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
    expect(currentEnvReferences(call)).toEqual(['CI_KIND', 'A_ENV', 'B_ENV']);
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
    [
      'after calls in a decorator on several lines',
      `# @import(./a/,\n#   enabled=not(eq($A, "1"))) ${selector}\n`,
      true,
    ],
    ['after a list on several lines', `# @tags=[\n#   a,\n# ] ${selector}\n`, true],
    ['after a hash in quotes', `# @docs('a # b', "c # d") ${selector}\n`, true],
    ['after a bracket in quotes', `# @x(\n#   eq($A, '(')) ${selector}\n`, true],
    ['after an open bracket', `# @see a(b ${selector}\n`, true],
    ['in text', `# Add ${selector} here\n`, false],
    ['in text with parentheses', `# see (the docs) ${selector}\n`, false],
    ['in text with calls', `# e.g. a(b(c), d) ${selector}\n`, false],
    ['in text behind a bracket', `# 1) ${selector}\n`, false],
    ['in quotes', `# @docs="a ${selector} b"\n`, false],
    ['in a call', `# @docs(\n#   ${selector}\n# )\n`, false],
    ['in a comment directly behind a value', `# @defaultRequired=false# ${selector}\n`, false],
    [
      'in a comment with quotes',
      `# @defaultSensitive=inferFromPrefix('VITE_') # was 'x' ${selector}\n`,
      false,
    ],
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
    // Those of some items or with a condition count when varlock can load the file.
    expect(possiblePaths(header.join('\n'))).toEqual(
      ['a/', 'b c/', '.env.d', 'e/', 'f/', 'g/', 'h/', 'i/'].map((target) => `./${target}`),
    );
  });

  it('reads a call with comments and quotes in it', () => {
    const header = `# @import( # The shared items
#   # ./old/,
#   "./it's #1/", # Set enabled=false to turn it off (for a test).
#   # pick=[TOKEN],
# ) @import('./b/')
# ---
TOKEN=
`;
    expect(wholeImports(header)).toEqual(["./it's #1/", './b/']);
    expect(possiblePaths(header)).toEqual(["./it's #1/", './b/']);
  });
});

/** The paths that varlock can load for `schema`. */
function possiblePaths(schema: string): Array<string> {
  return possibleImports(schema).map((entry) => entry.path);
}

describe('possibleImports', () => {
  it('leaves out only an import that varlock never loads', () => {
    const header = [
      '# @import(./a/, enabled=false) @import(./b/, pick=[A], enabled = false)',
      '# @import(',
      '#   "~/c/",',
      '#   enabled=falsy($A),',
      '# ) @import($D)',
      '# ---',
    ];
    expect(possiblePaths(header.join('\n'))).toEqual(['~/c/', '$D']);
  });

  it('takes a tag for no comment', () => {
    const header = [
      '# @import(./a/, pick=[#client, #server])',
      '# @import(./b/, enabled=false)',
      '# @import(./c/, omit=[#a, #b]) @import(./d/)',
      '# @import(./e/, # @import(./f/)',
      '#   allowMissing=true)',
      '# @defaultSensitive=false #note @import(./g/)',
      '# ---',
    ];
    expect(possiblePaths(header.join('\n'))).toEqual(['./a/', './c/', './d/', './e/']);
  });

  it.each([
    ["./it's/", "./it's/"],
    [String.raw`'./it\'s/'`, "./it's/"],
    ['"./it\'s (1)/"', "./it's (1)/"],
    ['./a/,# enabled=false\n# ', './a/'],
    ['"./a/"# enabled=false\n# ', './a/'],
    ['# ./old/\n#   ./a/', './a/'],
    ['./a#1/', './a#1/'],
  ])('reads the path in @import(%s) as varlock does', (args, target) => {
    expect(possiblePaths(`# @import(${args}) @import(./b/)\n# ---\n`)).toEqual([target, './b/']);
  });

  it.each([
    ['', true],
    ['allowMissing=true, enabled=true', true],
    ['pick=[APP_ENV]', true],
    ['pick=[TOKEN, "APP_ENV"], allowMissing=true', true],
    ['TOKEN, APP_ENV', true],
    ['omit=[TOKEN]', true],
    ['pick=[TOKEN]', false],
    // Vite+ does not read a pattern or a tag.
    ['pick=[APP_*]', false],
    ['omit=[APP_*]', false],
    ['pick=[\n#   #client,\n#   #web\n# ]', false],
    ['pick=[]', false],
    ['omit=[TOKEN, APP_ENV]', false],
    ['TOKEN', false],
    ['enabled=forEnv(test)', false],
    ['pick=[APP_ENV], enabled=$IS_ON', false],
  ])('knows whether an import with the options %j always has an item', (options, isSure) => {
    const [entry] = possibleImports(`# @import(./a/, ${options})\n# ---\nA=\n`);
    expect(entry.alwaysHas('APP_ENV')).toBe(isSure);
  });

  it.each([
    ['', true],
    ['enabled=forEnv(test)', true],
    ['pick=[TOKEN, "APP_ENV"], enabled=$IS_ON', true],
    ['TOKEN, APP_ENV', true],
    ['omit=[TOKEN]', true],
    // A pattern or a tag can have it.
    ['pick=[APP_*]', true],
    ['pick=[#client]', true],
    ['omit=[APP_*]', true],
    ['pick=[TOKEN]', false],
    ['TOKEN', false],
    ['pick=[]', false],
    ['omit=[TOKEN, APP_ENV]', false],
  ])('knows whether an import with the options %j can have an item', (options, isPossible) => {
    const [entry] = possibleImports(`# @import(./a/, ${options})\n# ---\nA=\n`);
    expect(entry.canHave('APP_ENV')).toBe(isPossible);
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
