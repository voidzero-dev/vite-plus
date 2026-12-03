// Text helpers for the `.env.schema` header: the root decorators on the lines
// before the first `# ---` divider.

const HEADER_END = /^#\s*-{3,}\s*$/m;
const TS_TYPES_DECORATOR = /@generateTsTypes\(([^()]*)\)/;
const VITE_PLUS_PLUGIN_DECORATOR = /@plugin\(\s*vite-plus\s*\)/;
const PUBLIC_BY_DEFAULT = /@defaultSensitive=false\b/;
const CURRENT_ENV_DECORATOR = /@currentEnv=\$([A-Za-z_]\w*)\b/;

function schemaHeader(schema: string): string | undefined {
  const end = HEADER_END.exec(schema);
  return end ? schema.slice(0, end.index) : undefined;
}

/**
 * Adapt the header that `varlock init` writes to a Vite+ project:
 *
 * - `@generateTsTypes(...)` becomes `@plugin(vite-plus)
 *   @generateVitePlusTypes(...)` with the same options, plus
 *   `importMetaEnv=none`, because Vite exposes only `VITE_*` variables on
 *   `import.meta.env`.
 * - `@defaultSensitive=false` becomes `@defaultSensitive=inferFromPrefix('VITE_')`,
 *   so that, like in Vite, only `VITE_*` variables are public by default.
 *
 * A schema without a header stays unchanged.
 */
export function adoptVitePlusSchemaHeader(schema: string): string {
  const header = schemaHeader(schema);
  if (header === undefined) {
    return schema;
  }
  const rewritten = header
    .replace(TS_TYPES_DECORATOR, (_match, args: string) => {
      const options = args.trim() ? args : '';
      const withImportMeta = /\bimportMetaEnv\s*=/.test(options)
        ? options
        : [options, 'importMetaEnv=none'].filter(Boolean).join(', ');
      const pluginDecorator = VITE_PLUS_PLUGIN_DECORATOR.test(header) ? '' : '@plugin(vite-plus) ';
      return `${pluginDecorator}@generateVitePlusTypes(${withImportMeta})`;
    })
    .replace(PUBLIC_BY_DEFAULT, "@defaultSensitive=inferFromPrefix('VITE_')");
  return rewritten + schema.slice(header.length);
}

/**
 * The variable that `@currentEnv=$NAME` in the header names, or `undefined`
 * when the header has no `@currentEnv` or computes it with a function.
 */
export function currentEnvVariable(schema: string): string | undefined {
  const header = schemaHeader(schema);
  return header === undefined ? undefined : CURRENT_ENV_DECORATOR.exec(header)?.[1];
}

export interface ModeCheck {
  /** Vite's resolved mode. */
  mode: string;
  /** The mode that Vite uses when none is given, for this command. */
  defaultMode: string;
  /** The `vp` command, for the suggested command line. */
  command: string;
  /** The variable that `@currentEnv` names, if any. */
  currentEnvVariable: string | undefined;
  /** The value that varlock resolved for that variable. */
  currentEnvValue: string | undefined;
}

/**
 * The warning for a Vite mode that the schema does not follow. varlock picks
 * `.env.[env]` files from the `@currentEnv` variable, not from Vite's mode,
 * and the values it resolves override the ones Vite reads from `.env.[mode]`.
 * Only a mode other than the command's default is checked.
 */
export function modeMismatchWarning(check: ModeCheck): string | undefined {
  const { mode, defaultMode, command, currentEnvVariable: variable, currentEnvValue } = check;
  if (mode === defaultMode || (variable !== undefined && currentEnvValue === mode)) {
    return undefined;
  }
  if (variable === undefined) {
    return `Vite mode "${mode}" does not change the variables in .env.schema: varlock loads no .env.${mode} file, and its values override the ones Vite reads from .env.${mode}. Use \`@currentEnv\` in the schema to load files by environment.`;
  }
  const current = currentEnvValue === undefined ? 'not set' : `"${currentEnvValue}"`;
  return `Vite mode "${mode}" does not select the varlock environment: ${variable} is ${current}, and the values varlock resolves override the ones Vite reads from .env.${mode}. Run \`${variable}=${mode} vp ${command}\` to load .env.${mode} through the schema.`;
}
