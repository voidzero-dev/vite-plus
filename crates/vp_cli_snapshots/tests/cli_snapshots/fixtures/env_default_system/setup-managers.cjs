// External version managers that select Node.js per directory. In a directory
// with `.manager-version`, a manager runs system-bin/node and sets
// MANAGER_SELECTED. Elsewhere it runs the Vite+ shim, the next `node` on PATH, and
// keeps its own directory on PATH. On Unix, `exec` keeps the process ID. A Windows
// batch file always starts a new process.
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

// The steps start this script in pinned/, where Node.js needs no download.
process.chdir(__dirname);

const windows = process.platform === 'win32';
const system = path.resolve('system-bin', windows ? 'node.exe' : 'node');
const shim = windows ? '"%VP_HOME%\\bin\\node.exe"' : '"$VP_HOME/bin/node"';
const args = windows ? '%*' : '"$@"';
const exec = windows ? '' : 'exec ';

const managers = {
  'exec-manager': [`${exec}${shim} ${args}`],
  'spawn-manager': [`${shim} ${args}`],
  // Adds an option to each call.
  'option-manager': [`${shim} --no-warnings ${args}`],
  // Adds an option only if the call does not have it.
  'once-manager': windows
    ? [`if "%~1"=="--no-warnings" (${shim} %*) else (${shim} --no-warnings %*)`]
    : ['[ "$1" = --no-warnings ] || set -- --no-warnings "$@"', `${shim} "$@"`],
  // Runs another command with the next `node` before the call.
  'helper-manager': [`${shim} --version > ${windows ? 'nul' : '/dev/null'}`, `${shim} ${args}`],
};

for (const [directory, fallback] of Object.entries(managers)) {
  mkdirSync(directory);
  // If the shim does not stop a loop, MANAGER_RUNS stops it.
  if (windows) {
    const lines = [
      '@echo off',
      'set /a MANAGER_RUNS+=1 >nul',
      'if %MANAGER_RUNS% gtr 200 exit /b 1',
      'if exist .manager-version (',
      '  set MANAGER_SELECTED=yes',
      `  "${system}" %*`,
      ') else (',
      ...fallback.map((line) => `  ${line}`),
      ')',
      '',
    ];
    writeFileSync(path.join(directory, 'node.cmd'), lines.join('\r\n'));
  } else {
    const lines = [
      '#!/bin/sh',
      'export MANAGER_RUNS=$((MANAGER_RUNS + 1))',
      '[ "$MANAGER_RUNS" -gt 200 ] && exit 1',
      'if [ -f .manager-version ]; then',
      '  export MANAGER_SELECTED=yes',
      `  ${directory === 'exec-manager' ? exec : ''}"${system}" "$@"`,
      'else',
      ...fallback.map((line) => `  ${line}`),
      'fi',
      '',
    ];
    writeFileSync(path.join(directory, 'node'), lines.join('\n'), { mode: 0o755 });
  }
}

mkdirSync('selected');
writeFileSync('selected/.manager-version', '');
