import { spawnSync } from 'node:child_process';

// A task script that starts `vp` itself, so the CLI gets the environment that
// `vp run` passes to a cached task.
const { status } = spawnSync('vp build --logLevel error', { shell: true, stdio: 'inherit' });
process.exitCode = status ?? 1;
