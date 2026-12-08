import { realpathSync, symlinkSync } from 'node:fs';
import path from 'node:path';

// `vpt` has no symlink helper. Link a directory of the case's VP_HOME into the home of
// the standalone `vp`: its Node.js runtimes, or the `vite-plus` of its managed copy.
const links = {
  runtimes: ['js_runtime', 'home/js_runtime'],
  'vite-plus': ['current/node_modules/vite-plus', 'home/launcher-test/node_modules/vite-plus'],
};
const [target, link] = links[process.argv[2]];
symlinkSync(realpathSync(path.join(process.env.VP_HOME, target)), link);
