import path from 'node:path';

import { getEnv } from '@voidzero-dev/vite-task-client';

import { findViteConfig, resolveViteConfig } from '../resolve-vite-config.ts';
import type { StagedConfig } from '../staged-config.ts';
import { readStaticConfigField } from '../static-config.ts';
import { isPlainObject } from '../utils/json-value.ts';

function isCommandMap(value: unknown): value is Record<string, string | Array<string>> {
  return (
    isPlainObject(value) &&
    Object.values(value).every(
      (command: unknown) =>
        typeof command === 'string' ||
        (Array.isArray(command) && command.every((item: unknown) => typeof item === 'string')),
    )
  );
}

export async function resolveStagedConfig(cwd: string): Promise<StagedConfig | undefined> {
  const configFile = findViteConfig(path.resolve(cwd));
  if (!configFile) {
    return undefined;
  }

  const field = readStaticConfigField(configFile, 'staged');
  if (field) {
    if (field.value === undefined) {
      return undefined;
    }
    if (isCommandMap(field.value)) {
      // Tasks inherit the NODE_ENV that Vite's resolveConfig would initialize.
      process.env.NODE_ENV = (process.env.NODE_ENV ?? getEnv('NODE_ENV')) || 'development';
      return field.value;
    }
  }

  // Vite plugins can supply rules, and lint-staged accepts task functions.
  return (await resolveViteConfig(cwd)).staged;
}
