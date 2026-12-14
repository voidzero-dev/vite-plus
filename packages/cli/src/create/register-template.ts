import fs from 'node:fs';
import path from 'node:path';

import { log } from '@voidzero-dev/vite-plus-prompts';

import { appendCreateTemplate } from '../../binding/index.js';
import { findViteConfig } from '../resolve-vite-config.ts';
import { VITE_PLUS_NAME } from '../utils/constants.ts';
import { displayRelative } from '../utils/path.ts';
import type { CreateTemplateEntry } from './org-manifest.ts';
import { getConfiguredCreate } from './org-resolve.ts';

/**
 * Register a local template into `create.templates` in a monorepo's root
 * `vite.config.ts`. Used after `vp create vite:generator` scaffolds a
 * generator so the generated template shows up in this workspace's
 * `vp create` picker.
 *
 * Behavior:
 * - Reads the existing `create` config from the workspace root's `vite.config.*`.
 * - If an entry with the same `name` already exists → no-op (idempotent),
 *   warning when it points at a different `template` so a stale entry does
 *   not silently shadow the new generator.
 * - Otherwise appends `entry` to `create.templates`, preserving any sibling
 *   `create.defaultTemplate` and any existing entries, and writes back.
 * - If there is no `vite.config.*` yet, or no `create` block, it is created.
 *
 * Returns the absolute path of the config file written, so the caller can fold
 * it into its own formatting pass. Returns `undefined` for the idempotent no-op.
 */
export async function registerLocalTemplate(
  workspaceRoot: string,
  entry: CreateTemplateEntry,
  silent = false,
): Promise<string | undefined> {
  const configPath = findViteConfig(workspaceRoot);

  // Check for name collisions in the evaluated config, including imported templates.
  const existing = await getConfiguredCreate(workspaceRoot, {
    walkUp: false,
    throwOnReadError: true,
  });

  // Idempotent: an entry with the same name is left untouched.
  const existingEntry = existing.templates.find((t) => t.name === entry.name);
  if (existingEntry) {
    if (existingEntry.template !== entry.template) {
      log.warn(
        `create.templates already has an entry named '${entry.name}' pointing at '${existingEntry.template}'; left unchanged.\n` +
          `Update it by hand if it should run '${entry.template}' instead.`,
      );
    }
    return undefined;
  }

  const targetPath = configPath ?? ensureViteConfig(workspaceRoot, silent);
  const source = fs.readFileSync(targetPath, 'utf8');
  const result = appendCreateTemplate(source, JSON.stringify(entry));
  if (!result.updated) {
    throw new Error(
      `could not safely append to create.templates in ${displayRelative(targetPath)}`,
    );
  }
  fs.writeFileSync(targetPath, result.content);
  return targetPath;
}

/**
 * Create a minimal `vite.config.ts` (matching the migrator's
 * `ensureViteConfig` shape) and return its absolute path.
 */
function ensureViteConfig(workspaceRoot: string, silent: boolean): string {
  const configPath = path.join(workspaceRoot, 'vite.config.ts');
  fs.writeFileSync(
    configPath,
    `import { defineConfig } from '${VITE_PLUS_NAME}';\n\nexport default defineConfig({});\n`,
  );
  if (!silent) {
    log.success(`✔ Created vite.config.ts in ${displayRelative(configPath)}`);
  }
  return configPath;
}
