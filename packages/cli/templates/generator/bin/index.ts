#!/usr/bin/env node

import fs from 'node:fs';
import { parseArgs } from 'node:util';

import { prepareOptions, runTemplate, runTemplateCLI } from 'bingo';
import { intakeDirectory } from 'bingo-fs';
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

type Mode = 'setup' | 'transition';

function readMode(): Mode {
  const { values } = parseArgs({
    options: { mode: runOptions.mode },
    strict: false,
    allowPositionals: true,
  });
  if (values.mode === undefined) {
    return 'setup';
  }
  if (values.mode === 'setup' || values.mode === 'transition') {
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
  const { values } = parseArgs({
    options: { ...templateOptions, ...runOptions, directory: { type: 'string' } },
  });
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
  const files = await intakeDirectory(directory, { exclude: /node_modules|^\.git$/ });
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
    if (!process.argv.some((arg) => arg === '--mode' || arg.startsWith('--mode='))) {
      process.argv.push('--mode', 'setup');
    }
    // @ts-expect-error Bingo's CLI accepts this template but its types require a generic options schema.
    return await runTemplateCLI(template);
  }

  const { values } = parseArgs({
    options: { ...templateOptions, ...runOptions, directory: { type: 'string' } },
  });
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
