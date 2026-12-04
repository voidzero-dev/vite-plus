// Text helpers for the `.env.schema` header: the comment blocks with the root
// decorators before the first item.

// An env-spec divider, such as `# ---` or `# ======`.
const DIVIDER_LINE = /^#[ \t]*[-=*#]{3,}/;
const BLANK_LINE = /^[ \t]*\r?$/;
const TS_TYPES_DECORATOR = /@generateTsTypes\(([^()]*)\)/;
const VITE_PLUS_PLUGIN_DECORATOR = /@plugin\(\s*vite-plus\s*\)/;
const PUBLIC_BY_DEFAULT = /@defaultSensitive=false\b/;
const CURRENT_ENV_DECORATOR = /@currentEnv=\$([A-Za-z_]\w*)\b/;
const ANY_CURRENT_ENV_DECORATOR = /@(?:currentEnv|envFlag)\b/;
const VITE_MODE_CALL = /\bviteMode\(\s*\)/;

/** The variable through which `vp` passes the Vite mode to varlock. */
export const VITE_MODE_ENV = 'VP_VITE_MODE';
/** The name of the resolver function that reads `VITE_MODE_ENV` in the schema. */
export const VITE_MODE_FUNCTION = 'viteMode';

/** The environment variable that `vp dotenv init` adds. */
const MODE_ENVIRONMENT_VARIABLE = 'APP_ENV';
/** `.env.<name>` files that do not hold the values of an environment. */
const NOT_ENVIRONMENTS = new Set(['schema', 'local', 'example', 'sample', 'template', 'defaults']);

interface HeaderRange {
  /** The end of the last comment line in the last header block. */
  commentsEnd: number;
  /** The end of the last header block, after its divider line if it has one. */
  end: number;
}

/**
 * Find the header as env-spec does: the comment blocks before the first item.
 * A blank line, a divider, or the end of the file closes a comment block. The
 * comment lines directly above an item document that item, so they are not
 * part of the header. Offsets point before the line break.
 */
function findHeader(schema: string): HeaderRange | undefined {
  const lines = schema.split('\n');
  let header: HeaderRange | undefined;
  let offset = 0;
  let index = 0;
  const skipLine = () => {
    offset += lines[index].length + 1;
    index++;
  };
  while (index < lines.length) {
    const line = lines[index];
    if (BLANK_LINE.test(line) || DIVIDER_LINE.test(line)) {
      skipLine();
      continue;
    }
    if (!line.startsWith('#')) {
      break;
    }
    let commentsEnd = offset;
    while (
      index < lines.length &&
      lines[index].startsWith('#') &&
      !DIVIDER_LINE.test(lines[index])
    ) {
      commentsEnd = offset + lines[index].length;
      skipLine();
    }
    if (index === lines.length || BLANK_LINE.test(lines[index])) {
      header = { commentsEnd, end: commentsEnd };
    } else if (DIVIDER_LINE.test(lines[index])) {
      header = { commentsEnd, end: offset + lines[index].length };
      skipLine();
    } else {
      break;
    }
  }
  return header;
}

function schemaHeader(schema: string): string | undefined {
  const header = findHeader(schema);
  return header === undefined ? undefined : schema.slice(0, header.end);
}

/**
 * Replace `@generateTsTypes(...)` in the header with `@plugin(vite-plus)
 * @generateVitePlusTypes(...)` and the same options, so that the generated
 * types also apply to `ENV` from `vite-plus/dotenv`. `defaultImportMetaEnv`
 * sets `importMetaEnv` when the options do not. A schema without a header
 * stays unchanged.
 */
