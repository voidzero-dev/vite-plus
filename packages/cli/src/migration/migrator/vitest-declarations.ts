import fs from 'node:fs';
import path from 'node:path';

import type { Node } from '@oxc-project/types';

import type { VitestTypeFile } from '../../../binding/index.js';
import { findVitestTypeFiles } from '../../../binding/index.js';
import { displayRelative } from '../../utils/path.ts';
import type { TypeScriptProject } from '../../utils/tsconfig.ts';
import { findVitestTypesConfig, readTypeScriptProjects } from '../../utils/tsconfig.ts';
import { memberName, propertyName } from '../ast-utils.ts';
import { collectInstallDependencyNames, findWorkspaceTsconfigFiles } from '../migrator.ts';
import { SourceEditor } from '../vitest-v5/ast.ts';
import type { DependencyBag } from './shared.ts';
import { findPackageDir, readPackageJsonIfExists } from './shared.ts';

/** The test globals whose types `declare module 'vitest'` can extend. */
const TEST_GLOBALS = new Set([
  'expect',
  'test',
  'it',
  'describe',
  'suite',
  'beforeEach',
  'afterEach',
  'aroundEach',
  'onTestFailed',
  'onTestFinished',
]);

/** These have no types that a declaration can extend. */
const SETUP_IMPORTS = new Set(['afterAll', 'beforeAll', 'vi', 'vitest']);

const EXPECT_SETUP = new Set([
  'addEqualityTesters',
  'addSnapshotSerializer',
  'extend',
  'getState',
  'setState',
]);

const TEST_API = /^(?:vitest|vite-plus\/test)(?:$|\/)/;

export interface VitestDeclarationPlan {
  /** Files whose `declare module 'vitest'` stays. */
  kept: Array<string>;
  /** The packages of these files. They need a direct `vitest`. */
  vitestPackages: Set<string>;
  /** Declarations that serve tests with `vitest` types and tests with `vite-plus/test` types. */
  warnings: Array<string>;
}

/**
 * Decide which `declare module 'vitest'` stay when the imports move to `vite-plus/test`.
 *
 * A package can have two copies of Vitest, and a declaration adds its types to one of them. So
 * it must stay while a test that can see it still takes its types from `vitest`: through the
 * `vitest/globals` types, or through an import that the rewriter keeps.
 */
export function planVitestDeclarations(
  rootDir: string,
  {
    importRuleConfig,
    projectPaths = [],
    preserveNuxtVitestImports = true,
  }: {
    importRuleConfig?: string;
    projectPaths?: Array<string>;
    preserveNuxtVitestImports?: boolean;
  } = {},
): VitestDeclarationPlan {
  const plan: VitestDeclarationPlan = { kept: [], vitestPackages: new Set(), warnings: [] };
  const files = findVitestTypeFiles(
    rootDir,
    preserveNuxtVitestImports,
    importRuleConfig,
    projectPaths.length > 0 ? projectPaths : undefined,
  );
  if (files.length === 0) {
    return plan;
  }

  const projects = readTypeScriptProjects(findWorkspaceTsconfigFiles(rootDir, projectPaths));
  const vitestProjects = new Set(
    projects.filter((project) => findVitestTypesConfig(project.tsconfigPath)),
  );
  const packageDirOf = memoize((dir: string) => findPackageDir(dir));
  const manifestOf = memoize((dir: string): (DependencyBag & { name?: string }) | undefined =>
    readPackageJsonIfExists(path.join(dir, 'package.json')),
  );
  const dependenciesOf = memoize((dir: string) => collectInstallDependencyNames(manifestOf(dir)));
  /**
   * A config without `include` covers everything below it, also packages with their own config.
   * It counts only for the packages that have no other config.
   */
  const projectsOf = (file: string, packageDir: string): ReadonlyArray<TypeScriptProject> => {
    const covering = projects.filter((project) => project.covers(file));
    const own = covering.filter(
      ({ hasLists, tsconfigPath }) =>
        hasLists || packageDirOf(path.dirname(tsconfigPath)) === packageDir,
    );
    return own.length > 0 ? own : covering;
  };
  const sources = files.map((file) => {
    const packageDir = packageDirOf(path.dirname(file.path));
    const ownProjects = projectsOf(file.path, packageDir);
    const loadsTypes = ownProjects.some((project) => vitestProjects.has(project));
    const imports = file.imports.some((name) => /^vitest(?:$|\/(?!config$))/.test(name));
    const globals = file.mayUseGlobals && loadsTypes;
    return Object.assign(file, {
      packageDir,
      projects: ownProjects,
      loadsTypes,
      usesVitest: { imports, globals },
    });
  });
  type Source = (typeof sources)[number];
  const vitestSources = sources.filter(
    ({ usesVitest }) => usesVitest.imports || usesVitest.globals,
  );
  const usesVitestTypes = memoize((source: Source) => usesTestTypes(source, source.usesVitest));
  const usesMovedTypes = memoize((source: Source) =>
    usesTestTypes(source, { imports: true, globals: false }),
  );

  const declaring = sources.filter((source) => source.declarations.length > 0);
  const declaringPackages = new Set(declaring.map((source) => source.packageDir));
  for (const source of declaring) {
    const { path: file, declarations, packageDir } = source;
    const packageName = manifestOf(packageDir)?.name;
    const seesDeclaration = (user: Source) =>
      user.packageDir === packageDir ||
      user.packageDir.startsWith(packageDir + path.sep) ||
      (packageName !== undefined && dependenciesOf(user.packageDir).has(packageName)) ||
      // One project can cover many packages. The tests of a package use its own declarations.
      (!declaringPackages.has(user.packageDir) &&
        user.projects.some((project) => source.projects.includes(project)));
    const targets = declarations.map((name) => name.replace('vitest', 'vite-plus/test'));
    const vitestUser = vitestSources.find((user) => seesDeclaration(user) && usesVitestTypes(user));
    const movedUser = sources.find(
      (user) =>
        user.imports.some((name) => targets.includes(name)) &&
        seesDeclaration(user) &&
        usesMovedTypes(user),
    );
    const loadsTypes =
      source.loadsTypes ||
      [...vitestProjects].some(
        ({ tsconfigPath }) => packageDirOf(path.dirname(tsconfigPath)) === packageDir,
      );
    // Without a known user, the types that the project loads decide.
    const isKept = vitestUser !== undefined || (movedUser === undefined && loadsTypes);
    if (isKept) {
      plan.kept.push(file);
      plan.vitestPackages.add(packageDir);
    }
    if (vitestUser && movedUser) {
      const [declaration, kept, moved] = [file, vitestUser.path, movedUser.path].map((name) =>
        displayRelative(name),
      );
      plan.warnings.push(
        `${declaration}: \`declare module '${declarations[0]}'\` stays for the \`vitest\` types in ${kept}, but ${moved} uses \`${targets[0]}\`. With two copies of Vitest, only one of them gets these types. Use the same entry in both files, or declare the types for both modules.`,
      );
    }
  }
  return plan;
}

