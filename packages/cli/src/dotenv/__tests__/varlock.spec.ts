import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { DotenvArgs } from '../../../binding/index.js';
import type { JsonObject } from '../../utils/json-value.ts';
import { hasVitePlusInstalled, preseedVarlockDependency } from '../dependency.ts';
import {
  buildVarlockInvocation,
  findPackageRoot,
  formatCheckPassMessage,
  hasDotenvSchema,
  parseLoadOutput,
  renderMaskedValues,
  withVarlockDefaults,
} from '../varlock.ts';

function dotenvArgs(overrides: Partial<DotenvArgs> & Pick<DotenvArgs, 'command'>): DotenvArgs {
  return {
    format: 'env',
    reveal: false,
    targets: [],
    staged: false,
    includeIgnored: false,
    interactive: true,
    execCommand: [],
    keychainArgs: [],
    ...overrides,
  };
}

describe('buildVarlockInvocation', () => {
  it('maps init to varlock init, with --agent when prompts are off', () => {
    expect(buildVarlockInvocation(dotenvArgs({ command: 'init' }))).toEqual({
      argv: ['init'],
      output: 'inherit',
    });
    expect(buildVarlockInvocation(dotenvArgs({ command: 'init', interactive: false }))).toEqual({
      argv: ['init', '--agent'],
      output: 'inherit',
    });
  });

  it('validates with redacted JSON so check never prints values', () => {
    expect(buildVarlockInvocation(dotenvArgs({ command: 'check', env: 'production' }))).toEqual({
      argv: ['load', '--format', 'json-full', '--compact', '--agent', '--env', 'production'],
      output: 'check',
    });
  });

  it('masks print output unless --reveal is passed', () => {
    for (const format of ['env', 'json', 'shell'] as const) {
      expect(buildVarlockInvocation(dotenvArgs({ command: 'print', format }))).toEqual({
        argv: ['load', '--format', 'json', '--agent'],
        output: 'masked',
      });
      expect(
        buildVarlockInvocation(dotenvArgs({ command: 'print', format, reveal: true })),
      ).toEqual({ argv: ['load', '--format', format], output: 'inherit' });
    }
  });

  it('explains one key, or lists every item through the pretty load output', () => {
    expect(
      buildVarlockInvocation(dotenvArgs({ command: 'explain', key: 'API_URL', env: 'test' })),
    ).toEqual({ argv: ['explain', 'API_URL', '--env', 'test'], output: 'inherit' });
    expect(buildVarlockInvocation(dotenvArgs({ command: 'explain' }))).toEqual({
      argv: ['load'],
      output: 'inherit',
    });
  });

  it('passes scan flags before the targets', () => {
    expect(
      buildVarlockInvocation(
        dotenvArgs({ command: 'scan', targets: ['dist'], staged: true, includeIgnored: true }),
      ),
    ).toEqual({ argv: ['scan', '--staged', '--include-ignored', 'dist'], output: 'inherit' });
  });

  it('maps exec to varlock run and keeps the command after --', () => {
    expect(
      buildVarlockInvocation(
        dotenvArgs({ command: 'exec', execCommand: ['node', '--inspect', 'a.ts'] }),
      ),
    ).toEqual({ argv: ['run', '--', 'node', '--inspect', 'a.ts'], output: 'inherit' });
  });

  it('maps encrypt and lock to the varlock commands with the terminal attached', () => {
    expect(buildVarlockInvocation(dotenvArgs({ command: 'encrypt' }))).toEqual({
      argv: ['encrypt'],
      output: 'inherit',
    });
    expect(buildVarlockInvocation(dotenvArgs({ command: 'encrypt', file: '.env.local' }))).toEqual({
      argv: ['encrypt', '--file', '.env.local'],
      output: 'inherit',
    });
    expect(buildVarlockInvocation(dotenvArgs({ command: 'lock' }))).toEqual({
      argv: ['lock'],
      output: 'inherit',
    });
  });

  it('forwards keychain arguments to varlock keychain unchanged', () => {
    expect(
      buildVarlockInvocation(
        dotenvArgs({ command: 'keychain', keychainArgs: ['set', 'API_KEY', '--force'] }),
      ),
    ).toEqual({ argv: ['keychain', 'set', 'API_KEY', '--force'], output: 'inherit' });
  });
});

describe('renderMaskedValues', () => {
  const values = {
    API_URL: 'http://localhost:3000',
    API_PORT: 3000,
    DEBUG: false,
    GREETING: 'hello "world"',
    PRICE: '$5',
    QUOTE: "it's\nfine",
    STRIPE_SECRET_KEY: 'sk▒▒▒▒▒',
    EMPTY: null,
  };

  it('renders dotenv lines and quotes values that need it', () => {
    expect(renderMaskedValues(values, 'env')).toBe(
      [
        'API_URL=http://localhost:3000',
        'API_PORT=3000',
        'DEBUG=false',
        `GREETING='hello "world"'`,
        "PRICE='$5'",
        String.raw`QUOTE="it's\nfine"`,
        "STRIPE_SECRET_KEY='sk▒▒▒▒▒'",
        'EMPTY=',
        '',
      ].join('\n'),
    );
  });

  it('renders shell exports with single quotes', () => {
    expect(renderMaskedValues({ A: "it's", B: 'plain' }, 'shell')).toBe(
      "export A='it'\\''s'\nexport B=plain\n",
    );
  });

  it('renders JSON as is', () => {
    expect(renderMaskedValues({ A: 1 }, 'json')).toBe('{\n  "A": 1\n}\n');
  });

  it('prints nothing for an empty config', () => {
    expect(renderMaskedValues({}, 'env')).toBe('');
  });
});

