import { spawnSync } from 'node:child_process';

const { status, stderr } = spawnSync('vpx', ['./src/args.ts'], {
  encoding: 'utf8',
  env: { ...process.env, NAPI_RS_NATIVE_LIBRARY_PATH: './missing.node' },
  shell: process.platform === 'win32',
});
console.log('exit code', status, /Cannot find native binding/.exec(stderr)?.[0]);
