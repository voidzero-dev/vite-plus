// External version managers that select Node.js per directory. In a directory
// with `.manager-version`, a manager runs system-bin/node and sets
// MANAGER_SELECTED. Elsewhere it runs the next `node` on PATH, which is the
// Vite+ shim, as mise does. `exec-manager` keeps the process ID on Unix, and
// `spawn-manager` starts a new process. A Windows batch file always starts one.
// `option-manager` also adds an option to each call.
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

// The steps start this script in pinned/, where Node.js needs no download.
process.chdir(__dirname);

const windows = process.platform === 'win32';
const system = path.resolve('system-bin', windows ? 'node.exe' : 'node');

for (const [directory, run, option] of [
  ['exec-manager', 'exec ', ''],
  ['spawn-manager', '', ''],
  ['option-manager', '', '--no-warnings '],
]) {
  mkdirSync(directory);
  if (windows) {
    const lines = [
      '@echo off',
      'if exist .manager-version (',
      '  set MANAGER_SELECTED=yes',
      `  "${system}" %*`,
      ') else (',
      `  "%VP_HOME%\\bin\\node.exe" ${option}%*`,
      ')',
      '',
    ];
    writeFileSync(path.join(directory, 'node.cmd'), lines.join('\r\n'));
  } else {
    const lines = [
      '#!/bin/sh',
      'if [ -f .manager-version ]; then',
      '  export MANAGER_SELECTED=yes',
      `  ${run}"${system}" "$@"`,
      'else',
      `  ${run}"$VP_HOME/bin/node" ${option}"$@"`,
      'fi',
      '',
    ];
    writeFileSync(path.join(directory, 'node'), lines.join('\n'), { mode: 0o755 });
  }
}

mkdirSync('selected');
writeFileSync(path.join('selected', '.manager-version'), '');
