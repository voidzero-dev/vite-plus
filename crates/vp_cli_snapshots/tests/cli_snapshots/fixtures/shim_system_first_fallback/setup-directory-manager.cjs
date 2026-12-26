// External version managers that select Node.js per directory. In a directory
// with `.manager-version`, a manager runs system-bin/node and sets
// MANAGER_SELECTED. Elsewhere it runs the Vite+ shim, the next `node` on PATH, and
// keeps its own directory on PATH, except for `leaving-manager`. On Unix, `exec`
// keeps the process ID. A Windows batch file always starts a new process.
// `exec-manager` and `spawn-manager` do the same for npm.
const { mkdirSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const windows = process.platform === 'win32';
const system = path.resolve('system-bin');
const shimOf = (tool) => (windows ? `"%VP_HOME%\\bin\\${tool}.exe"` : `"$VP_HOME/bin/${tool}"`);
const shim = shimOf('node');
const args = windows ? '%*' : '"$@"';
const exec = windows ? '' : 'exec ';
const runs = path.resolve('leaving-manager', 'runs.txt');

const managers = {
  'exec-manager': [`${exec}${shim} ${args}`],
  'spawn-manager': [`${shim} ${args}`],
  // Removes its directory from PATH, and records each run.
  'leaving-manager': windows
    ? [`>>"${runs}" echo run`, `set "PATH=%VP_HOME%\\bin;${system}"`, `${shim} %*`]
    : [`echo run >> "${runs}"`, `export PATH="$VP_HOME/bin:${system}"`, `${shim} "$@"`],
  // Adds an option to each call.
  'option-manager': [`${shim} --no-warnings ${args}`],
  // Adds an option only if the call does not have it.
  'once-manager': windows
    ? [`if "%~1"=="--conditions" (${shim} %*) else (${shim} --conditions development %*)`]
    : ['[ "$1" = --conditions ] || set -- --conditions development "$@"', `${shim} "$@"`],
  // Runs another command with the next `node` before the call.
  'helper-manager': windows
    ? [`${shim} --version >nul || exit /b 1`, `${shim} %*`]
    : [`${shim} --version > /dev/null || exit 1`, `${shim} "$@"`],
};
if (!windows) {
  // Selects system-bin/node if the next `node` prints a version.
  managers['reading-manager'] = [
    `case "$(PATH="$VP_HOME/bin:${system}" node --version)" in`,
    `  v*) "${system}/node" "$@" ;;`,
    `  *) ${shim} "$@" ;;`,
    'esac',
  ];
}

function writeManager(directory, tool, systemTool, fallback) {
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
      `  "${path.join(system, systemTool)}" %*`,
      ') else (',
      ...fallback.map((line) => `  ${line}`),
      ')',
      '',
    ];
    writeFileSync(path.join(directory, `${tool}.cmd`), lines.join('\r\n'));
  } else {
    const lines = [
      '#!/bin/sh',
      'export MANAGER_DEPTH=$((MANAGER_DEPTH + 1))',
      `[ "$MANAGER_DEPTH" -gt ${limit} ] && exit 1`,
      'if [ -f .manager-version ]; then',
      '  export MANAGER_SELECTED=yes',
      `  ${directory === 'exec-manager' ? exec : ''}"${path.join(system, systemTool)}" "$@"`,
      'else',
      ...fallback.map((line) => `  ${line}`),
      'fi',
      '',
    ];
    writeFileSync(path.join(directory, tool), lines.join('\n'), { mode: 0o755 });
  }
}

for (const [directory, fallback] of Object.entries(managers)) {
  mkdirSync(directory);
  writeManager(directory, 'node', windows ? 'node.exe' : 'node', fallback);
}
for (const [directory, prefix] of [
  ['exec-manager', exec],
  ['spawn-manager', ''],
]) {
  const fallback = [`${prefix}${shimOf('npm')} ${args}`];
  writeManager(directory, 'npm', windows ? 'npm.cmd' : 'npm', fallback);
}

mkdirSync('selected');
writeFileSync('selected/.manager-version', '');
