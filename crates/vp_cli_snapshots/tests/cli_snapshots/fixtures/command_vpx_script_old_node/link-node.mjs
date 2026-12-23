// Leave one installed Node.js in the case's VP_HOME, which otherwise links to every version of the seed.
import { mkdirSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const version = process.argv[2];
const runtime = join(process.env.VP_HOME, 'js_runtime');
const seed = realpathSync(runtime);
unlinkSync(runtime);
mkdirSync(join(runtime, 'node'), { recursive: true });
symlinkSync(join(seed, 'node', version), join(runtime, 'node', version), 'junction');
