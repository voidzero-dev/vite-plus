import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Plugin } from 'vite';
import { createLogger, createServer, normalizePath } from 'vite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { explainLeakErrors, refreshBeforeRestart, watchEnvFiles } from '../dev-server.ts';
import { resolveTestConfig } from './test-config.ts';

describe('watchEnvFiles', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-watch-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('watches each file that varlock looked for', async () => {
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
      sources: [
        { path: '.env' },
        // The user can take its line with `# @disable` out again.
        { path: 'shared/.env.local', enabled: false },
        { path: '.env.schema' },
      ],
      absentSourcePaths: ['.env.local', '.env.development'],
    });
    const files = ['shared/.env.local', '.env.local', '.env.development'].map((name) =>
      normalizePath(path.join(root, name)),
    );
    expect(resolved.configFileDependencies).toEqual([known, ...files]);
    watchEnvFiles(resolved, undefined);
    expect(resolved.configFileDependencies).toHaveLength(4);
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

describe('refreshBeforeRestart', () => {
  it('runs before the config of each restarted server, and after a restart that fails', async () => {
    const root = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-restart-')),
    );
    const events: Array<string> = [];
    let isBroken = false;
    // Vite calls the hooks of this one plugin object for each server.
    const plugin: Plugin = {
      name: 'probe',
      config() {
        events.push('config');
        if (isBroken) {
          throw new Error('A mistake in vite.config.ts');
        }
      },
      configureServer(server) {
        refreshBeforeRestart(server, () => {
          events.push('refresh');
          return () => events.push('keep');
        });
      },
    };
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { middlewareMode: true, ws: false },
      plugins: [plugin],
    });
    try {
      await server.restart();
      await server.restart();
      expect(events.splice(0)).toEqual(['config', 'refresh', 'config', 'refresh', 'config']);
      isBroken = true;
      await server.restart();
      expect(events.splice(0)).toEqual(['refresh', 'config', 'keep']);
      isBroken = false;
      await server.restart();
      expect(events).toEqual(['refresh', 'config']);
    } finally {
      await server.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
