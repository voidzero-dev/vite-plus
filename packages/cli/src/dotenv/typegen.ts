/** The module that Vite+ projects import `ENV` from. */
export const VITE_PLUS_DOTENV_MODULE = 'vite-plus/dotenv';

const VARLOCK_ENV_BLOCK = /declare module 'varlock\/env' \{[\s\S]*?\n\}\n/;
const VARLOCK_ENV_IMPORT = "import { ENV as _ENV } from 'varlock/env';";
const HEADER_END = /^#\s*-{3,}\s*$/m;
const TS_TYPES_DECORATOR = /@generateTsTypes\(([^()]*)\)/;
const VITE_PLUS_PLUGIN_DECORATOR = /@plugin\(\s*vite-plus\s*\)/;

/**
 * Make the output of varlock's `@generateTsTypes` generator type
 * `vite-plus/dotenv` too.
 *
 * - With `exposeEnv=global` (the default), add a copy of the `varlock/env`
 *   augmentation for `vite-plus/dotenv`. TypeScript merges it into varlock's
 *   interfaces through the re-export, so `ENV` is typed without a direct
 *   `varlock` dependency. The `varlock/env` block stays for code that imports
 *   from there.
 * - With `exposeEnv=local`, import the runtime `ENV` from `vite-plus/dotenv`.
 *
 * Other output stays unchanged.
 */
export function addVitePlusDotenvTypes(source: string): string {
  const block = VARLOCK_ENV_BLOCK.exec(source)?.[0];
  if (block === undefined) {
    return source.replace(VARLOCK_ENV_IMPORT, () =>
      VARLOCK_ENV_IMPORT.replace('varlock/env', VITE_PLUS_DOTENV_MODULE),
    );
  }
  if (source.includes(`declare module '${VITE_PLUS_DOTENV_MODULE}'`)) {
    return source;
  }
  const copy = block.replace("'varlock/env'", `'${VITE_PLUS_DOTENV_MODULE}'`);
  return source.replace(block, () => `${block}\n${copy}`);
}

/**
 * Switch the `@generateTsTypes` decorator that `varlock init` writes to the
 * Vite+ generator: add `@plugin(vite-plus)`, use `@generateVitePlusTypes`
 * with the same options, and add `importMetaEnv=none`, because Vite exposes
 * only `VITE_*` variables on `import.meta.env`. Only the schema header (the
 * lines before the first `# ---` divider) changes. A schema without that
 * decorator stays unchanged.
 */
export function adoptVitePlusTypegen(schema: string): string {
  const end = HEADER_END.exec(schema);
  if (!end) {
    return schema;
  }
  const header = schema.slice(0, end.index);
  const rewritten = header.replace(TS_TYPES_DECORATOR, (_match, args: string) => {
    const options = args.trim() ? args : '';
    const withImportMeta = /\bimportMetaEnv\s*=/.test(options)
      ? options
      : [options, 'importMetaEnv=none'].filter(Boolean).join(', ');
    const pluginDecorator = VITE_PLUS_PLUGIN_DECORATOR.test(header) ? '' : '@plugin(vite-plus) ';
    return `${pluginDecorator}@generateVitePlusTypes(${withImportMeta})`;
  });
  return rewritten + schema.slice(end.index);
}
