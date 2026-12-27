import { log } from '@voidzero-dev/vite-plus-prompts';

import { findMonorepoRoot } from '../../binding/index.js';
import { loadUserConfig } from '../load-user-config.ts';
import { hasViteConfig } from '../resolve-vite-config.ts';
import { cancelAndExit } from '../utils/cli-prompts.ts';
import { configNodeEnv } from '../utils/config-node-env.ts';
import { errorMessage } from '../utils/error.ts';
import type { CreateTemplateEntry, OrgManifest, OrgTemplateEntry } from './org-manifest.ts';
import {
  CreateConfigSchemaError,
  filterManifestForContext,
  isRelativePath,
  OrgManifestSchemaError,
  parseOrgScopedSpec,
  readOrgManifest,
  validateCreateTemplates,
} from './org-manifest.ts';
import { formatManifestTable, ORG_PICKER_BUILTIN_ESCAPE, pickOrgTemplate } from './org-picker.ts';
import { ensureOrgPackageExtracted, resolveBundledPath } from './org-tarball.ts';

/**
 * Resolution outcome for an org template spec.
 *
 * - `passthrough`: no manifest applied; caller keeps the original spec.
 * - `replaced`: manifest entry resolves to a non-bundled specifier (npm,
 *   github, vite:*, local). Caller uses `templateName`.
 * - `bundled`: manifest entry uses a relative path; tarball has been
 *   extracted; caller passes `bundledLocalPath` into `discoverTemplate`.
 *   `scope` carries the resolved `@org` so a `monorepo: true` scaffold
 *   can wire `create.defaultTemplate` back to that same org. `monorepo`
 *   flows the caller into the monorepo scaffold path (parent-dir prompt
 *   + `rewriteMonorepo` integration).
 * - `escape-hatch`: user picked "Vite+ built-in templates" from the picker.
 */
export type OrgResolution =
  | { kind: 'passthrough' }
  | { kind: 'replaced'; templateName: string }
  | {
      kind: 'bundled';
      bundledLocalPath: string;
      entryName: string;
      scope: string;
      monorepo?: true;
    }
  | { kind: 'escape-hatch' };

function printNonInteractiveTable(
  manifest: OrgManifest,
  orgSpec: { scope: string; version?: string },
  isMonorepo: boolean,
): void {
  const { lines, filteredCount } = formatManifestTable(manifest, isMonorepo);
  const version = orgSpec.version ? `@${orgSpec.version}` : '';
  const [firstVisible] = filterManifestForContext(manifest.templates, isMonorepo);
  const body: Array<string> = [
    '',
    `A template name is required when running \`vp create ${orgSpec.scope}${version}\` in non-interactive mode.`,
    '',
    `Available templates in ${manifest.packageName}:`,
    '',
    ...lines,
  ];
  if (filteredCount > 0) {
    body.push(
      '',
      `(omitted ${filteredCount} monorepo-only ${
        filteredCount === 1 ? 'entry' : 'entries'
      } because this workspace is already a monorepo)`,
    );
  }
  body.push('', 'Examples:');
  if (firstVisible) {
    body.push(
      '  # Scaffold a specific template from the org',
      `  vp create ${orgSpec.scope}:${firstVisible.name}${version} --no-interactive`,
      '',
    );
  }
  body.push(
    '  # Or use a Vite+ built-in template',
    '  vp create vite:application --no-interactive',
    '',
  );
  process.stderr.write(body.join('\n'));
}

function rejectMonorepoEntryInsideMonorepo(entry: OrgTemplateEntry, isMonorepo: boolean): void {
  if (entry.monorepo && isMonorepo) {
    log.info(
      'You are already in a monorepo workspace.\nUse a different template or run this command outside the monorepo',
    );
    cancelAndExit('Cannot create a monorepo inside an existing monorepo', 1);
  }
}

async function resolveEntry(
  manifest: OrgManifest,
  entry: OrgTemplateEntry,
): Promise<OrgResolution> {
  if (isRelativePath(entry.template)) {
    const extracted = await ensureOrgPackageExtracted(manifest);
    const bundledLocalPath = resolveBundledPath(extracted, entry.template);
    const resolution: Extract<OrgResolution, { kind: 'bundled' }> = {
      kind: 'bundled',
      bundledLocalPath,
      entryName: entry.name,
      scope: manifest.scope,
    };
    if (entry.monorepo === true) {
      resolution.monorepo = true;
    }
    return resolution;
  }
  return { kind: 'replaced', templateName: entry.template };
}

/**
 * If `selectedTemplateName` points at an `@scope[/name]` org whose
 * `@scope/create` package publishes a `createConfig.templates` manifest, apply the
 * manifest rules (picker / direct lookup / escape hatch / bundled
 * extraction) and report the outcome.
 *
 * The caller — `packages/cli/src/create/bin.ts` — decides what to do next
 * based on the returned variant.
 */
