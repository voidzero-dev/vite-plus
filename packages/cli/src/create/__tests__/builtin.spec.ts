import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { executeBuiltinTemplate } from '../templates/builtin.ts';
import { runRemoteTemplateCommand } from '../templates/remote.ts';
import { BuiltinTemplate } from '../templates/types.ts';
import { makeWorkspaceInfo } from './workspace-fixture.ts';

vi.mock('../templates/remote.ts', () => ({
  runRemoteTemplateCommand: vi.fn<typeof runRemoteTemplateCommand>(),
}));

const baseTemplateInfo = {
  packageName: 'wage-meeting',
  targetDir: 'wage-meeting',
  args: [],
  envs: {},
  type: 'builtin' as const,
  interactive: false,
};

describe('executeBuiltinTemplate', () => {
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
