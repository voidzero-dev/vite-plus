import fs from 'node:fs';
import path from 'node:path';

import type { JsonValue } from '../../utils/json-value.ts';
import { displayRelative } from '../../utils/path.ts';
import { collectInstallDependencyNames, sourceTreeMatches, stripComments } from '../migrator.ts';
import type { MigrationReport } from '../report.ts';
import type { DependencyBag } from './shared.ts';
import { CODE_EXTENSIONS, readPackageJsonIfExists, warnMigration } from './shared.ts';

type Manifest = DependencyBag & {
  scripts?: Record<string, string>;
  'lint-staged'?: JsonValue;
};

const REPLACEMENTS = {
  oxlint: 'vp lint',
  eslint: 'vp lint',
  oxfmt: 'vp fmt',
  prettier: 'vp fmt',
  tsdown: 'vp pack',
  tsup: 'vp pack',
  vitest: 'vp test',
};
const SCAN_OPTIONS = {
  extensions: new Set([...CODE_EXTENSIONS, '.yml', '.yaml', '.sh']),
  includeExtensionless: true,
  includePackageReferences: true,
  skipGitignoredDirs: true,
};
// Shipped code cannot rely on devDependencies, so a tool in it is another project's.
// In tests a command or path is often data, as in `expect(parse('npx eslint .'))`.
const SKIPPED_FILE = /(?:^|\/)(?:src|__\w+__|tests?|fixtures?)\/|\.(?:test|spec)\.\w+$/;

function matcherFor(tool: string, isScript: boolean): (content: string, file: string) => boolean {
  const { raw } = String;
  const gap = raw`["'\`,\\/\s]+`;
  // `node_modules/.bin/eslint`, `require.resolve('eslint/package.json')`, `['exec', 'eslint']`
  const reference = new RegExp(
    raw`(?:\.bin${gap}|node_modules${gap}(?=${tool}${gap}(?:bin|dist)\b)|(?:require|Require|import\.meta)\.resolve\(["'\`]|["'](?:exec|dlx)["'],\s*["'])${tool}(?![\w.-])`,
  );
  // `pnpm eslint` runs a package.json script of that name first.
  const shorthand = isScript ? '' : '|pnpm|yarn|bun';
  const command = raw`(?:(?:npx|bunx|(?:npm|pnpm|yarn|bun)(?: [^\s"'\`;&|]+)*? (?:exec|x|dlx))(?: -\S+)*${shorthand}) ${tool}(?=[\s"'\`;&|)@]|$)`;
  // A backtick after a word is Markdown in a message, as in "Run `npx eslint .`".
  const codeCommand = new RegExp(raw`(?:["']|(?<!\w )\`)${command}`);
  // At the start of a line, a `run:` value or a `RUN` step, or after `&&`, `|`, or `;` outside quotes.
  const textCommand = new RegExp(
    raw`^ ?(?:- )?(?:run: ["']?|RUN |@)?(?:[^"'\n]*(?:&&|\||;) ?)?${command}`,
    'm',
  );
  // A file that installs the tool, as an end-to-end test does, runs its own copy.
  const install = new RegExp(
    raw`(?:npm|pnpm|yarn|bun)(?: -\S+)* (?:add|install|i) (?:[^\n"'\`;&|]* )?${tool}(?![\w.-])|["'\`]${tool}@`,
  );
  return (content, file) => {
    // The walk reads only the scripts and import aliases of a package.json, as JSON.
    const isCode = file.endsWith('package.json') || CODE_EXTENSIONS.has(path.extname(file));
    const text = isCode
      ? stripComments(content)
      : content.replaceAll(/^[ \t]*#.*$/gm, '').replaceAll(/[ \t]+/g, ' ');
    return (
      (reference.test(text) || (isCode ? codeCommand : textCommand).test(text)) &&
      !install.test(text)
    );
  };
}

/** Drop the CI steps that run in another project, which keeps its own tools. */
function dropForeignSteps(content: string, isForeign: (dir: string) => boolean): string {
  // Cut at each step and each job, so that the settings of a job stay out of the step before it.
  return content
    .split(/^(?= *- | {2}\w[\w-]*:)/m)
    .filter((step) => {
      const dir = /^[ -]*working-directory: *["']?([^"'\s]+)/m.exec(step)?.[1];
      return !dir || !isForeign(dir);
    })
    .join('');
}

/**
 * Warn about files that still use a tool this migration removed from the workspace.
 * `before` lists the dependencies of the root and each workspace package at the start.
 */
export function warnRemovedToolUses(
  before: ReadonlyMap<string, ReadonlySet<string>>,
  report: MigrationReport,
): void {
  const [rootDir = ''] = before.keys();
  const manifests = Array.from(before.keys(), (dir): Manifest | undefined =>
    readPackageJsonIfExists(path.join(dir, 'package.json')),
  );
  const had = new Set([...before.values()].flatMap((names) => Array.from(names)));
  const has = new Set(manifests.flatMap((pkg) => [...collectInstallDependencyNames(pkg)]));
  const scripts = new Set(manifests.flatMap((pkg) => Object.keys(pkg?.scripts ?? {})));
  const removed = Object.entries(REPLACEMENTS)
    .filter(([tool]) => had.has(tool) && !has.has(tool))
    .map(([tool, replacement]) => ({
      tool,
      replacement,
      files: new Set<string>(),
      isUse: matcherFor(tool, scripts.has(tool)),
      // lint-staged runs a bare command.
      isStaged: new RegExp(String.raw`"${tool}["\s]`),
    }));
  if (removed.length === 0) {
    return;
  }
  const isForeign = (dir: string) => {
    const project = path.resolve(rootDir, dir);
    return !before.has(project) && fs.existsSync(path.join(project, 'package.json'));
  };
  for (const [index, dir] of [...before.keys()].entries()) {
    const staged = JSON.stringify(manifests[index]?.['lint-staged'] ?? '');
    for (const { files, isStaged, isUse } of removed) {
      if (isStaged.test(staged) || isUse(staged, 'package.json')) {
        files.add(displayRelative(path.join(dir, 'package.json')));
      }
    }
    const collectUses = (content: string, file: string) => {
      const inProject = displayRelative(file, rootDir);
      const text = /\.ya?ml$/.test(file) ? dropForeignSteps(content, isForeign) : content;
      for (const { tool, files, isUse } of removed) {
        if (text.includes(tool) && !SKIPPED_FILE.test(inProject) && isUse(text, file)) {
          files.add(displayRelative(file));
        }
      }
      // Continue with the next file.
      return false;
    };
    sourceTreeMatches(dir, collectUses, SCAN_OPTIONS);
  }
  for (const { tool, replacement, files } of removed) {
    if (files.size > 0) {
      const names = [...files].toSorted().slice(0, 3).join(', ');
      const more = files.size > 3 ? ` and ${files.size - 3} more` : '';
      warnMigration(
        `Migration removed ${tool}, but these files still use it: ${names}${more}. Use \`${replacement}\` in them instead, or install ${tool} again.`,
        report,
      );
    }
  }
}
