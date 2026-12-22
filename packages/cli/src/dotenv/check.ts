// The result of `varlock load`, as `vp dotenv check` and `vp dotenv init` show it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { passMsg, warnMsg } from '../utils/terminal.ts';
import { checkPassMessage, itemsWithWarnings } from './env-graph.ts';
import type { LoadedEnvGraph } from './integration.ts';

/**
 * Run `load` with the options that make varlock write its summary to a file,
 * and return the text of that file with the result. The summary has the public
 * values, so it goes to a directory that only this user can read.
 */
export async function withSummary<T>(
  load: (options: ReadonlyArray<string>) => Promise<T>,
): Promise<{ result: T; summary: string }> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-check-'));
  try {
    const file = path.join(directory, 'summary.txt');
    const result = await load(['--summary-file', file]);
    return { result, summary: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '' };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** Report a load of `env` without errors: what varlock checked, and the items with a warning. */
export function reportLoad(
  graph: LoadedEnvGraph,
  summary: string,
  cwd: string,
  env?: string,
): void {
  // varlock says on stderr that the schema has no items.
  if (Object.keys(graph.config).length === 0) {
    return;
  }
  passMsg(checkPassMessage(graph, cwd));
  const keys = itemsWithWarnings(graph, summary);
  if (keys.length > 0) {
    warnMsg(
      `varlock has warnings for ${keys.length === 1 ? '1 item' : `${keys.length} items`}: ${keys.join(', ')}. Run \`vp dotenv explain${env ? ` --env ${env}` : ''}\` to see them.`,
    );
  }
}
