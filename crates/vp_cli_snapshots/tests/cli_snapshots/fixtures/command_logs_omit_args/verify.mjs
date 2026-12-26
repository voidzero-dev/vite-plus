import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';

const secret = 'synthetic-otp-424242';
const vitePlusNpmShim = join(process.env.VP_HOME, 'bin', 'npm');
const napiMainSpan = /main\{cwd=/;
const tracingLine = /^\d{4}-\d{2}-\d{2}T\S+Z\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s/;
const env = { ...process.env, VP_LOG: 'debug', NO_COLOR: '1' };

function run(description, argv, { cwd, logMarker, forwarded }) {
  const result = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', env });
  assert.equal(result.error, undefined, `${description}: ${result.error}`);
  const output = stripVTControlCharacters(`${result.stdout}${result.stderr}`);
  const lines = output.split(/\r?\n/);
  const logs = lines.filter((line) => tracingLine.test(line));
  const leaked = logs.filter((line) => line.includes(secret));
  assert.deepEqual(leaked, [], `${description}: the secret appeared in logs`);
  assert.ok(
    logs.some((line) => logMarker.test(line)),
    `${description}: expected a log line matching ${logMarker}\n${output}`,
  );
  assert.ok(
    lines.some((line) => !tracingLine.test(line) && forwarded(line)),
    `${description}: the command did not receive the secret\n${output}`,
  );
  console.log(`${description}: the command receives the value and the logs omit it.`);
}

const npmArgv = (line) => line.includes('verbose argv') && line.includes(`"--otp" "${secret}"`);

if (process.argv[2] === 'global') {
  run(
    'vp pm publish',
    ['vp', 'pm', 'publish', '--dry-run', '--otp', secret, '--', '--loglevel', 'verbose'],
    { logMarker: /vp_command::spawn: spawn .*arg_count=\d+/, forwarded: npmArgv },
  );
  run(
    'npm shim',
    [vitePlusNpmShim, 'publish', '--dry-run', '--otp', secret, '--loglevel', 'verbose'],
    { logMarker: /dispatch tool="npm" arg_count=\d+/, forwarded: npmArgv },
  );
  // A stub local CLI checks delegation without requiring a JavaScript build.
  const stub = join('delegation', 'node_modules', 'vite-plus');
  mkdirSync(join(stub, 'dist'), { recursive: true });
  writeFileSync(join('delegation', 'package.json'), '{ "name": "delegation" }\n');
  writeFileSync(join(stub, 'package.json'), '{ "name": "vite-plus", "version": "0.0.0" }\n');
  writeFileSync(
    join(stub, 'dist', 'bin.js'),
    "console.log(`stub received: ${process.argv.slice(2).join(' ')}`);\n",
  );
  run('vp lint delegation', ['vp', 'lint', secret], {
    cwd: 'delegation',
    logMarker: /Delegating to CLI via JS entry point .*arg_count=\d+/,
    forwarded: (line) => line === `stub received: lint ${secret}`,
  });
} else {
  writeFileSync(`${secret}.js`, 'const unused = 1;\n');
  run('vp lint', ['vp', 'lint', `${secret}.js`], {
    logMarker: napiMainSpan,
    forwarded: (line) => line.includes(`${secret}.js:1:7`),
  });
}
