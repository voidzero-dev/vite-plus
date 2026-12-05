import { describe, expect, it } from 'vitest';

import { newStatusEntries, parseGitStatus, withGitConfig } from '../transition.ts';

describe('parseGitStatus', () => {
  it('parses NUL-separated porcelain entries', () => {
    const output = [
      ' M package.json',
      '?? .vscode/extensions.json',
      ' D old config.json',
      'R  tsconfig.base.json',
      'tsconfig.json',
      '',
    ].join('\0');

    expect(parseGitStatus(output)).toEqual([
      { code: ' M', path: 'package.json' },
      { code: '??', path: '.vscode/extensions.json' },
      { code: ' D', path: 'old config.json' },
      { code: 'R ', path: 'tsconfig.base.json', originalPath: 'tsconfig.json' },
    ]);
  });

  it('returns no entries for a clean tree', () => {
    expect(parseGitStatus('')).toEqual([]);
  });
});

describe('newStatusEntries', () => {
  it('leaves out changes that existed before the generator ran', () => {
    const before = parseGitStatus([' M README.md', '?? notes.md', ''].join('\0'));
    const after = parseGitStatus(
      [' M README.md', ' M package.json', '?? notes.md', '?? tsconfig.json', ''].join('\0'),
    );

    expect(newStatusEntries(before, after)).toEqual([
      { code: ' M', path: 'package.json' },
      { code: '??', path: 'tsconfig.json' },
    ]);
  });
});

describe('withGitConfig', () => {
  it('appends to git config entries from the environment', () => {
    expect(withGitConfig({ PATH: '/bin' }, 'core.hooksPath', '/tmp/hooks')).toEqual({
      PATH: '/bin',
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/tmp/hooks',
    });
    expect(
      withGitConfig(
        { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'test' },
        'core.hooksPath',
        '/tmp/hooks',
      ),
    ).toMatchObject({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'user.name',
      GIT_CONFIG_KEY_1: 'core.hooksPath',
      GIT_CONFIG_VALUE_1: '/tmp/hooks',
    });
  });
});
