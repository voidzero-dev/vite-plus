import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createLogger, normalizePath } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { explainLeakErrors, watchEnvFiles } from '../dev-server.ts';
import { resolveTestConfig } from './test-config.ts';

describe('watchEnvFiles', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-watch-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('watches the files that varlock loaded and those that do not exist yet', async () => {
    fs.writeFileSync(path.join(root, '.env.schema'), '');
    // Like a named pipe, a directory is no regular file.
    fs.mkdirSync(path.join(root, '.env'));
    const env = { command: 'serve', mode: 'development' } as const;
    const { resolved } = await resolveTestConfig({ root }, env);
    const known = normalizePath(path.join(root, '.env.schema'));
    resolved.configFileDependencies.push(known);
    watchEnvFiles(resolved, {
      basePath: root,
      config: {},
      sources: [{ path: '.env' }, { path: '.env.schema' }],
      absentSourcePaths: ['.env.local', '.env.development'],
    });
    const files = ['.env.local', '.env.development'].map((name) =>
      normalizePath(path.join(root, name)),
    );
    expect(resolved.configFileDependencies).toEqual([known, ...files]);
    watchEnvFiles(resolved, undefined);
    expect(resolved.configFileDependencies).toHaveLength(3);
  });
});

describe('explainLeakErrors', () => {
  it('adds a hint to the leak errors of varlock, once per logger', () => {
    const messages: Array<string> = [];
    const logger = createLogger('silent');
    logger.error = (message) => void messages.push(message);
    explainLeakErrors(logger);
    explainLeakErrors(logger);
    const leak = new Error('🚨 DETECTED LEAKED SENSITIVE CONFIG - DB_HOST');
    logger.error('Internal server error', { error: leak });
    logger.error('Other', { error: new Error('other') });
    logger.error('No error');
    expect(messages).toEqual([
      'Internal server error\n  A response has the value of DB_HOST. If the value is not a secret, such as a host name, mark the item `@public` in .env.schema.',
      'Other',
      'No error',
    ]);
  });
});
