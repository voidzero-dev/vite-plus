import { describe, expect, it } from 'vitest';

import type { CliParseError } from '../../binding/index.js';
import {
  parseConfigArgs,
  parseCreateArgs,
  parseDotenvArgs,
  parseHooksArgs,
  parseMigrateArgs,
  parseStagedArgs,
} from '../../binding/index.js';

function expectParsed<T>(outcome: { status: string; value?: T }): T {
  expect(outcome.status).toBe('ok');
  if (outcome.status !== 'ok' || outcome.value === undefined) {
    throw new Error(`The parser returned ${outcome.status}.`);
  }
  return outcome.value;
}

function expectParseError(outcome: { status: string; error?: CliParseError }): CliParseError {
  expect(outcome.status).toBe('error');
  if (outcome.status !== 'error' || outcome.error === undefined) {
    throw new Error(`The parser returned ${outcome.status}.`);
  }
  return outcome.error;
}

function expectExit(outcome: { status: string; code?: number }): void {
  expect(outcome).toEqual({ status: 'exit', code: 0 });
}

describe('JavaScript command NAPI arguments', () => {
  it('returns staged field names and only explicit values', () => {
    expect(
      expectParsed(
        parseStagedArgs(['--allow-empty', '--concurrent=2', '--diff-filter', 'ACMR', '--no-stash']),
      ),
    ).toEqual({ allowEmpty: true, concurrent: 2, diffFilter: 'ACMR', stash: false });
    expect(expectParsed(parseStagedArgs([]))).toEqual({});
  });

  it('returns staged values for each short option', () => {
    expect(expectParsed(parseStagedArgs(['-p', '2', '-d', '-q', '-r', '-v']))).toEqual({
      concurrent: 2,
      debug: true,
      quiet: true,
      relative: true,
      verbose: true,
    });
  });

  it('returns config field names and only explicit values', () => {
    expect(
      expectParsed(parseConfigArgs(['--hooks-dir', '.custom', '--hooks', '--no-agent'])),
    ).toEqual({ hooksDir: '.custom', hooks: true, agent: false });
    expect(expectParsed(parseConfigArgs([]))).toEqual({});
  });

  it('returns a typed hooks subcommand', () => {
    expect(expectParsed(parseHooksArgs(['enable', '--hooks-dir', '.custom']))).toEqual({
      command: 'enable',
      hooksDir: '.custom',
      replaceHusky: false,
    });
    expect(expectParsed(parseHooksArgs(['enable', '--replace-husky']))).toEqual({
      command: 'enable',
      replaceHusky: true,
    });
  });

  it('returns dotenv subcommands with defaults for every field', () => {
    expect(expectParsed(parseDotenvArgs(['print', '--format', 'json', '--env', 'test']))).toEqual({
      command: 'print',
      env: 'test',
      format: 'json',
      reveal: false,
      targets: [],
      staged: false,
      includeIgnored: false,
      interactive: true,
      execCommand: [],
      redact: true,
      keychainArgs: [],
    });
    const exec = ['exec', '--env', 'test', '--no-redact', '--', 'node', '-h'];
    expect(expectParsed(parseDotenvArgs(exec))).toMatchObject({
      env: 'test',
      execCommand: ['node', '-h'],
      redact: false,
    });
  });

  it('keeps migrate runtime defaults out of Rust', () => {
    expect(expectParsed(parseMigrateArgs(['project', '--no-interactive', '--no-hooks']))).toEqual({
      path: 'project',
      hooks: false,
      interactive: false,
    });
    expect(expectParsed(parseMigrateArgs([]))).toEqual({});
    expect(expectParsed(parseMigrateArgs(['--strict']))).toEqual({ strict: true });
  });

  it('returns validated create values and exact template arguments', () => {
    expect(
      expectParsed(
        parseCreateArgs([
          'vite',
          '--package-manager',
          'pnpm',
          '--no-agent',
          '--',
          '--template',
          'react-ts',
          '--',
        ]),
      ),
    ).toEqual({
      templateName: 'vite',
      agent: false,
      packageManager: 'pnpm',
      templateArgs: ['--template', 'react-ts', '--'],
    });
  });

  it.each([
    ['config', () => parseConfigArgs(['--no-hooks-dir'])],
    ['hooks', () => parseHooksArgs(['enable', '--no-hooks-dir'])],
    ['dotenv', () => parseDotenvArgs(['check', '--reveal'])],
    ['migrate', () => parseMigrateArgs(['--no-full'])],
    ['create', () => parseCreateArgs(['--all'])],
  ])('returns strict errors for %s', (_command, parse) => {
    expect(expectParseError(parse()).kind).toBe('unknown-argument');
  });

  it.each([
    ['staged', () => parseStagedArgs(['-h'])],
    ['config', () => parseConfigArgs(['-h'])],
    ['hooks', () => parseHooksArgs(['-h'])],
    ['hooks without a subcommand', () => parseHooksArgs([])],
    ['dotenv', () => parseDotenvArgs(['-h'])],
    ['dotenv without a subcommand', () => parseDotenvArgs([])],
    ['migrate', () => parseMigrateArgs(['-h'])],
    ['create', () => parseCreateArgs(['-h'])],
  ])('returns a successful help exit for %s', (_command, parse) => {
    expectExit(parse());
  });
});