describe('parseLoadOutput', () => {
  it('accepts a JSON object only', () => {
    expect(parseLoadOutput('{"A":"1"}')).toEqual({ A: '1' });
    expect(parseLoadOutput('[1]')).toBeUndefined();
    expect(parseLoadOutput('not json')).toBeUndefined();
  });

  it('skips lines that varlock prints before the JSON object', () => {
    expect(parseLoadOutput('warning: plugin is outdated\n{\n  "A": "1"\n}\n')).toEqual({ A: '1' });
  });

  it('skips lines that varlock prints after the JSON object', () => {
    expect(parseLoadOutput('{\n  "A": "1"\n}\nA new varlock version is available\n')).toEqual({
      A: '1',
    });
    expect(parseLoadOutput('note: cached\n{"A":"1"}\ndone\n')).toEqual({ A: '1' });
  });
});

function graph(config: JsonObject): JsonObject {
  return { config };
}

describe('formatCheckPassMessage', () => {
  it('counts config items', () => {
    expect(formatCheckPassMessage(graph({ A: { value: 1 }, B: { isSensitive: false } }))).toBe(
      'Found no errors in 2 config items (1 has a value)',
    );
    expect(formatCheckPassMessage(graph({ A: { isSensitive: false } }))).toBe(
      'Found no errors in 1 config item (0 have a value)',
    );
    expect(formatCheckPassMessage(undefined)).toBe('Found no errors in the env config');
  });
});

describe('withVarlockDefaults', () => {
  it('turns telemetry off unless the user set the variable', () => {
    expect(withVarlockDefaults({ PATH: '/bin' })).toEqual({
      PATH: '/bin',
      VARLOCK_TELEMETRY_DISABLED: '1',
    });
    const env = { VARLOCK_TELEMETRY_DISABLED: '0' };
    expect(withVarlockDefaults(env)).toBe(env);
  });
});

describe('package lookups', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-dotenv-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('detects .env.schema or a varlock.loadPath in package.json', () => {
    expect(hasDotenvSchema(dir)).toBe(false);
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ varlock: { loadPath: './env/' } }),
    );
    expect(hasDotenvSchema(dir)).toBe(true);
    fs.rmSync(path.join(dir, 'package.json'));
    fs.writeFileSync(path.join(dir, '.env.schema'), '# @defaultSensitive=false\n# ---\n');
    expect(hasDotenvSchema(dir)).toBe(true);
  });

  it('finds the package root by name', () => {
    const pkg = path.join(dir, 'node_modules', 'varlock');
    fs.mkdirSync(path.join(pkg, 'dist', 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"varlock"}');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"app"}');

    expect(findPackageRoot(path.join(pkg, 'dist', 'runtime', 'env.cjs'), 'varlock')).toBe(pkg);
    expect(findPackageRoot(path.join(pkg, 'dist', 'runtime', 'env.cjs'), 'app')).toBe(dir);
    expect(findPackageRoot(path.join(dir, 'file.js'), 'missing')).toBeUndefined();
  });

  it('adds varlock at the bundled version in sorted order, keeping the formatting', () => {
    const file = path.join(dir, 'package.json');
    const original =
      '{\n\t"name": "app",\n\t"dependencies": {\n\t\t"react": "^19.0.0",\n\t\t"zod": "^4.0.0"\n\t}\n}\n';
    fs.writeFileSync(file, original);

    expect(preseedVarlockDependency(dir, '1.25.0')).toBe(original);
    expect(fs.readFileSync(file, 'utf8')).toBe(
      '{\n\t"name": "app",\n\t"dependencies": {\n\t\t"react": "^19.0.0",\n\t\t"varlock": "1.25.0",\n\t\t"zod": "^4.0.0"\n\t}\n}\n',
    );
  });

  it('adds a dependencies field when there is none', () => {
    fs.writeFileSync(path.join(dir, 'package.json'), '{\n  "name": "app"\n}\n');

    expect(preseedVarlockDependency(dir, '1.25.0')).toBe('{\n  "name": "app"\n}\n');
    expect(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).toBe(
      '{\n  "name": "app",\n  "dependencies": {\n    "varlock": "1.25.0"\n  }\n}\n',
    );
  });

  it('finds vite-plus in node_modules of the directory or a parent', () => {
    const app = path.join(dir, 'packages', 'app');
    fs.mkdirSync(app, { recursive: true });
    expect(hasVitePlusInstalled(app)).toBe(false);
    fs.mkdirSync(path.join(dir, 'node_modules', 'vite-plus'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'vite-plus', 'package.json'), '{}');
    expect(hasVitePlusInstalled(app)).toBe(true);
  });

  it('leaves an existing varlock dependency and a missing package.json alone', () => {
    expect(preseedVarlockDependency(dir, '1.25.0')).toBeUndefined();
    const content = JSON.stringify({ dependencies: { varlock: '^1.20.0' } });
    fs.writeFileSync(path.join(dir, 'package.json'), content);

    expect(preseedVarlockDependency(dir, '1.25.0')).toBeUndefined();
    expect(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).toBe(content);
  });
});
