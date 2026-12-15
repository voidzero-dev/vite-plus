import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { WorkspaceInfo, WorkspaceInfoOptional } from '../../types/index.ts';
import type { JsonObject } from '../../utils/json-value.ts';
import {
  AmbiguousBinError,
  discoverTemplate,
  expandCreateShorthand,
  getDegitSource,
  inferParentDir,
  inferRemoteRepoName,
  localTemplateInfo,
  resolveLocalBinPath,
} from '../discovery.ts';
import { makeWorkspaceInfo } from './workspace-fixture.ts';

// The local-package branch only engages for a resolved create.templates entry.
function discoverLocal(workspaceInfo: WorkspaceInfo) {
  return discoverTemplate('my-template', [], workspaceInfo, undefined, undefined, undefined, true);
}

describe('discoverTemplate', () => {
  let rootDir: string;

  afterEach(() => {
    if (rootDir) {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  function createWorkspaceWithPackage(packageJson: JsonObject): WorkspaceInfo {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-discovery-spec-'));
    const packageDir = path.join(rootDir, 'tools/my-template');
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(path.join(packageDir, 'package.json'), JSON.stringify(packageJson));
    return makeWorkspaceInfo(rootDir, {
      isMonorepo: true,
      monorepoScope: '',
      workspacePatterns: ['tools/*'],
      parentDirs: ['tools'],
      packages: [{ name: 'my-template', path: 'tools/my-template' }],
    });
  }

  it('runs a local bingo template through its bin entry', () => {
    const workspaceInfo = createWorkspaceWithPackage({
      name: 'my-template',
      dependencies: { bingo: '^0.9.3' },
      bin: './bin/index.ts',
    });

    const templateInfo = discoverLocal(workspaceInfo);
    expect(templateInfo.command).toBe('node');
    expect(templateInfo.type).toBe('bingo');
    expect(templateInfo.args).toContain('--skip-requests');
    expect(templateInfo.envs.VP_CREATE_INTERACTIVE).toBe('1');
    const nonInteractive = discoverTemplate(
      'my-template',
      [],
      workspaceInfo,
      false,
      undefined,
      undefined,
      true,
    );
    expect(nonInteractive.envs.VP_CREATE_INTERACTIVE).toBe('0');
  });

  it('passes the Bingo mode explicitly', () => {
    const workspaceInfo = createWorkspaceWithPackage({
      name: 'my-template',
      dependencies: { bingo: '^0.9.3' },
      bin: './bin/index.ts',
    });
    const discover = (interactive: boolean, mode?: 'setup' | 'transition') =>
      localTemplateInfo(
        'my-template',
        path.join(rootDir, 'tools/my-template'),
        [],
        workspaceInfo,
        interactive,
        mode,
      ).args.slice(1);

    // Bingo's CLI switches to transition mode in a directory that contains
    // `.git` unless the mode is set.
    expect(discover(true)).toEqual(['--skip-requests', '--mode', 'setup']);
    // Starters scaffolded before transition support reject `--mode` on their
    // non-interactive path, which always runs setup.
    expect(discover(false)).toEqual(['--skip-requests']);
    expect(discover(true, 'transition')).toEqual(['--skip-requests', '--mode', 'transition']);
    expect(discover(false, 'transition')).toEqual(['--skip-requests', '--mode', 'transition']);
  });

  it('rejects a forwarded --mode transition in setup mode', () => {
    const workspaceInfo = createWorkspaceWithPackage({
      name: 'my-template',
      dependencies: { bingo: '^0.9.3' },
      bin: './bin/index.ts',
    });
    const discover = (templateArgs: Array<string>, interactive: boolean) =>
      discoverTemplate(
        'my-template',
        templateArgs,
        workspaceInfo,
        interactive,
        undefined,
        undefined,
        true,
      );

    // The starter would update an existing directory without the git checks
    // and the review of `vp create --transition`.
    for (const interactive of [true, false]) {
      expect(() => discover(['--mode', 'transition', '--directory', 'demo'], interactive)).toThrow(
        /vp create my-template --transition/,
      );
      expect(() => discover(['--mode=transition'], interactive)).toThrow(/--transition/);
    }
    expect(discover(['--mode', 'setup'], false).args).toContain('--mode');
  });

  it('runs a local template referenced by a relative path', () => {
    const workspaceInfo = createWorkspaceWithPackage({
      name: 'my-template',
      dependencies: { bingo: '^0.9.3' },
      bin: './bin/index.ts',
    });

    const templateInfo = discoverTemplate(
      './tools/my-template',
      [],
      workspaceInfo,
      undefined,
      undefined,
      undefined,
      true,
    );
    expect(templateInfo.command).toBe('node');
    expect(templateInfo.type).toBe('bingo');
    expect(templateInfo.args[0]).toMatch(/tools[/\\]my-template[/\\]bin[/\\]index\.ts$/);
  });

  it('rejects a relative-path template with no package.json', () => {
    const workspaceInfo = createWorkspaceWithPackage({ name: 'my-template' });
    expect(() =>
      discoverTemplate('./tools/missing', [], workspaceInfo, undefined, undefined, undefined, true),
    ).toThrow(/no package\.json|has no "bin" entry/);
  });

  it('does not treat a bare workspace package as a template without the flag', () => {
    const workspaceInfo = createWorkspaceWithPackage({
      name: 'my-template',
      dependencies: { bingo: '^0.9.3' },
      bin: './bin/index.ts',
    });

    // Without the localTemplate flag, a workspace package name is not a template;
    // it expands to the `create-my-template` npm package instead.
    const templateInfo = discoverTemplate('my-template', [], workspaceInfo);
    expect(templateInfo.command).toBe('create-my-template');
  });

  it('rejects a declared by-name template that matches no workspace package', () => {
    const workspaceInfo = createWorkspaceWithPackage({
      name: 'my-template',
      bin: './bin/index.ts',
    });

    // A stale/typo'd `create.templates` entry must error instead of falling
    // through to a same-named npm package.
    expect(() =>
      discoverTemplate('my-renamed', [], workspaceInfo, undefined, undefined, true, true),
    ).toThrow(/does not match any workspace package/);
  });

  it('rejects a declared local template without a bin entry', () => {
    const workspaceInfo = createWorkspaceWithPackage({ name: 'my-template' });

    // Must not fall through to the `create-my-template` npm package
    expect(() => discoverLocal(workspaceInfo)).toThrow(/has no "bin" entry/);
  });

  it('uses a single-entry object bin', () => {
    const workspaceInfo = createWorkspaceWithPackage({
      name: 'my-template',
      bin: { whatever: './bin/cli.ts' },
    });

    expect(discoverLocal(workspaceInfo).args[0]).toMatch(
      /tools[/\\]my-template[/\\]bin[/\\]cli\.ts$/,
    );
  });

  it('prefers the bin entry named after the package for multi-bin packages', () => {
    const workspaceInfo = createWorkspaceWithPackage({
      name: 'my-template',
      bin: { other: './bin/other.ts', 'my-template': './bin/index.ts' },
    });

    expect(discoverLocal(workspaceInfo).args[0]).toMatch(
      /tools[/\\]my-template[/\\]bin[/\\]index\.ts$/,
    );
  });

  it('rejects an ambiguous multi-bin package with no entry named after it', () => {
    const workspaceInfo = createWorkspaceWithPackage({
      name: 'my-template',
      bin: { one: './bin/one.ts', two: './bin/two.ts' },
    });

    expect(() => discoverLocal(workspaceInfo)).toThrow(/multiple "bin" entries/);
  });
});

// inferParentDir only reads parentDirs and packages off the workspace.
function inferParentDirWorkspace(
  parentDirs: Array<string>,
  packages: WorkspaceInfoOptional['packages'] = [],
): WorkspaceInfoOptional {
  return makeWorkspaceInfo('/workspace', { parentDirs, packages });
}

describe('resolveLocalBinPath', () => {
  const dir = path.join(os.tmpdir(), 'gen');

  it('picks the only bin, or the bin named after the package', () => {
    expect(resolveLocalBinPath(dir, '@acme/gen', { 'acme-setup': 'bin/setup.js' })).toBe(
      path.join(dir, 'bin/setup.js'),
    );
    expect(
      resolveLocalBinPath(dir, '@acme/gen', { 'acme-setup': 'bin/setup.js', gen: 'bin/gen.js' }),
    ).toBe(path.join(dir, 'bin/gen.js'));
  });

  it('throws an AmbiguousBinError for several bins without the package name', () => {
    let error: unknown;
    try {
      resolveLocalBinPath(dir, '@acme/gen', { 'acme-setup': 'a.js', 'acme-migrate': 'b.js' });
    } catch (error_) {
      error = error_;
    }
    expect(error).toBeInstanceOf(AmbiguousBinError);
    expect(error).toMatchObject({ binNames: ['acme-setup', 'acme-migrate'] });
  });
});

describe('inferParentDir', () => {
  it('places a local generator next to itself, not in the apps parent', () => {
    const ws = inferParentDirWorkspace(
      ['apps', 'packages', 'tools'],
      [{ name: 'my-generator', path: 'tools/my-generator' }],
    );
    // Must NOT fall back to the default `apps` rule for a local generator;
    // output is co-located with the matched workspace package.
    expect(inferParentDir('my-generator', ws, true)).toBe('tools');
  });

  it('co-locates a relative-path template next to its directory', () => {
    const ws = inferParentDirWorkspace(['apps', 'packages', 'tools']);
    expect(inferParentDir('./tools/my-generator', ws, true)).toBe('tools');
  });

  it('co-locates under a nested (multi-segment) parent directory', () => {
    const ws = inferParentDirWorkspace(['apps', 'tools/generators']);
    expect(inferParentDir('./tools/generators/my-gen', ws, true)).toBe('tools/generators');
  });

  it('falls back to the app rule when the name is not a local package', () => {
    const ws = inferParentDirWorkspace(['apps', 'packages', 'tools']);
    expect(inferParentDir('vite', ws, true)).toBe('apps');
  });

  it('ignores a colliding workspace package when the template is not local', () => {
    // `vp create vue` running the npm `create-vue` template must use the app
    // rule even when an unrelated workspace package is also named `vue`.
    const ws = inferParentDirWorkspace(
      ['apps', 'packages', 'tools'],
      [{ name: 'vue', path: 'tools/vue' }],
    );
    expect(inferParentDir('vue', ws)).toBe('apps');
  });
});

describe('expandCreateShorthand', () => {
  it('should expand unscoped names to create-* packages', () => {
    expect(expandCreateShorthand('vite')).toBe('create-vite');
    expect(expandCreateShorthand('next-app')).toBe('create-next-app');
    expect(expandCreateShorthand('nuxt')).toBe('create-nuxt');
    expect(expandCreateShorthand('vue')).toBe('create-vue');
  });

  it('should expand unscoped names with version', () => {
    expect(expandCreateShorthand('vite@latest')).toBe('create-vite@latest');
    expect(expandCreateShorthand('vite@5.0.0')).toBe('create-vite@5.0.0');
  });

  it('should expand scoped names to @scope/create-* packages', () => {
    expect(expandCreateShorthand('@tanstack/start')).toBe('@tanstack/cli');
    expect(expandCreateShorthand('@my-org/app')).toBe('@my-org/create-app');
  });

  it('should expand scoped names with version', () => {
    expect(expandCreateShorthand('@tanstack/start@latest')).toBe('@tanstack/cli@latest');
    expect(expandCreateShorthand('@tanstack/start@1.0.0')).toBe('@tanstack/cli@1.0.0');
  });

  it('should not expand names already starting with create-', () => {
    expect(expandCreateShorthand('create-vite')).toBe('create-vite');
    expect(expandCreateShorthand('create-vite@latest')).toBe('create-vite@latest');
    expect(expandCreateShorthand('create-next-app')).toBe('create-next-app');
    expect(expandCreateShorthand('@tanstack/create-start')).toBe('@tanstack/create-start');
    expect(expandCreateShorthand('@tanstack/create-start@latest')).toBe(
      '@tanstack/create-start@latest',
    );
  });

  it('should not expand builtin templates (vite:*)', () => {
    expect(expandCreateShorthand('vite:monorepo')).toBe('vite:monorepo');
    expect(expandCreateShorthand('vite:application')).toBe('vite:application');
    expect(expandCreateShorthand('vite:library')).toBe('vite:library');
    expect(expandCreateShorthand('vite:generator')).toBe('vite:generator');
  });

  it('should not expand GitHub URLs', () => {
    expect(expandCreateShorthand('github:user/repo')).toBe('github:user/repo');
    expect(expandCreateShorthand('https://github.com/user/repo')).toBe(
      'https://github.com/user/repo',
    );
  });

  it('should not expand local paths', () => {
    expect(expandCreateShorthand('./local-template')).toBe('./local-template');
    expect(expandCreateShorthand('../parent-template')).toBe('../parent-template');
    expect(expandCreateShorthand('/absolute/path')).toBe('/absolute/path');
  });

  it('should expand scope-only input to @scope/create', () => {
    expect(expandCreateShorthand('@scope')).toBe('@scope/create');
    expect(expandCreateShorthand('@scope@latest')).toBe('@scope/create@latest');
    expect(expandCreateShorthand('@scope@1.2.3')).toBe('@scope/create@1.2.3');
  });

  it('should handle special cases where default convention does not apply', () => {
    expect(expandCreateShorthand('nitro')).toBe('create-nitro-app');
    expect(expandCreateShorthand('nitro@latest')).toBe('create-nitro-app@latest');
    expect(expandCreateShorthand('svelte')).toBe('sv');
    expect(expandCreateShorthand('svelte@latest')).toBe('sv@latest');
  });
});

function standaloneWorkspace(): WorkspaceInfo {
  const workspace = makeWorkspaceInfo('/tmp/workspace', { isMonorepo: false });
  workspace.downloadPackageManager.binPrefix = '/tmp/bin';
  workspace.downloadPackageManager.version = '10.0.0';
  return workspace;
}

describe('remote repository templates', () => {
  it('should parse GitHub shorthand URLs', () => {
    expect(getDegitSource('github:user/repo')).toBe('user/repo');
  });

  it('should parse GitHub https URLs', () => {
    expect(getDegitSource('https://github.com/user/repo')).toBe('user/repo');
    expect(getDegitSource('https://github.com/user/repo.git')).toBe('user/repo');
    expect(getDegitSource('https://github.com/user/repo#v2.0.0')).toBe('user/repo#v2.0.0');
    expect(getDegitSource('https://github.com/user/repo.git#feat/auth')).toBe(
      'user/repo#feat/auth',
    );
  });

  it('should infer the repository name from GitHub templates', () => {
    expect(inferRemoteRepoName('github:nkzw-tech/fate-template')).toBe('fate-template');
    expect(inferRemoteRepoName('https://github.com/nkzw-tech/fate-template')).toBe('fate-template');
    expect(inferRemoteRepoName('github:nkzw-tech/fate-template#v2.0.0')).toBe('fate-template');
    expect(inferRemoteRepoName('github:nkzw-tech/fate-template#feat/auth')).toBe('fate-template');
    expect(inferRemoteRepoName('github:sxzz/tsdown-templates/vite-plus#main')).toBe('vite-plus');
    expect(inferRemoteRepoName('https://github.com/nkzw-tech/fate-template.git#feat/auth')).toBe(
      'fate-template',
    );
  });

  it('should resolve GitHub templates to degit without reusing the original URL as destination', () => {
    const template = discoverTemplate(
      'https://github.com/nkzw-tech/fate-template',
      ['my-app'],
      standaloneWorkspace(),
    );

    expect(template.command).toBe('degit');
    expect(template.args).toEqual(['nkzw-tech/fate-template', 'my-app']);
  });

  it.each([
    ['https://github.com/github/gitignore/tree/main', 'gitignore'],
    ['https://github.com/github/gitignore/tree/main/Global', 'Global'],
    ['https://github.com/user/repo/tree/v1/templates/web', 'web'],
    ['gitlab:group/repo', 'repo'],
    ['https://gitlab.com/group/subgroup/repo.git#feat/auth', 'repo'],
    ['https://gitlab.com/group/subgroup/repo#main', 'repo'],
    ['https://gitlab.com/group/subgroup/repo/-/tree/main?ref_type=heads', 'repo'],
    ['https://gitlab.com/group/subgroup/repo/-/tree/main/templates/web', 'web'],
    ['gitlab:group/subgroup/repo/templates/web#main', 'web'],
  ])('should pass %s unchanged to degit and default to %s', (source, directory) => {
    const template = discoverTemplate(source, ['my-app'], standaloneWorkspace());
    expect(template.command).toBe('degit');
    expect(template.args).toEqual([source, 'my-app']);
    expect(inferRemoteRepoName(source)).toBe(directory);
  });

  it.each([
    ['github.com/github/gitignore/tree/main/Global', 'Global'],
    ['gitlab.com/group/subgroup/repo', 'repo'],
  ])('should add HTTPS to %s and default to %s', (source, directory) => {
    expect(getDegitSource(source)).toBe(`https://${source}`);
    expect(inferRemoteRepoName(source)).toBe(directory);
  });

  it.each(['https://git.example.com/group/repo', 'gitlab://git.example.com/group/repo'])(
    'should skip unsupported remote source %s',
    (source) => {
      expect(getDegitSource(source)).toBeNull();
    },
  );

  it('should keep manifest-resolved specifiers literal when skipShorthand=true', () => {
    const workspace = standaloneWorkspace();

    // A manifest entry like `{ template: '@your-org/template-web' }` must
    // NOT be rewritten into `@your-org/create-template-web` by the create
    // shorthand expander — the manifest author already gave the exact
    // npm package name they want.
    const fromManifest = discoverTemplate(
      '@your-org/template-web',
      [],
      workspace,
      false,
      undefined,
      true,
    );
    expect(fromManifest.command).toBe('@your-org/template-web');

    // But without the flag, the existing shorthand rules still apply.
    const withoutFlag = discoverTemplate('@your-org/template-web', [], workspace);
    expect(withoutFlag.command).toBe('@your-org/create-template-web');
  });
});
