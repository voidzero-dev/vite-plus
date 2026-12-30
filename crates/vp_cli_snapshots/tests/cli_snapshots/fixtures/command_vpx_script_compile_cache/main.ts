import { getCompileCacheDir } from 'node:module';
import path from 'node:path';

const dir: string | undefined = getCompileCacheDir();
// The folder is `node_modules/.cache/oxc-node/<month>/<Node.js version>`.
console.log('compile cache:', dir?.split(path.sep).slice(-5, -2).join('/') ?? 'off');
