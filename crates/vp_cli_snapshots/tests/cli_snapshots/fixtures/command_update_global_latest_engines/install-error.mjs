import { spawnSync } from 'node:child_process';

// Keep npm's error code and vp's exit status. The full error includes the
// local time zone or the exact versions of npm and Node.js on the runner.
const result = spawnSync('vp', ['i', '-g', process.argv[2]], { encoding: 'utf8' });
if (result.error) throw result.error;
console.log(result.stderr.match(/\b(?:EBADENGINE|ETARGET)\b/)?.[0] ?? result.stderr);
process.exitCode = result.status;
