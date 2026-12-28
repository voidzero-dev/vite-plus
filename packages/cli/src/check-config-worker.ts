/**
 * Evaluates the config of a package for `vp check`, in a process of its own like that of a
 * tool. Modules and variables that the root config changed must not reach this config, and
 * the other way around.
 */
import { serializeConfig } from './config-snapshot.ts';
import { loadUserConfig } from './load-user-config.ts';

const [configFile, ...args] = process.argv.slice(2);
const fields = (['lint', 'fmt'] as const).filter((field) => args.includes(field));
// The tool loads the config again and reports the error.
const fail = () => process.exit(1);
process.on('unhandledRejection', fail);
try {
  const result = await loadUserConfig({ configFile, fields, skipStaticExtraction: true });
  const entry = result && serializeConfig({ result, fields });
  // The config can have left a timer or a server open. Node.js reports an unhandled rejection
  // only after the callback, so exit a moment later.
  process.send?.({ entry }, undefined, undefined, () => setImmediate(() => process.exit()));
} catch {
  fail();
}