/**
 * Whether a file uses functions or types that a declaration can extend. A setup file often only
 * registers matchers and hooks, so the copy of Vitest that it uses does not matter.
 */
function usesTestTypes(
  { path: file, declarations }: VitestTypeFile,
  { imports, globals }: { imports: boolean; globals: boolean },
): boolean {
  let editor: SourceEditor;
  try {
    editor = new SourceEditor(file, fs.readFileSync(file, 'utf8'));
  } catch {
    // The rewriter found a reference in the file, such as a component.
    return true;
  }
  // The types that a declaration imports are part of it.
  const isSetup = (name: string, node: Node) =>
    TEST_GLOBALS.has(name) ? isSetupCall(editor, name, node) : declarations.length > 0;
  let isUser = false;
  let rest = editor.source;
  editor.visit({
    ImportDeclaration(node) {
      if (!TEST_API.test(node.source.value)) {
        return;
      }
      rest = rest.replace(editor.text(node), '');
      for (const specifier of node.specifiers) {
        const name =
          specifier.type === 'ImportSpecifier' ? propertyName(specifier.imported) : undefined;
        const references = editor.binding(specifier.local)?.references ?? [];
        isUser ||=
          imports &&
          !SETUP_IMPORTS.has(name ?? '') &&
          !references.every((reference) => isSetup(name ?? '', reference));
      }
    },
    TSModuleDeclaration(node) {
      rest = rest.replace(editor.text(node.id), '');
    },
    CallExpression(node) {
      isUser ||= globals && callsTestGlobal(editor, node.callee);
    },
    TaggedTemplateExpression(node) {
      isUser ||= globals && callsTestGlobal(editor, node.tag);
    },
  });
  // Other references are for example `import('vitest')` and `export * from 'vitest'`.
  return isUser || (imports && /['"`](?:vitest|vite-plus\/test)(?:\/[^'"`]*)?['"`]/.test(rest));
}

function callsTestGlobal(editor: SourceEditor, callee: Node): boolean {
  let node = callee;
  while (node.type === 'MemberExpression' || node.type === 'CallExpression') {
    node = node.type === 'MemberExpression' ? node.object : node.callee;
  }
  return (
    node.type === 'Identifier' &&
    TEST_GLOBALS.has(node.name) &&
    !editor.binding(node) &&
    !isSetupCall(editor, node.name, node)
  );
}

/** `expect.extend(matchers)`, or a hook that does not take the test context. */
function isSetupCall(editor: SourceEditor, name: string, node: Node): boolean {
  const parent = editor.parent(node);
  if (name === 'expect') {
    return parent?.type === 'MemberExpression' && EXPECT_SETUP.has(memberName(parent) ?? '');
  }
  if ((name !== 'beforeEach' && name !== 'afterEach') || parent?.type !== 'CallExpression') {
    return false;
  }
  const [callback] = parent.arguments;
  return !(callback && 'params' in callback && callback.params.length > 0);
}

function memoize<Key, Value>(read: (key: Key) => Value): (key: Key) => Value {
  const results = new Map<Key, { value: Value }>();
  return (key) => {
    const result = results.get(key) ?? { value: read(key) };
    results.set(key, result);
    return result.value;
  };
}