export function adoptVitePlusTypeGenerator(schema: string, defaultImportMetaEnv?: string): string {
  const header = schemaHeader(schema);
  if (header === undefined) {
    return schema;
  }
  const rewritten = header.replace(TS_TYPES_DECORATOR, (_match, args: string) => {
    const options = args.trim() ? args : '';
    const withImportMeta =
      defaultImportMetaEnv === undefined || /\bimportMetaEnv\s*=/.test(options)
        ? options
        : [options, `importMetaEnv=${defaultImportMetaEnv}`].filter(Boolean).join(', ');
    const pluginDecorator = VITE_PLUS_PLUGIN_DECORATOR.test(header) ? '' : '@plugin(vite-plus) ';
    return `${pluginDecorator}@generateVitePlusTypes(${withImportMeta})`;
  });
  return rewritten + schema.slice(header.length);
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
 *   `inferVitePrefix: false` keeps it for a project without a client bundle,
 *   where every variable would become sensitive.
 *
 * A schema without a header stays unchanged.
 */
export function adoptVitePlusSchemaHeader(
  schema: string,
  options: { inferVitePrefix?: boolean } = {},
): string {
  const adopted = adoptVitePlusTypeGenerator(schema, 'none');
  const header = schemaHeader(adopted);
  if (header === undefined || options.inferVitePrefix === false) {
    return adopted;
  }
  return (
    header.replace(PUBLIC_BY_DEFAULT, "@defaultSensitive=inferFromPrefix('VITE_')") +
    adopted.slice(header.length)
  );
}

/**
 * Add `@currentEnv=$APP_ENV` and an `APP_ENV` item that follows the Vite
 * mode, so that `vp build` loads `.env.production` as Vite does. The item
 * defaults to `viteMode()` and then to `development`, so a value from the
 * environment or an env file still takes priority. `environments` are the
 * names for the enum. `viteMode()` comes from `@plugin(vite-plus)`, so a
 * schema without that decorator stays unchanged, like a schema without a
 * header, or with `@currentEnv` or an `APP_ENV` item already.
 */
export function addModeEnvironment(schema: string, environments: ReadonlyArray<string>): string {
  const range = findHeader(schema);
  const header = range === undefined ? '' : schema.slice(0, range.end);
  if (
    range === undefined ||
    !VITE_PLUS_PLUGIN_DECORATOR.test(header) ||
    ANY_CURRENT_ENV_DECORATOR.test(header) ||
    new RegExp(`^${MODE_ENVIRONMENT_VARIABLE}=`, 'm').test(schema)
  ) {
    return schema;
  }
  const item = [
    '',
    '',
    '# The environment, which selects the .env.[env] files to load. It follows the',
    '# Vite mode of vp dev, vp build, vp preview, and vp test (or their --mode).',
    `# @public @type=enum(${environments.join(', ')})`,
    `${MODE_ENVIRONMENT_VARIABLE}=fallback(${VITE_MODE_FUNCTION}(), development)`,
  ].join('\n');
  return (
    `${schema.slice(0, range.commentsEnd)}\n# @currentEnv=$${MODE_ENVIRONMENT_VARIABLE}` +
    schema.slice(range.commentsEnd, range.end) +
    item +
    schema.slice(range.end)
  );
}

/**
 * The environment names for the enum that `addModeEnvironment` writes: the
 * default Vite modes, then the names of `.env.<name>` and `.env.<name>.local`
 * files among `fileNames`.
 */
export function environmentNames(fileNames: ReadonlyArray<string>): Array<string> {
  const found = new Set<string>();
  for (const fileName of fileNames) {
    const name = /^\.env\.([\w-]+?)(?:\.local)?$/.exec(fileName)?.[1];
    if (name !== undefined && !NOT_ENVIRONMENTS.has(name)) {
      found.add(name);
    }
  }
  const defaults = ['development', 'production', 'test'];
  return [...defaults, ...[...found].filter((name) => !defaults.includes(name)).toSorted()];
}

// A Vite command that serves or builds a client app, as in `vp build`,
// `vite build`, or `vite` with options or a root. Not `vp run build`, which
// names a task, or `vite-node` and `vitepress`.
const CLIENT_APP_COMMAND =
  /(?:^|[\s;&|(])(?:vp|vite-plus)\s+(?:dev|build|preview)\b|(?:^|[\s;&|(])vite(?=\s*$|\s*[;&|)]|\s+(?:dev|serve|build|preview)\b|\s+[-./])/;
// A command that runs Vitest, which also uses the Vite mode.
const TEST_COMMAND = /(?:^|[\s;&|(])(?:(?:vp|vite-plus)\s+test|vitest)\b/;

export interface ViteUsage {
  /** The project serves or builds a client app with Vite, so `VITE_*` reaches the browser. */
  clientApp: boolean;
  /** The project runs a command whose Vite mode `viteMode()` can follow. */
  runsVite: boolean;
}

/**
 * How a project uses Vite, from its `package.json` scripts and whether it has
 * an `index.html`. `vp dotenv init` adapts the schema only to the parts that
 * apply: a server such as an Express or egg app has no client bundle.
 */
export function detectViteUsage(
  scripts: Readonly<Record<string, string>>,
  hasIndexHtml: boolean,
): ViteUsage {
  const commands = Object.values(scripts);
  const clientApp = hasIndexHtml || commands.some((command) => CLIENT_APP_COMMAND.test(command));
  return {
    clientApp,
    runsVite: clientApp || commands.some((command) => TEST_COMMAND.test(command)),
  };
}

/** Whether the schema uses `viteMode()`, so that its environment can follow the Vite mode. */
export function followsViteMode(schema: string): boolean {
  return VITE_MODE_CALL.test(schema);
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
  /** Whether the schema uses `viteMode()`. */
  followsMode: boolean;
  /** Whether `.env.[mode]` or `.env.[mode].local` exists, which Vite would load. */
  modeFileExists: boolean;
  /** Whether the user set the `@currentEnv` variable in the environment. */
  setInEnvironment: boolean;
  /** The value of `VITE_MODE_ENV`, which `viteMode()` returns. */
  viteModeValue: string | undefined;
}

/**
 * The warning for a Vite mode that does not select the varlock environment.
 * varlock picks `.env.[env]` files from the `@currentEnv` variable, and the
 * values it resolves override the ones Vite reads from `.env.[mode]`.
 *
 * For the default mode of the command, it warns only when `.env.[mode]`
 * exists, because Vite would read no other file, and not when the user set
 * the variable in the environment for this run.
 */
export function modeMismatchWarning(check: ModeCheck): string | undefined {
  const { mode, defaultMode, command, currentEnvVariable: variable, currentEnvValue } = check;
  if (variable !== undefined && currentEnvValue === mode) {
    return undefined;
  }
  if (mode === defaultMode && (!check.modeFileExists || check.setInEnvironment)) {
    return undefined;
  }
  const ignored = `varlock does not load .env.${mode}, and its values override the ones Vite reads from that file`;
  if (variable === undefined) {
    return `Vite mode "${mode}" does not select an env file: .env.schema has no @currentEnv, so ${ignored}. To follow the Vite mode, add \`@currentEnv=$${MODE_ENVIRONMENT_VARIABLE}\` and \`${MODE_ENVIRONMENT_VARIABLE}=fallback(${VITE_MODE_FUNCTION}(), development)\` to .env.schema.`;
  }
  const current = currentEnvValue === undefined ? 'not set' : `"${currentEnvValue}"`;
  if (check.followsMode) {
    let reason: string;
    if (check.setInEnvironment) {
      reason = `${variable} is ${current} in the environment, which takes priority over ${VITE_MODE_FUNCTION}()`;
    } else if (check.viteModeValue === undefined) {
      reason = `${VITE_MODE_FUNCTION}() returns nothing, because Vite did not start through vp dev, vp build, vp preview, or vp test`;
    } else if (check.viteModeValue === mode) {
      reason = `${variable} is ${current} from an env file or an earlier source in .env.schema, which takes priority over ${VITE_MODE_FUNCTION}()`;
    } else {
      reason = `${VITE_MODE_FUNCTION}() returns "${check.viteModeValue}" from the command line, and \`mode\` in vite.config.ts does not change it`;
    }
    return `Vite mode "${mode}" does not select the varlock environment: ${reason}, so ${ignored}.`;
  }
  return `Vite mode "${mode}" does not select the varlock environment: ${variable} is ${current}, so ${ignored}. To follow the Vite mode, set \`${variable}=fallback(${VITE_MODE_FUNCTION}(), development)\` in .env.schema, or run \`${variable}=${mode} vp ${command}\`.`;
}
