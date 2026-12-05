import { readLiteralConfig } from '../binding/index.js';
import { parseJsonObject } from './utils/json-value.ts';

/**
 * Read a tool field from the exact file selected by the caller, without loading Vite.
 * Return undefined when the caller must resolve the config through Vite.
 * A missing field gives { value: undefined }, distinct from an explicit null.
 */
export function readStaticConfigField(
  configFile: string,
  field: 'fmt' | 'lint' | 'staged',
): { value: unknown } | undefined {
  if (process.env.VP_SKIP_STATIC_CONFIG === '1') {
    return undefined;
  }
  const json = readLiteralConfig(configFile, field);
  return json === null ? undefined : { value: parseJsonObject(json)[field] };
}
