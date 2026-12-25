// External version managers that select Node.js per directory. In a directory
// with `.manager-version`, a manager runs system-bin/node and sets
// MANAGER_SELECTED. Elsewhere it runs the Vite+ shim, the next `node` on PATH, and
// keeps its own directory on PATH. On Unix, `exec` keeps the process ID and
// `spawn` starts a new process; a Windows batch file always starts a new process.
// `option-manager` also adds an option to each call.
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const system = path.resolve('system-bin', process.platform === 'win32' ? 'node.exe' : 'node');

for (const [dir, run, option] of [
  ['exec-manager', 'exec ', ''],
  ['spawn-manager', '', ''],
  ['option-manager', '', '--no-warnings '],
]) {
  mkdirSync(dir);
  if (process.platform === 'win32') {
    writeFileSync(
      path.join(dir, 'node.cmd'),
      [
        '@echo off',
        'if exist .manager-version (',
        '  set MANAGER_SELECTED=yes',
        `  "${system}" %*`,
        ') else (',
        `  "%VP_HOME%\\bin\\node.exe" ${option}%*`,
        ')',
        '',
      ].join('\r\n'),
    );
  } else {
    writeFileSync(
      path.join(dir, 'node'),
      [
        '#!/bin/sh',
        'if [ -f .manager-version ]; then',
        '  export MANAGER_SELECTED=yes',
        `  ${run}"${system}" "$@"`,
        'else',
        `  ${run}"$VP_HOME/bin/node" ${option}"$@"`,
        'fi',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
  }
}

mkdirSync('selected');
writeFileSync('selected/.manager-version', '');
