#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { prepareOptions, runTemplate, runTemplateCli } from 'bingo';
import { z } from 'zod';

import template from '../src/template.ts';

// Add CLI entries here when adding options to src/template.ts.
const templateOptions = {
  name: { type: 'string' },
} as const;

const runOptions = {
  mode: { type: 'string' },
  offline: { type: 'boolean' },
  'skip-requests': { type: 'boolean' },
  'skip-files': { type: 'boolean' },
  'skip-scripts': { type: 'boolean' },
} as const;

const cliOptions = { ...templateOptions, ...runOptions, directory: { type: 'string' } } as const;

// The files of an existing project that src/template.ts reads in prepare()
// or produce(), relative to the project, such as 'src/config.ts'. Add a path
// here when the template reads another file. A transition reads no other
// file, so build output such as dist/ stays unread.
const EXISTING_FILES = ['package.json'];

// The form of the files that Bingo reads from a directory.
interface ExistingDirectory {
  [name: string]: ExistingDirectory | [string] | undefined;
}

function addExistingFile(parent: ExistingDirectory, names: Array<string>, contents: string) {
  const [name, ...rest] = names;
  if (rest.length === 0) {
    parent[name] = [contents];
    return;
  }
  const child = parent[name];
  const directory: ExistingDirectory = child === undefined || Array.isArray(child) ? {} : child;
  parent[name] = directory;
  addExistingFile(directory, rest, contents);
}

function readExistingFiles(directory: string) {
  const files: ExistingDirectory = {};
  for (const file of EXISTING_FILES) {
    const filePath = path.join(directory, file);
    if (fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) {
      addExistingFile(files, file.split('/'), fs.readFileSync(filePath, 'utf8'));
    }
  }
  return files;
}

/** The `--mode` argument, or undefined when it is not passed. */
function readMode(): 'setup' | 'transition' | undefined {
  const { values } = parseArgs({
    options: { mode: runOptions.mode },
    strict: false,
    allowPositionals: true,
  });
  if (values.mode === undefined || values.mode === 'setup' || values.mode === 'transition') {
    return values.mode;
  }
  throw new Error(`Invalid --mode "${String(values.mode)}". Use setup or transition.`);
}

function parseTemplateOptions(values: unknown) {
  const result = z.object(template.options).safeParse(values);
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((issue) => `--${issue.path.join('.')}`))];
    throw new Error(
      `Missing or invalid template options: ${names.join(', ')}. Pass them after -- in vp create.`,
    );
  }
  return result.data;
}

// Transition mode re-applies the template to an existing project, such as
// `vp create <generator> --transition`. It runs Bingo's programmatic API
// instead of its CLI, which can delete files, amend HEAD, and push.
async function transition() {
  const { values } = parseArgs({ options: cliOptions });
  const {
    directory = '.',
    offline,
    'skip-requests': skipRequests,
    'skip-files': skipFiles,
    'skip-scripts': skipScripts,
    ...provided
  } = values;
  if (!fs.existsSync(directory)) {
    throw new Error(
      `Directory does not exist: ${directory}. Transition mode updates an existing project.`,
    );
  }
  const files = readExistingFiles(directory);
  // Infers options that are not passed from the existing files through
  // `prepare()` in src/template.ts.
  const prepared = await prepareOptions(template, {
    directory,
    existing: provided,
    files,
    offline,
  });
  await runTemplate(template, {
    directory,
    files,
    mode: 'transition',
    options: parseTemplateOptions(prepared),
    offline,
    skips: { requests: skipRequests, files: skipFiles, scripts: skipScripts },
  });
  return 0;
}

async function main() {
  const isHelp = process.argv.includes('--help') || process.argv.includes('--version');
  const mode = readMode();
  if (mode === 'transition' && !isHelp) {
    return await transition();
  }
  if (process.env.VP_CREATE_INTERACTIVE !== '0' || isHelp) {
    // Bingo's CLI selects transition mode in a directory that contains `.git`
    // unless the mode is set.
    if (mode === undefined) {
      process.argv.push('--mode', 'setup');
    }
    return await runTemplateCli(template);
  }

  const { values } = parseArgs({ options: cliOptions });
  if (!values.directory?.trim()) {
    throw new Error('Missing --directory. Pass generator options after -- in vp create.');
  }
  const options = parseTemplateOptions(values);
  if (fs.existsSync(values.directory)) {
    throw new Error(
      `Directory already exists: ${values.directory}. To update an existing project, run vp create with --transition.`,
    );
  }

  await runTemplate(template, {
    directory: values.directory,
    mode: 'setup',
    options,
    offline: values.offline,
    skips: {
      requests: values['skip-requests'],
      files: values['skip-files'],
      scripts: values['skip-scripts'],
    },
  });
  return 0;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
