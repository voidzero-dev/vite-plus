import path from 'node:path';

import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';

import { displayRelative } from '../../utils/path.ts';
import {
  findTsconfigFiles,
  hasTypesToRewriteInTsconfig,
  removeDeprecatedTsconfigFalseOption,
  rewriteTypesInTsconfig,
} from '../../utils/tsconfig.ts';
import type { MigrationReport } from '../report.ts';
import { declaresRuntimeDependency, readPackageJsonIfExists, warnMigration } from './shared.ts';

// A package that declares tsdown at runtime keeps its tsdown imports, so its
// tsconfig keeps the `tsdown/client` types too.
function keepsTsdown(projectPath: string): boolean {
  const pkg = readPackageJsonIfExists(path.join(projectPath, 'package.json'));
  return !!pkg && declaresRuntimeDependency(pkg, 'tsdown');
}

export function cleanupDeprecatedTsconfigOptions(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
): void {
  const deprecatedOptions = ['esModuleInterop', 'allowSyntheticDefaultImports'];
  const files = findTsconfigFiles(projectPath);
  for (const filePath of files) {
    for (const name of deprecatedOptions) {
      if (removeDeprecatedTsconfigFalseOption(filePath, name)) {
        if (report) {
          report.removedConfigCount++;
        }
        if (!silent) {
          promptLog.success(`✔ Removed ${name}: false from ${displayRelative(filePath)}`);
        }
        warnMigration(
          `Removed \`"${name}": false\` from ${displayRelative(filePath)} — this option has been deprecated. See https://github.com/microsoft/TypeScript/issues/62529`,
          report,
        );
      }
    }
  }
}

export function rewriteTsconfigTypes(
  projectPath: string,
  silent = false,
  report?: MigrationReport,
): boolean {
  let changed = false;
  const keepTsdown = keepsTsdown(projectPath);
  const files = findTsconfigFiles(projectPath);
  for (const filePath of files) {
    if (rewriteTypesInTsconfig(filePath, keepTsdown)) {
      changed = true;
      if (report) {
        report.removedConfigCount++;
      }
      if (!silent) {
        promptLog.success(`✔ Rewrote types in ${displayRelative(filePath)}`);
      }
    }
  }
  return changed;
}

export function hasTsconfigTypesToRewrite(projectPath: string): boolean {
  const keepTsdown = keepsTsdown(projectPath);
  return findTsconfigFiles(projectPath).some((filePath) =>
    hasTypesToRewriteInTsconfig(filePath, keepTsdown),
  );
}
