import { readLiteralConfig } from '../binding/index.js';
import { parseJsonObject } from './utils/json-value.ts';

/** A miss requests runtime evaluation. An empty object is a successful read. */
export function readStaticConfig(configFile: string, fields: ReadonlyArray<string>) {
  if (process.env.VP_SKIP_STATIC_CONFIG === '1') {
    return undefined;
  }
  const json = readLiteralConfig(configFile, [...fields]);
  return json === null ? undefined : parseJsonObject(json);
}
