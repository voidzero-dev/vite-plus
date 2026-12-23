import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { executeBuiltinTemplate } from '../templates/builtin.ts';
import { runRemoteTemplateCommand } from '../templates/remote.ts';
import { BuiltinTemplate } from '../templates/types.ts';
import { makeWorkspaceInfo } from './workspace-fixture.ts';

const { mockLogError } = vi.hoisted(() => ({ mockLogError: vi.fn<(message: string) => void>() }));

vi.mock('../templates/remote.ts', () => ({
  runRemoteTemplateCommand: vi.fn<typeof runRemoteTemplateCommand>(),
}));

vi.mock('@voidzero-dev/vite-plus-prompts', () => ({
  log: { error: mockLogError },
}));

const workspaceInfo = makeWorkspaceInfo('/tmp/workspace');

const baseTemplateInfo = {
  packageName: 'wage-meeting',
  targetDir: 'wage-meeting',
  args: [],
  envs: {},
  type: 'builtin' as const,
  interactive: false,
};

describe('executeBuiltinTemplate', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns exitCode 1 for unknown vite: template', async () => {
    const result = await executeBuiltinTemplate(workspaceInfo, {
      ...baseTemplateInfo,
      command: 'vite:test',
    });

    expect(result.exitCode).toBe(1);
    expect(runRemoteTemplateCommand).not.toHaveBeenCalled();
  });

  it('shows error message with template name and --list hint', async () => {
    await executeBuiltinTemplate(workspaceInfo, {
      ...baseTemplateInfo,
      command: 'vite:unknown',
    });

    expect(mockLogError).toHaveBeenCalledOnce();
    const message = mockLogError.mock.calls[0][0];
    expect(message).toContain('vite:unknown');
    expect(message).toContain('vp create --list');
  });

  it('does not show error message in silent mode', async () => {
    await executeBuiltinTemplate(
      workspaceInfo,
      { ...baseTemplateInfo, command: 'vite:test' },
      { silent: true },
    );

    expect(mockLogError).not.toHaveBeenCalled();
  });

  it.each([BuiltinTemplate.application, BuiltinTemplate.library])(
    'ignores coverage in %s',
    async (command) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-builtin-'));
      try {
        const projectDir = path.join(directory, baseTemplateInfo.targetDir);
        const gitignorePath = path.join(projectDir, '.gitignore');
        fs.mkdirSync(projectDir);
        fs.writeFileSync(path.join(projectDir, 'package.json'), '{}');
        fs.writeFileSync(gitignorePath, 'dist\n');
        vi.mocked(runRemoteTemplateCommand).mockResolvedValueOnce({ exitCode: 0 });

        const result = await executeBuiltinTemplate(makeWorkspaceInfo(directory), {
          ...baseTemplateInfo,
          args: [],
          command,
        });

        expect(result.exitCode).toBe(0);
        expect(fs.readFileSync(gitignorePath, 'utf8')).toBe('dist\n/coverage/\n');
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
