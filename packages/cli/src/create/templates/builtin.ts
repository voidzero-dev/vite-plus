import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

import type { WorkspaceInfo } from '../../types/index.ts';
import type { ExecutionWithProjectDir } from '../command.ts';
import { discoverTemplate } from '../discovery.ts';
import { ensureGitignoreFolder, setPackageName } from '../utils.ts';
import { executeGeneratorScaffold } from './generator.ts';
import { removeNestedLibraryToolConfig } from './monorepo.ts';
import { runRemoteTemplateCommand } from './remote.ts';
import type { BuiltinTemplateInfo } from './types.ts';
import { BuiltinTemplate, LibraryTemplateRepo } from './types.ts';

export async function executeBuiltinTemplate(
  workspaceInfo: WorkspaceInfo,
  templateInfo: BuiltinTemplateInfo,
  options?: { silent?: boolean },
): Promise<ExecutionWithProjectDir> {
  assert(templateInfo.targetDir, 'targetDir is required');
  assert(templateInfo.packageName, 'packageName is required');

  if (templateInfo.command === BuiltinTemplate.generator) {
    return await executeGeneratorScaffold(workspaceInfo, templateInfo, options);
  }

  if (templateInfo.command === BuiltinTemplate.application) {
    templateInfo.command = 'create-vite@latest';
    if (!templateInfo.interactive) {
      templateInfo.args.push('--no-interactive');
    }
    templateInfo.args.unshift(templateInfo.targetDir);
  } else if (templateInfo.command === BuiltinTemplate.library) {
    // Use degit to download the template directly from GitHub
    const libraryTemplateInfo = discoverTemplate(
      LibraryTemplateRepo,
      [templateInfo.targetDir],
      workspaceInfo,
    );
    const result = await runRemoteTemplateCommand(
      workspaceInfo,
      workspaceInfo.rootDir,
      libraryTemplateInfo,
      false,
      options?.silent ?? false,
    );
    if (result.exitCode !== 0) {
      return { exitCode: result.exitCode };
    }
    const fullPath = path.join(workspaceInfo.rootDir, templateInfo.targetDir);
    setPackageName(fullPath, templateInfo.packageName);
    ensureGitignoreFolder(fullPath, 'coverage');
    if (workspaceInfo.isMonorepo) {
      removeNestedLibraryToolConfig(fullPath);
    }
    return { ...result, projectDir: templateInfo.targetDir };
  }

  // Handle remote/external templates with fspy monitoring
  const result = await runRemoteTemplateCommand(
    workspaceInfo,
    workspaceInfo.rootDir,
    templateInfo,
    false,
    options?.silent ?? false,
  );
  if (result.exitCode !== 0) {
    return { exitCode: result.exitCode };
  }
  const fullPath = path.join(workspaceInfo.rootDir, templateInfo.targetDir);
  // create-vite also exits with 0 when the user cancels a prompt.
  if (!fs.existsSync(path.join(fullPath, 'package.json'))) {
    return { exitCode: 0 };
  }
  // set package name in the project directory
  setPackageName(fullPath, templateInfo.packageName);
  ensureGitignoreFolder(fullPath, 'coverage');

  return {
    ...result,
    projectDir: templateInfo.targetDir,
  };
}
