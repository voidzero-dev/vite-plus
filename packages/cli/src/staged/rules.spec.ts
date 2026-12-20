import { describe, expect, it } from 'vite-plus/test';

import type { StagedConfig } from '../staged-config.ts';
import { StagedConfigError, StagedRules } from './rules.ts';

// Gives functions in test configs their parameter types.
function rulesFor(config: StagedConfig): StagedRules {
  return new StagedRules(config);
}

describe('StagedRules', () => {
  it('describes string and array rules without JavaScript callbacks', () => {
    const { rules } = rulesFor({
      '*.ts': 'vp check --fix',
      '*.md': ['vp fmt', ['echo a', 'echo b'], 'git diff --check'],
    });

    expect(rules).toEqual([
      { pattern: '*.ts', steps: [[{ command: 'vp check --fix' }]], dynamic: false },
      {
        pattern: '*.md',
        steps: [
          [{ command: 'vp fmt' }],
          [{ command: 'echo a' }, { command: 'echo b' }],
          [{ command: 'git diff --check' }],
        ],
        dynamic: false,
      },
    ]);
  });

  it('marks rules with functions as dynamic, and a top-level function as `*`', () => {
    expect(rulesFor({ '*.ts': ['vp fmt', () => 'tsc'] }).rules[0].dynamic).toBe(true);
    expect(rulesFor(() => 'tsc').rules).toEqual([{ pattern: '*', steps: [], dynamic: true }]);
  });

  it('rewrites single-value braces and warns, as lint-staged does', () => {
    const staged = rulesFor({ '*.{js}': 'a', '*.{{js,ts}}': 'b', '*.{js,ts}': 'c' });

    expect(staged.rules.map((rule) => rule.pattern)).toEqual(['*.js', '*.{js,ts}', '*.{js,ts}']);
    expect(staged.warnings).toHaveLength(2);
    expect(staged.warnings[0]).toContain('`*.{js}`. Reformatted as: `*.js`');
  });

  it('rejects invalid values with every validation error', () => {
    // Parsed JSON stands in for a config written in JavaScript without types.
    const invalid: unknown = JSON.parse(
      '{ "*.ts": 42, "*.md": [["a", ["too deep"]]], "*.css": { "title": "missing task" } }',
    );
    const create = () => new StagedRules(invalid);

    expect(create).toThrow(StagedConfigError);
    expect(create).toThrow(/Invalid value for '\*\.ts'/);
    expect(create).toThrow(/Invalid value for '\*\.md'/);
    expect(create).toThrow(/Invalid value for '\*\.css'/);
    expect(() => new StagedRules({})).toThrow('should not be empty');
  });

  it('resolves functions with lint-staged nesting: arrays run in order, nested arrays in parallel', async () => {
    const staged = rulesFor({
      '*': [
        'vp fmt',
        (files) => `eslint ${files.join(' ')}`,
        () => ['tsc', 'vitest'],
        ['echo a', () => 'echo b'],
      ],
    });

    expect(await staged.resolveRule(0, ['/r/a.ts'], 1000)).toEqual([
      [{ command: 'vp fmt', appendFiles: true }],
      [{ command: 'eslint /r/a.ts', appendFiles: false }],
      // A function inside the array returns a parallel group, like lint-staged.
      [
        { command: 'tsc', appendFiles: false },
        { command: 'vitest', appendFiles: false },
      ],
      [
        { command: 'echo a', appendFiles: true },
        { command: 'echo b', appendFiles: false },
      ],
    ]);
  });

  it('resolves a top-level function that returns sequential and parallel commands', async () => {
    const staged = rulesFor(async () => ['tsc', ['vitest', 'vp lint']]);

    expect(await staged.resolveRule(0, ['/r/a.ts'], 1000)).toEqual([
      [{ command: 'tsc', appendFiles: false }],
      [
        { command: 'vitest', appendFiles: false },
        { command: 'vp lint', appendFiles: false },
      ],
    ]);
  });

  it('evaluates a function again for each half of the files when its command is too long', async () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const staged = rulesFor({
      '*': (files) => {
        calls.push(files);
        return `lint ${files.join(' ')}`;
      },
    });

    const steps = await staged.resolveRule(0, ['aaaa', 'bbbb', 'cccc', 'dddd'], 15);

    expect(steps).toEqual([
      [{ command: 'lint aaaa bbbb', appendFiles: false }],
      [{ command: 'lint cccc dddd', appendFiles: false }],
    ]);
    expect(calls).toEqual([
      ['aaaa', 'bbbb', 'cccc', 'dddd'],
      ['aaaa', 'bbbb'],
      ['cccc', 'dddd'],
    ]);
  });

  it('rejects function results that nest too deeply', async () => {
    // The config types reject this shape; JavaScript users can still write it.
    const staged = new StagedRules({ '*': [() => [['too', 'deep']]] });

    await expect(staged.resolveRule(0, ['a'], 1000)).rejects.toThrow(StagedConfigError);
  });

  it('runs task objects and reports what they log', async () => {
    const staged = rulesFor({
      '*.ts': {
        title: 'Count files',
        task: (files, { log }) => {
          log('checked %d file(s)', files.length);
        },
      },
      '*.md': {
        title: 'Fail',
        task: () => {
          throw new Error('broken docs');
        },
      },
    });

    expect(staged.rules[0].steps).toEqual([[{ taskId: 0, title: 'Count files' }]]);
    expect(await staged.runTask(0, ['a.ts', 'b.ts'])).toEqual({
      success: true,
      output: 'checked 2 file(s)',
    });
    const failed = await staged.runTask(1, ['a.md']);
    expect(failed.success).toBe(false);
    expect(failed.output).toContain('broken docs');
  });

  it('names the rule when a function command throws', async () => {
    const staged = rulesFor({
      '*.ts': () => {
        throw new TypeError('boom');
      },
    });

    const failure = staged.resolveRule(0, ['a.ts'], 1000);
    await expect(failure).rejects.toThrow(StagedConfigError);
    await expect(failure).rejects.toThrow(
      /The function for '\*\.ts' failed:[\s\S]*TypeError: boom/,
    );
  });

  it('warns about `git add`, which staging makes unnecessary', () => {
    expect(rulesFor({ '*.ts': ['vp fmt', 'git add'] }).warnings).toEqual([
      expect.stringContaining('use `git add` command'),
    ]);
    expect(rulesFor({ '*.ts': 'vp fmt' }).warnings).toEqual([]);
  });
});