export async function resolveOrgManifestForCreate(args: {
  templateName: string;
  isMonorepo: boolean;
  interactive: boolean;
}): Promise<OrgResolution> {
  const orgSpec = parseOrgScopedSpec(args.templateName);
  if (!orgSpec) {
    return { kind: 'passthrough' };
  }

  // Never silently skip the picker when the user explicitly typed `@org`.
  let manifest: OrgManifest | null;
  try {
    manifest = await readOrgManifest(orgSpec.scope, orgSpec.version);
  } catch (error) {
    const message =
      error instanceof OrgManifestSchemaError
        ? error.message
        : `Failed to read ${orgSpec.scope}/create manifest: ${errorMessage(error)}`;
    cancelAndExit(message, 1);
  }

  if (!manifest) {
    if (orgSpec.name !== undefined) {
      // `@org:name` is an explicit manifest lookup; no manifest → hard error.
      cancelAndExit(
        `No \`createConfig.templates\` manifest in ${orgSpec.scope}/create — \`@org:name\` requires one.`,
        1,
      );
    }
    // Scope-only input (`vp create @org`) strongly implies the user
    // expected the picker. Be explicit about why it didn't engage, so a
    // later `ERR_NO_BIN` from the package manager doesn't look mysterious.
    log.info(
      `No \`createConfig.templates\` manifest in ${orgSpec.scope}/create — running it as a normal package.`,
    );
    return { kind: 'passthrough' };
  }

  if (orgSpec.name === undefined) {
    if (!args.interactive) {
      printNonInteractiveTable(manifest, orgSpec, args.isMonorepo);
      process.exit(1);
    }
    const picked = await pickOrgTemplate(manifest, { isMonorepo: args.isMonorepo });
    if (picked === ORG_PICKER_BUILTIN_ESCAPE) {
      // Only the in-monorepo filter can empty the list today; the message
      // stays in sync if more context-specific filters are added here.
      if (args.isMonorepo && manifest.templates.every((t) => t.monorepo)) {
        log.info(
          `No templates from ${manifest.packageName} are applicable inside a monorepo — showing Vite+ built-in templates instead.`,
        );
      }
      return { kind: 'escape-hatch' };
    }
    rejectMonorepoEntryInsideMonorepo(picked.entry, args.isMonorepo);
    return resolveEntry(manifest, picked.entry);
  }

  const entry = manifest.templates.find((candidate) => candidate.name === orgSpec.name);
  if (!entry) {
    // `@scope:name` is an explicit manifest lookup — no ambiguous fall-through.
    const available = filterManifestForContext(manifest.templates, args.isMonorepo)
      .map((t) => t.name)
      .join(', ');
    cancelAndExit(
      `No template named "${orgSpec.name}" in ${manifest.packageName}. Available: ${available || '(none applicable in this context)'}.`,
      1,
    );
  }
  rejectMonorepoEntryInsideMonorepo(entry, args.isMonorepo);
  return resolveEntry(manifest, entry);
}

/**
 * Read the `create` config (`defaultTemplate` + validated `templates`) from
 * a workspace's `vite.config.ts` in a single config evaluation.
 *
 * By default, walks up from `startDir` via `findMonorepoRoot` (monorepo
 * markers only — `pnpm-workspace.yaml` or `workspaces` in `package.json`)
 * so monorepo invocations from any subdirectory still pick up
 * the root config. Pass `walkUp: false` to read `startDir` directly when the
 * caller already holds the exact workspace root.
 *
 * Best-effort for resolution: a missing or unresolvable config reads as
 * empty. A present-but-malformed `create.templates` still throws a
 * {@link CreateConfigSchemaError} so the misconfiguration surfaces.
 *
 * Pass `throwOnReadError: true` for read-modify-write callers (registration):
 * if a config file exists but cannot be evaluated, an empty read would let a
 * later write clobber the real `create` block, so the eval error is rethrown
 * instead of swallowed.
 */
export async function getConfiguredCreate(
  startDir: string,
  options?: { walkUp?: boolean; throwOnReadError?: boolean },
): Promise<{ defaultTemplate?: string; templates: Array<CreateTemplateEntry> }> {
  const projectRoot =
    options?.walkUp === false ? startDir : (findMonorepoRoot(startDir) ?? startDir);
  if (!hasViteConfig(projectRoot)) {
    return { templates: [] };
  }
  let create: { defaultTemplate?: unknown; templates?: unknown } | undefined;
  try {
    process.env.NODE_ENV = configNodeEnv();
    const loaded = await loadUserConfig({ cwd: projectRoot, fields: ['create'] });
    create = loaded?.config.create;
  } catch (error) {
    if (options?.throwOnReadError) {
      throw error;
    }
    // Unresolvable config → treat as no create config.
    return { templates: [] };
  }
  const defaultTemplate =
    typeof create?.defaultTemplate === 'string' && create.defaultTemplate.length > 0
      ? create.defaultTemplate
      : undefined;
  // Validation errors are intentionally NOT swallowed: a malformed
  // `create.templates` should be reported, not silently dropped.
  const templates = validateCreateTemplates(create?.templates);
  return defaultTemplate === undefined ? { templates } : { defaultTemplate, templates };
}

/**
 * Read `create.defaultTemplate` only. Best-effort for missing or unresolvable
 * configs (returns `undefined`), but a malformed `create.templates` still
 * rethrows its {@link CreateConfigSchemaError}: swallowing it here would
 * silently drop a valid `defaultTemplate` along with the diagnostic.
 */
export async function getConfiguredDefaultTemplate(startDir: string): Promise<string | undefined> {
  try {
    return (await getConfiguredCreate(startDir)).defaultTemplate;
  } catch (error) {
    if (error instanceof CreateConfigSchemaError) {
      throw error;
    }
    return undefined;
  }
}
