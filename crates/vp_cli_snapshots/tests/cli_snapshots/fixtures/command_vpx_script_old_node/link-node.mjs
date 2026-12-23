// Leave only the Node.js that runs this script in the case's VP_HOME, which can link to every version of the seed.
import { lstatSync, mkdirSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const version = process.versions.node;
const runtime = join(process.env.VP_HOME, 'js_runtime');
// Without a seed, this step has just installed its Node.js as the only one.
if (lstatSync(runtime).isSymbolicLink()) {
  const seed = realpathSync(runtime);
  unlinkSync(runtime);
  mkdirSync(join(runtime, 'node'), { recursive: true });
  symlinkSync(join(seed, 'node', version), join(runtime, 'node', version), 'junction');
}
