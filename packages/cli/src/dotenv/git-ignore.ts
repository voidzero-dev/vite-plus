// Whether Git has the schema and leaves out the files with local values.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { DOTENV_SCHEMA_FILE } from './varlock.ts';

/**
 * The environment for a Git command that reads the `.gitignore` files. A hook in
 * a linked worktree has a `GIT_DIR` and no root of the working tree. Git would
 * take the current directory as the root, without the `.gitignore` files above it.
 */
export function ignoreRulesEnv(): NodeJS.ProcessEnv {
  const { GIT_DIR, GIT_WORK_TREE } = process.env;
  return { ...process.env, GIT_DIR: GIT_WORK_TREE === undefined ? undefined : GIT_DIR };
}

function checkIgnore(cwd: string, args: ReadonlyArray<string>, input?: string) {
  const { status, stdout } = spawnSync('git', ['check-ignore', ...args], {
    cwd,
    input,
    env: ignoreRulesEnv(),
    encoding: 'utf8',
  });
  // 1 is the status for no match. Another one means no repository, or no Git.
  return status === 0 || status === 1 ? stdout : undefined;
}

/** The files among `names` that Git ignores in `cwd`, or `undefined` outside a repository. */
export function ignoredFiles(
  cwd: string,
  names: ReadonlyArray<string>,
): ReadonlySet<string> | undefined {
  const output = checkIgnore(cwd, ['-z', '--stdin'], names.join('\0'));
  return output === undefined ? undefined : new Set(output.split('\0').filter(Boolean));
}

/** The rule that makes Git ignore `name`, such as `.gitignore:3:.env*`. */
function ignoreRule(cwd: string, name: string): string {
  return checkIgnore(cwd, ['-v', '--', name])?.split('\t')[0] ?? '';
}

export type SchemaInGit =
  /** Git does not ignore the schema, or there is no repository. */
  | { status: 'visible' }
  /** `.gitignore` got a line that includes the schema. */
  | { status: 'included' }
  /** Git still ignores the schema because of `rule`, such as one for its directory. */
  | { status: 'ignored'; rule: string };

/**
 * Make sure that Git does not ignore the schema in `cwd`: rules such as `.env*`
 * and `.env.*` match it, but the team needs it.
 */
export function includeSchemaInGit(cwd: string): SchemaInGit {
  const isIgnored = () => ignoredFiles(cwd, [DOTENV_SCHEMA_FILE])?.has(DOTENV_SCHEMA_FILE);
  if (!isIgnored()) {
    return { status: 'visible' };
  }
  const file = path.join(cwd, '.gitignore');
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
  const eol = before?.includes('\r\n') ? '\r\n' : '\n';
  const start = before === undefined || before === '' || before.endsWith('\n') ? '' : eol;
  fs.appendFileSync(file, `${start}!${DOTENV_SCHEMA_FILE}${eol}`);
  if (!isIgnored()) {
    return { status: 'included' };
  }
  // Git does not look into an ignored directory, so no line helps there.
  if (before === undefined) {
    fs.rmSync(file);
  } else {
    fs.writeFileSync(file, before);
  }
  return { status: 'ignored', rule: ignoreRule(cwd, DOTENV_SCHEMA_FILE) };
}
