import fs from 'node:fs';
import path from 'node:path';

import type { Plugin } from 'vite';

import { hookError } from '../utils/error.ts';
import { displayRelative } from '../utils/path.ts';
import type { VarlockLoadState } from './integration.ts';
import type { Leak } from './leak-scan.ts';
import { findLeaks, leakLines, readText, sensitiveItems } from './leak-scan.ts';
import { DOTENV_SCHEMA_FILE } from './varlock.ts';

/** The files under `directory`, without the directories in `skipped`. */
function filesIn(directory: string, skipped: ReadonlySet<string>): Array<string> {
  if (!fs.existsSync(directory)) {
    return [];
  }
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      return skipped.has(file) ? [] : filesIn(file, skipped);
    }
    return entry.isFile() ? [file] : [];
  });
}

/** The output of one client environment. */
interface ClientOutput {
  listFiles: () => Array<string>;
  /** The state in which the scan read each file. */
  scanned: Map<string, string>;
}

/** The leaks in the files of `output` that changed since the last scan. */
function scanOutput({ listFiles, scanned }: ClientOutput, state: VarlockLoadState): Array<Leak> {
  const items = sensitiveItems(state.varlockLoadedEnv?.config ?? {});
  if (items.length === 0) {
    return [];
  }
  return listFiles().flatMap((file) => {
    const stats = fs.statSync(file, { throwIfNoEntry: false });
    const version = `${stats?.mtimeMs}:${stats?.size}`;
    if (stats === undefined || scanned.get(file) === version) {
      return [];
    }
    scanned.set(file, version);
    const content = readText(file);
    return content === undefined ? [] : findLeaks(file, content, items);
  });
}

function reportLeaks(leaks: ReadonlyArray<Leak>, root: string): void {
  if (leaks.length > 0) {
    throw hookError(
      [
        'The client output has the values of sensitive env items:',
        ...leakLines(leaks, (file) => displayRelative(file, root)),
        `Read a secret in server code only. If a value is not a secret, such as a host name, mark its item \`@public\` in ${DOTENV_SCHEMA_FILE}. To turn this check off, set \`dotenv.scanBuildOutput: false\` in vite.config.ts.`,
      ].join('\n'),
    );
  }
}

/** Whether `directory` is `root` or a directory above it. */
function contains(directory: string, root: string): boolean {
  const relative = path.relative(directory, root);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * The hooks that fail a build when its client output has the value of a
 * sensitive item. The scan reads the env that the build used, so it needs no
 * second load. It reads the files on disk, so it also covers `public/` and
 * files that a plugin writes itself.
 *
 * It runs after each client bundle, before a plugin can upload the files in
 * `closeBundle`. A plugin can also write files later, for example the HTML
 * that a framework renders with the server bundle, so each `closeBundle`
 * scans the files that changed since.
 */
export function scanHooks(state: VarlockLoadState): Pick<Plugin, 'writeBundle' | 'closeBundle'> {
  let root = '';
  const outputs = new Map<string, ClientOutput>();
  return {
    writeBundle: {
      order: 'post',
      sequential: true,
      handler({ dir }, bundle) {
        // A server bundle may have resolved values: `ssrInjectMode: 'resolved-env'`.
        if (dir === undefined || this.environment.config.consumer !== 'client') {
          return;
        }
        const config = this.environment.getTopLevelConfig();
        root = config.root;
        const directory = path.resolve(root, dir);
        const servers = new Set(
          Object.values(config.environments)
            .filter(({ consumer }) => consumer === 'server')
            .map(({ build }) => path.resolve(root, build.outDir)),
        );
        const output: ClientOutput = {
          // An output directory with the project in it also has the env files.
          listFiles: contains(directory, root)
            ? () => Object.keys(bundle).map((name) => path.join(directory, name))
            : () => filesIn(directory, servers),
          scanned: new Map(),
        };
        outputs.set(directory, output);
        reportLeaks(scanOutput(output, state), root);
      },
    },
    closeBundle: {
      order: 'post',
      sequential: true,
      handler() {
        // Vite also calls this hook for a build that failed. Then no file
        // changed since the last scan, or there is no output yet.
        reportLeaks(
          [...outputs.values()].flatMap((output) => scanOutput(output, state)),
          root,
        );
      },
    },
  };
}
