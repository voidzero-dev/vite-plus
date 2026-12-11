import { log as promptLog } from '@voidzero-dev/vite-plus-prompts';

import type { WorkspaceInfo } from '../../types/index.ts';
import { displayRelative } from '../../utils/path.ts';
import {
  findReferencedTsconfigFiles,
  findTsconfigFiles,
  hasTypesToRewriteInTsconfig,
  removeDeprecatedTsconfigFalseOption,
  rewriteTypesInTsconfig,
} from '../../utils/tsconfig.ts';
import type { MigrationReport } from '../report.ts';
import { packageDeclaresRuntimeDependency, warnMigration } from './shared.ts';

// A package that declares tsdown at runtime keeps its tsdown imports, so its
// tsconfig keeps the `tsdown/client` types too.
function keepsTsdown(projectPath: string): boolean {
  return packageDeclaresRuntimeDependency(projectPath, 'tsdown');
}

type TsconfigWorkspace = Partial<Pick<WorkspaceInfo, 'packages' | 'workspacePatterns'>>;

function findTypeConfigs(projectPath: string, workspace?: TsconfigWorkspace): Array<string> {
  // A standalone pnpm project can have a workspace file just for catalogs or overrides.
  if (
    workspace &&
    !workspace.packages?.some((pkg) => pkg.path !== '.') &&
    !workspace.workspacePatterns?.some((pattern) => pattern !== '.')
  ) {
    return findReferencedTsconfigFiles(projectPath);
  }
  return findTsconfigFiles(projectPath);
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
  workspace?: TsconfigWorkspace,
): boolean {
  let changed = false;
  const keepTsdown = keepsTsdown(projectPath);
  const files = findTypeConfigs(projectPath, workspace);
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

export function hasTsconfigTypesToRewrite(
  projectPath: string,
  workspace?: TsconfigWorkspace,
): boolean {
  const keepTsdown = keepsTsdown(projectPath);
  return findTypeConfigs(projectPath, workspace).some((filePath) =>
    hasTypesToRewriteInTsconfig(filePath, keepTsdown),
  );
}
