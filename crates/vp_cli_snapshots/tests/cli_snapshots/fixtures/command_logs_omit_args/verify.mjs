import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// A synthetic secret that commands must receive but logs must never contain.
const secret = 'synthetic-otp-424242';
// Vite+ tracing lines start with an RFC 3339 timestamp and a level.
const tracingLine = /^\d{4}-\d{2}-\d{2}T\S+Z\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s/;
const env = { ...process.env, VP_LOG: 'debug', NO_COLOR: '1' };

writeFileSync(`${secret}.js`, 'const unused = 1;\n');

function run(description, argv, { logMarker, forwarded }) {
  const result = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', env });
  assert.equal(result.error, undefined, `${description}: ${result.error}`);
  const output = `${result.stdout}${result.stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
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

run(
  'vp pm publish',
  ['vp', 'pm', 'publish', '--dry-run', '--otp', secret, '--', '--loglevel', 'verbose'],
  { logMarker: /vp_command::spawn: spawn .*arg_count=\d+/, forwarded: npmArgv },
);
run(
  'npm shim',
  // The node shim puts the real npm first on PATH, so call the Vite+ shim directly.
  [join(process.env.VP_HOME, 'bin', 'npm'), 'publish', '--dry-run', '--otp', secret, '--loglevel', 'verbose'],
  { logMarker: /dispatch tool="npm" arg_count=\d+/, forwarded: npmArgv },
);
// The global CLI delegates to the JavaScript CLI, whose NAPI entry opens the `main` span.
run('vp lint', ['vp', 'lint', `${secret}.js`], {
  logMarker: /main\{cwd=/,
  forwarded: (line) => line.includes(`${secret}.js:1:7`),
});
