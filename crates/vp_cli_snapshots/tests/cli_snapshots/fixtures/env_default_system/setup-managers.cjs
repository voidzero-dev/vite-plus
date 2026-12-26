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
    ? [`if "%~1"=="--conditions" (${shim} %*) else (${shim} --conditions development %*)`]
    : ['[ "$1" = --conditions ] || set -- --conditions development "$@"', `${shim} "$@"`],
  // Runs another command with the next `node` before the call.
  'helper-manager': windows
    ? [`${shim} -p process.version >nul || exit /b 1`, `${shim} %*`]
    : [`${shim} -p process.version > /dev/null || exit 1`, `${shim} "$@"`],
};
if (!windows) {
  // Selects a Node.js if the next `node` prints a version.
  managers['reading-manager'] = [
    `case "$(PATH="$VP_HOME/bin:${path.dirname(system)}" node --version)" in`,
    `  v*) exec "${system}" "$@" ;;`,
    'esac',
    `exec ${shim} "$@"`,
  ];
}

for (const [directory, fallback] of Object.entries(managers)) {
  mkdirSync(directory);
  // Stop a loop that the shim does not stop. The runs can double on each level, so
  // the limit is low, except for `option-manager`, where the shim stops at 50.
  const limit = directory === 'option-manager' ? 60 : 6;
  if (windows) {
    const lines = [
      '@echo off',
      'set /a MANAGER_DEPTH+=1 >nul',
      `if %MANAGER_DEPTH% gtr ${limit} exit /b 1`,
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
      'export MANAGER_DEPTH=$((MANAGER_DEPTH + 1))',
      `[ "$MANAGER_DEPTH" -gt ${limit} ] && exit 1`,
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
