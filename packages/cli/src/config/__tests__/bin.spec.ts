import { beforeEach, expect, it, vi } from 'vitest';

import type { parseConfigArgs as parseConfigArgsImplementation } from '../../../binding/index.js';
import type { updateExistingAgentInstructions as updateExistingAgentInstructionsImplementation } from '../../utils/agent.ts';
import type {
  defaultInteractive as defaultInteractiveImplementation,
  promptGitHooks as promptGitHooksImplementation,
} from '../../utils/prompts.ts';
import type {
  log as logImplementation,
  printHeader as printHeaderImplementation,
} from '../../utils/terminal.ts';
import type {
  install as installImplementation,
  isGitHooksEnvDisabled as isGitHooksEnvDisabledImplementation,
  isHooksUserDisabled as isHooksUserDisabledImplementation,
  resolveHooksLocation as resolveHooksLocationImplementation,
} from '../hooks.ts';

const agent = vi.hoisted(() => ({
  updateExistingAgentInstructions: vi.fn<typeof updateExistingAgentInstructionsImplementation>(),
}));
const hooks = vi.hoisted(() => ({
  install: vi.fn<typeof installImplementation>(() => ({ message: '', isError: false })),
  isGitHooksEnvDisabled: vi.fn<typeof isGitHooksEnvDisabledImplementation>(() => true),
  isHooksUserDisabled: vi.fn<typeof isHooksUserDisabledImplementation>(() => false),
  resolveHooksLocation: vi.fn<typeof resolveHooksLocationImplementation>(() => {
    throw new Error('git command not found');
  }),
}));
const terminal = vi.hoisted(() => ({
  log: vi.fn<typeof logImplementation>(),
  printHeader: vi.fn<typeof printHeaderImplementation>(),
}));
const binding = vi.hoisted(() => ({
  parseConfigArgs: vi.fn<typeof parseConfigArgsImplementation>(() => ({
    status: 'ok',
    value: { agent: false },
  })),
}));
const prompts = vi.hoisted(() => ({
  defaultInteractive: vi.fn<typeof defaultInteractiveImplementation>(() => false),
  promptGitHooks: vi.fn<typeof promptGitHooksImplementation>(async () => true),
}));

vi.mock('../../../binding/index.js', () => binding);
vi.mock('../../utils/agent.ts', () => agent);
vi.mock('../../utils/prompts.ts', () => prompts);
vi.mock('../../utils/terminal.ts', () => terminal);
vi.mock('../hooks.ts', () => hooks);

const REPO_LOCATION = {
  toplevel: '/missing-repo',
  baseDir: '/missing-repo',
  dir: '.vite-hooks',
  prefix: '',
  target: '.vite-hooks/_',
};

// Run `vp config` with `process.exit` replaced, so a call to it does not stop the test run.
async function runConfig() {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The exit spy must return to keep the test process alive.
  const exit = vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
  try {
    await import('../bin.ts');
    return exit.mock.calls.map(([code]) => code);
  } finally {
    exit.mockRestore();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
});

it('skips Git-backed hook resolution when hooks are disabled by environment', async () => {
  await import('../bin.ts');

  expect(binding.parseConfigArgs).toHaveBeenCalledWith([]);
  expect(hooks.isGitHooksEnvDisabled).toHaveBeenCalledOnce();
  expect(hooks.resolveHooksLocation).not.toHaveBeenCalled();
  expect(hooks.isHooksUserDisabled).not.toHaveBeenCalled();
  expect(hooks.install).not.toHaveBeenCalled();
  expect(terminal.log).toHaveBeenCalledWith('skip install (git hooks disabled)');
});

it('lets install recheck the hooks state after the first-run prompt', async () => {
  hooks.isGitHooksEnvDisabled.mockReturnValueOnce(false);
  hooks.resolveHooksLocation.mockReturnValueOnce(REPO_LOCATION);
  prompts.defaultInteractive.mockReturnValueOnce(true);

  await import('../bin.ts');

  await vi.waitFor(() => expect(hooks.install).toHaveBeenCalledWith(undefined, {}));
  expect(prompts.promptGitHooks).toHaveBeenCalledOnce();
});

it('skips the hooks step and exits 0 when the git binary is missing', async () => {
  hooks.isGitHooksEnvDisabled.mockReturnValueOnce(false);
  hooks.resolveHooksLocation.mockReturnValueOnce({
    message: 'git command not found',
    isError: true,
    reason: 'git-not-found',
  });
  binding.parseConfigArgs.mockReturnValueOnce({ status: 'ok', value: {} });

  const exitCodes = await runConfig();

  expect(terminal.log).toHaveBeenCalledWith('skip install (git command not found)');
  expect(exitCodes).toEqual([]);
  expect(hooks.install).not.toHaveBeenCalled();
  expect(agent.updateExistingAgentInstructions).toHaveBeenCalledWith(process.cwd());
});

it('exits 1 when the hooks directory is not valid', async () => {
  hooks.isGitHooksEnvDisabled.mockReturnValueOnce(false);
  hooks.resolveHooksLocation.mockReturnValueOnce({ message: '.. not allowed', isError: true });
  binding.parseConfigArgs.mockReturnValueOnce({
    status: 'ok',
    value: { hooksDir: '../hooks', agent: false },
  });

  const exitCodes = await runConfig();

  expect(hooks.resolveHooksLocation).toHaveBeenCalledWith('../hooks');
  expect(terminal.log).toHaveBeenCalledWith('.. not allowed');
  expect(exitCodes).toEqual([1]);
});

it('exits 1 when install cannot write the git config', async () => {
  hooks.isGitHooksEnvDisabled.mockReturnValueOnce(false);
  hooks.resolveHooksLocation.mockReturnValueOnce(REPO_LOCATION);
  hooks.install.mockReturnValueOnce({ message: 'failed to set core.hooksPath', isError: true });

  const exitCodes = await runConfig();

  expect(terminal.log).toHaveBeenCalledWith('failed to set core.hooksPath');
  expect(exitCodes).toEqual([1]);
});
