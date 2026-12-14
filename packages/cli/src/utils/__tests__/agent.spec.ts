import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';

// oxlint-disable-next-line import/no-namespace -- The spies replace individual exports on the prompt module.
import * as prompts from '@voidzero-dev/vite-plus-prompts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  COPILOT_SETUP_WORKFLOW_PATH,
  detectExistingAgentTargetPaths,
  hasExistingAgentInstructions,
  replaceMarkedAgentInstructionsSection,
  resolveAgentOptions,
  resolveAgentTargetPaths,
  selectAgentTargetPaths,
  selectAgentTargets,
  writeAgentInstructions,
  writeCopilotSetupWorkflow,
} from '../agent.ts';
import { SETUP_VP_VERSION } from '../constants.ts';
import { pkgRoot } from '../path.ts';

type MockNode =
  | { kind: 'dir' }
  | { kind: 'file'; content: string }
  | { kind: 'symlink'; target: string };

function enoent(filePath: fs.PathLike) {
  return Object.assign(new Error(`ENOENT: no such file "${String(filePath)}"`), { code: 'ENOENT' });
}

class InMemoryFs {
  private readonly nodes = new Map<string, MockNode>();

  constructor() {
    this.ensureDirectory(path.parse(process.cwd()).root);
  }

  // Like fs.existsSync, follows symlinks: a dangling symlink does not exist.
  existsSync(filePath: fs.PathLike): boolean {
    try {
      this.resolvePath(filePath);
      return true;
    } catch {
      return false;
    }
  }

  lstatSync(filePath: fs.PathLike): fs.Stats {
    const node = this.getNode(filePath);
    const stats: fs.Stats = Object.create(fs.Stats.prototype);
    stats.isSymbolicLink = () => node.kind === 'symlink';
    return stats;
  }

  async lstat(filePath: fs.PathLike): Promise<fs.Stats> {
    return this.lstatSync(filePath);
  }

  async mkdir(dirPath: fs.PathLike, options: { recursive: true }): Promise<void> {
    if (!options.recursive) {
      throw new Error('Only recursive mkdir is supported in tests');
    }
    this.ensureDirectory(this.normalize(dirPath));
  }

  async readFile(filePath: fs.PathLike): Promise<string> {
    const resolvedPath = this.resolvePath(filePath);
    const node = this.nodes.get(resolvedPath);
    if (!node || node.kind !== 'file') {
      throw enoent(filePath);
    }
    return node.content;
  }

  async writeFile(filePath: fs.PathLike, content: string): Promise<void> {
    const resolvedPath = this.resolvePathForWrite(filePath);
    this.ensureDirectory(path.dirname(resolvedPath));
    this.nodes.set(resolvedPath, { kind: 'file', content });
  }

  async appendFile(filePath: fs.PathLike, content: string): Promise<void> {
    const resolvedPath = this.resolvePathForWrite(filePath);
    this.ensureDirectory(path.dirname(resolvedPath));
    const existing = this.nodes.get(resolvedPath);
    if (!existing) {
      this.nodes.set(resolvedPath, { kind: 'file', content });
      return;
    }
    if (existing.kind !== 'file') {
      throw new Error(`EISDIR: cannot append to non-file "${String(filePath)}"`);
    }
    existing.content += content;
  }

  async realpath(filePath: fs.PathLike): Promise<string> {
    return this.resolvePath(filePath);
  }

  async symlink(target: string, filePath: fs.PathLike): Promise<void> {
    const normalizedPath = this.normalize(filePath);
    if (this.nodes.has(normalizedPath)) {
      throw Object.assign(new Error(`EEXIST: file already exists "${String(filePath)}"`), {
        code: 'EEXIST',
      });
    }
    this.ensureDirectory(path.dirname(normalizedPath));
    this.nodes.set(normalizedPath, { kind: 'symlink', target });
  }

  async readlink(filePath: fs.PathLike): Promise<string> {
    const node = this.getNode(filePath);
    if (node.kind !== 'symlink') {
      throw new Error(`EINVAL: not a symlink "${String(filePath)}"`);
    }
    return node.target;
  }

  async unlink(filePath: fs.PathLike): Promise<void> {
    const normalizedPath = this.normalize(filePath);
    if (!this.nodes.has(normalizedPath)) {
      throw enoent(filePath);
    }
    this.nodes.delete(normalizedPath);
  }

  readFileSync(filePath: fs.PathLike): string {
    const resolvedPath = this.resolvePath(filePath);
    const node = this.nodes.get(resolvedPath);
    if (!node || node.kind !== 'file') {
      throw enoent(filePath);
    }
    return node.content;
  }

  isSymlink(filePath: string): boolean {
    return this.lstatSync(filePath).isSymbolicLink();
  }

  readlinkSync(filePath: string): string {
    const node = this.getNode(filePath);
    if (node.kind !== 'symlink') {
      throw new Error(`EINVAL: not a symlink "${filePath}"`);
    }
    return node.target;
  }

  async readText(filePath: string): Promise<string> {
    return this.readFile(filePath);
  }

  private normalize(filePath: fs.PathLike): string {
    return path.resolve(String(filePath));
  }

  private getNode(filePath: fs.PathLike): MockNode {
    const normalizedPath = this.normalize(filePath);
    const node = this.nodes.get(normalizedPath);
    if (!node) {
      throw enoent(filePath);
    }
    return node;
  }

  private ensureDirectory(dirPath: string): void {
    const normalizedPath = path.resolve(dirPath);
    const root = path.parse(normalizedPath).root;
    let current = root;
    this.nodes.set(root, { kind: 'dir' });

    const segments = path.relative(root, normalizedPath).split(path.sep).filter(Boolean);
    for (const segment of segments) {
      current = path.join(current, segment);
      const node = this.nodes.get(current);
      if (!node) {
        this.nodes.set(current, { kind: 'dir' });
        continue;
      }
      if (node.kind !== 'dir') {
        throw new Error(`ENOTDIR: "${current}" is not a directory`);
      }
    }
  }

  private resolvePath(filePath: fs.PathLike): string {
    let current = this.normalize(filePath);
    const visited = new Set<string>();

    while (true) {
      const node = this.nodes.get(current);
      if (!node) {
        throw enoent(filePath);
      }
      if (node.kind !== 'symlink') {
        return current;
      }
      if (visited.has(current)) {
        throw new Error(`ELOOP: too many symlink levels "${String(filePath)}"`);
      }
      visited.add(current);
      current = path.resolve(path.dirname(current), node.target);
    }
  }

  private resolvePathForWrite(filePath: fs.PathLike): string {
    const normalizedPath = this.normalize(filePath);
    const node = this.nodes.get(normalizedPath);
    if (node?.kind === 'symlink') {
      return path.resolve(path.dirname(normalizedPath), node.target);
    }
    return normalizedPath;
  }
}

const AGENT_TEMPLATE = ['<!--VITE PLUS START-->', 'template block', '<!--VITE PLUS END-->'].join(
  '\n',
);

function mockPath(value: fs.PathLike | number | { fd: number }): fs.PathLike {
  if (typeof value === 'number' || (typeof value === 'object' && 'fd' in value)) {
    throw new TypeError('The in-memory file system requires a path');
  }
  return value;
}

let mockFs: InMemoryFs;
let projectIndex = 0;

beforeEach(async () => {
  vi.spyOn(prompts.log, 'message').mockImplementation(() => {});

  mockFs = new InMemoryFs();
  projectIndex = 0;

  vi.spyOn(fs, 'existsSync').mockImplementation((filePath) => mockFs.existsSync(filePath));
  vi.spyOn(fs, 'lstatSync').mockImplementation((filePath) => mockFs.lstatSync(filePath));
  vi.spyOn(fs, 'readFileSync').mockImplementation((filePath) =>
    mockFs.readFileSync(mockPath(filePath)),
  );

  vi.spyOn(fsPromises, 'appendFile').mockImplementation(async (filePath, data) =>
    mockFs.appendFile(mockPath(filePath), String(data)),
  );
  vi.spyOn(fsPromises, 'lstat').mockImplementation(async (filePath) => mockFs.lstat(filePath));
  vi.spyOn(fsPromises, 'mkdir').mockImplementation(async (filePath, options) => {
    if (!options || typeof options !== 'object' || options.recursive !== true) {
      throw new TypeError('The in-memory file system requires recursive mkdir');
    }
    await mockFs.mkdir(filePath, { recursive: true });
    return undefined;
  });
  vi.spyOn(fsPromises, 'readFile').mockImplementation(async (filePath) =>
    mockFs.readFile(mockPath(filePath)),
  );
  vi.spyOn(fsPromises, 'readlink').mockImplementation(async (filePath) =>
    mockFs.readlink(filePath),
  );
  vi.spyOn(fsPromises, 'realpath').mockImplementation(async (filePath) =>
    mockFs.realpath(filePath),
  );
  vi.spyOn(fsPromises, 'symlink').mockImplementation(async (target, filePath) => {
    await mockFs.symlink(String(target), filePath);
  });
  vi.spyOn(fsPromises, 'unlink').mockImplementation(async (filePath) => {
    await mockFs.unlink(filePath);
  });
  vi.spyOn(fsPromises, 'writeFile').mockImplementation(async (filePath, data) => {
    if (typeof data !== 'string') {
      throw new TypeError('The in-memory file system expects UTF-8 text');
    }
    await mockFs.writeFile(mockPath(filePath), data);
  });

  await mockFs.writeFile(path.join(pkgRoot, 'AGENTS.template.md'), AGENT_TEMPLATE);
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function createProjectDir() {
  const dir = path.join(pkgRoot, '__virtual__', `project-${projectIndex++}`);
  await mockFs.mkdir(dir, { recursive: true });
  return dir;
}

describe('resolveAgentTargetPaths', () => {
  it('resolves legacy agent names and deduplicates target paths', () => {
    expect(resolveAgentTargetPaths('claude,amp,opencode,chatgpt')).toEqual([
      'CLAUDE.md',
      'AGENTS.md',
    ]);
  });

  it('resolves file names directly', () => {
    expect(
      resolveAgentTargetPaths(['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md']),
    ).toEqual(['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md']);
  });

  it('resolves repeated --agent values and trims whitespace', () => {
    expect(resolveAgentTargetPaths([' claude ', ' amp, opencode ', 'codex'])).toEqual([
      'CLAUDE.md',
      'AGENTS.md',
    ]);
  });

  it('falls back to AGENTS.md when no valid agents are provided', () => {
    expect(resolveAgentTargetPaths()).toEqual(['AGENTS.md']);
    expect(resolveAgentTargetPaths(' , , ')).toEqual(['AGENTS.md']);
  });
});

describe('resolveAgentOptions', () => {
  it('resolves explicit selections to supported agent options', () => {
    expect(resolveAgentOptions(['agents', 'copilot']).map((agent) => agent.id)).toEqual([
      'agents',
      'copilot',
    ]);
    expect(resolveAgentOptions('github-copilot').map((agent) => agent.id)).toEqual(['copilot']);
    expect(resolveAgentOptions('.github/copilot-instructions.md').map((agent) => agent.id)).toEqual(
      ['copilot'],
    );
  });

  it('falls back to AGENTS.md for default or unknown selections', () => {
    expect(resolveAgentOptions().map((agent) => agent.id)).toEqual(['agents']);
    expect(resolveAgentOptions('unknown-agent').map((agent) => agent.id)).toEqual(['agents']);
  });
});

describe('selectAgentTargets', () => {
  it('returns selected agent options from CLI input', async () => {
    await expect(
      selectAgentTargets({
        interactive: false,
        agent: ['agents', 'copilot'],
        onCancel: vi.fn<() => void>(),
      }),
    ).resolves.toMatchObject({
      targetPaths: ['AGENTS.md', '.github/copilot-instructions.md'],
      selectedAgents: [{ id: 'agents' }, { id: 'copilot' }],
    });
  });

  it('does not treat defaults as explicit Copilot selection', async () => {
    await expect(
      selectAgentTargets({
        interactive: false,
        onCancel: vi.fn<() => void>(),
      }),
    ).resolves.toMatchObject({
      targetPaths: ['AGENTS.md'],
      selectedAgents: [{ id: 'agents' }],
    });
  });

  it('returns selected agent options from interactive selections', async () => {
    vi.spyOn(prompts, 'multiselect').mockResolvedValue(['agents', 'copilot']);

    await expect(
      selectAgentTargets({
        interactive: true,
        onCancel: vi.fn<() => void>(),
      }),
    ).resolves.toMatchObject({
      targetPaths: ['AGENTS.md', '.github/copilot-instructions.md'],
      selectedAgents: [{ id: 'agents' }, { id: 'copilot' }],
    });
  });
});

describe('selectAgentTargetPaths', () => {
  it('prompts with file-based targets and agent hints', async () => {
    const multiselectSpy = vi.spyOn(prompts, 'multiselect').mockResolvedValue(['agents', 'gemini']);

    await expect(
      selectAgentTargetPaths({
        interactive: true,
        onCancel: vi.fn<() => void>(),
      }),
    ).resolves.toEqual(['AGENTS.md', 'GEMINI.md']);

    expect(multiselectSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining(
          'Which coding agent instruction files should Vite+ create?',
        ),
        initialValues: ['agents'],
        options: expect.arrayContaining([
          expect.objectContaining({
            label: 'AGENTS.md',
            value: 'agents',
            hint: expect.stringContaining('Claude Code, Codex'),
          }),
          expect.objectContaining({
            label: 'GEMINI.md',
            value: 'gemini',
            hint: 'Gemini CLI',
          }),
        ]),
      }),
    );
    expect(multiselectSpy.mock.calls[0][0].options).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ value: 'claude' })]),
    );
  });
});

describe('detectExistingAgentTargetPaths', () => {
  it('detects all existing regular agent files', async () => {
    const dir = await createProjectDir();
    await mockFs.writeFile(path.join(dir, 'AGENTS.md'), '# Agents');
    await mockFs.writeFile(path.join(dir, 'CLAUDE.md'), '# Claude');

    expect(detectExistingAgentTargetPaths(dir)).toEqual(['AGENTS.md', 'CLAUDE.md']);
  });

  it('ignores symlinked agent files', async () => {
    const dir = await createProjectDir();
    await mockFs.writeFile(path.join(dir, 'AGENTS.md'), '# Agents');
    await mockFs.symlink('AGENTS.md', path.join(dir, 'CLAUDE.md'));

    expect(detectExistingAgentTargetPaths(dir)).toEqual(['AGENTS.md']);
  });
});

describe('replaceMarkedAgentInstructionsSection', () => {
  it('replaces the marker block when markers are present in both files', () => {
    const existing = [
      '# Local instructions',
      '<!--VITE PLUS START-->',
      'old block',
      '<!--VITE PLUS END-->',
      '# Footer',
    ].join('\n');
    const incoming = ['<!--VITE PLUS START-->', 'new block', '<!--VITE PLUS END-->'].join('\n');

    expect(replaceMarkedAgentInstructionsSection(existing, incoming)).toBe(
      [
        '# Local instructions',
        '<!--VITE PLUS START-->',
        'new block',
        '<!--VITE PLUS END-->',
        '# Footer',
      ].join('\n'),
    );
  });

  it('returns undefined when markers are missing in existing content', () => {
    expect(
      replaceMarkedAgentInstructionsSection(
        'no markers here',
        '<!--VITE PLUS START-->\nnew\n<!--VITE PLUS END-->',
      ),
    ).toBeUndefined();
  });
});

describe('writeAgentInstructions symlink behavior', () => {
  it('links non-standard agent files to AGENTS.md when AGENTS.md is selected', async () => {
    const dir = await createProjectDir();

    await writeAgentInstructions({
      projectRoot: dir,
      targetPaths: ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.github/copilot-instructions.md'],
      interactive: false,
    });

    expect(mockFs.isSymlink(path.join(dir, 'AGENTS.md'))).toBe(false);
    expect(mockFs.isSymlink(path.join(dir, 'CLAUDE.md'))).toBe(true);
    expect(mockFs.readlinkSync(path.join(dir, 'CLAUDE.md'))).toBe('AGENTS.md');
    expect(mockFs.isSymlink(path.join(dir, 'GEMINI.md'))).toBe(true);
    expect(mockFs.readlinkSync(path.join(dir, 'GEMINI.md'))).toBe('AGENTS.md');
    expect(mockFs.isSymlink(path.join(dir, '.github/copilot-instructions.md'))).toBe(true);
    expect(mockFs.readlinkSync(path.join(dir, '.github/copilot-instructions.md'))).toBe(
      path.join('..', 'AGENTS.md'),
    );
  });

  it('falls back to copy when symlink throws EPERM (Windows without admin)', async () => {
    const dir = await createProjectDir();
    const symlinkSpy = vi.spyOn(fsPromises, 'symlink');
    const copyFileSpy = vi.spyOn(fsPromises, 'copyFile').mockResolvedValue(undefined);

    // Make symlink throw EPERM (Windows behavior without admin privileges)
    symlinkSpy.mockRejectedValue(
      Object.assign(new Error('EPERM: operation not permitted, symlink'), { code: 'EPERM' }),
    );

    await writeAgentInstructions({
      projectRoot: dir,
      targetPaths: ['AGENTS.md', 'CLAUDE.md', '.github/copilot-instructions.md'],
      interactive: false,
    });

    // AGENTS.md should be written as a regular file (not symlinked)
    expect(mockFs.existsSync(path.join(dir, 'AGENTS.md'))).toBe(true);

    // Non-standard paths should fall back to copyFile since symlink failed
    expect(copyFileSpy).toHaveBeenCalledWith(
      path.join(dir, 'AGENTS.md'),
      path.join(dir, 'CLAUDE.md'),
    );
    expect(copyFileSpy).toHaveBeenCalledWith(
      path.join(dir, 'AGENTS.md'),
      path.join(dir, '.github', 'copilot-instructions.md'),
    );
  });

  it('relinks a dangling agent file symlink to AGENTS.md', async () => {
    const dir = await createProjectDir();
    const claudePath = path.join(dir, 'CLAUDE.md');
    await mockFs.symlink(path.join('..', 'shared', 'CLAUDE.md'), claudePath);
    expect(mockFs.existsSync(claudePath)).toBe(false);

    await writeAgentInstructions({
      projectRoot: dir,
      targetPaths: ['AGENTS.md', 'CLAUDE.md'],
      interactive: false,
    });

    expect(mockFs.isSymlink(claudePath)).toBe(true);
    expect(mockFs.readlinkSync(claudePath)).toBe('AGENTS.md');
    expect(await mockFs.readText(claudePath)).toContain('template block');
  });

  it('does not replace existing non-symlink files with symlinks', async () => {
    const dir = await createProjectDir();
    const existingClaude = path.join(dir, 'CLAUDE.md');
    await mockFs.writeFile(existingClaude, 'existing claude instructions');

    await writeAgentInstructions({
      projectRoot: dir,
      targetPaths: ['AGENTS.md', 'CLAUDE.md'],
      interactive: false,
    });

    expect(mockFs.isSymlink(existingClaude)).toBe(false);
    expect(await mockFs.readText(existingClaude)).toBe('existing claude instructions');
    expect(mockFs.existsSync(path.join(dir, 'AGENTS.md'))).toBe(true);
  });

  it('silently updates marker blocks without prompting in interactive mode', async () => {
    const dir = await createProjectDir();
    const targetPath = path.join(dir, 'AGENTS.md');
    const existing = [
      '# Local',
      '<!--VITE PLUS START-->',
      'old block',
      '<!--VITE PLUS END-->',
    ].join('\n');
    await mockFs.writeFile(targetPath, existing);

    const selectSpy = vi.spyOn(prompts, 'select');
    const successSpy = vi.spyOn(prompts.log, 'success');

    await writeAgentInstructions({
      projectRoot: dir,
      targetPaths: ['AGENTS.md'],
      interactive: true,
    });

    expect(selectSpy).not.toHaveBeenCalled();
    expect(await mockFs.readText(targetPath)).toContain('template block');
    expect(successSpy).not.toHaveBeenCalledWith('Updated agent instructions in AGENTS.md');
  });
});

describe('writeCopilotSetupWorkflow', () => {
  it('writes the Copilot setup workflow without overwriting existing files', async () => {
    const dir = await createProjectDir();

    await writeCopilotSetupWorkflow({ projectRoot: dir });

    const workflowPath = path.join(dir, COPILOT_SETUP_WORKFLOW_PATH);
    const content = await mockFs.readText(workflowPath);
    expect(content).toContain('copilot-setup-steps:');
    expect(content).toContain('runs-on: ubuntu-latest');
    expect(content).toContain('persist-credentials: false');
    expect(content).toContain('uses: actions/checkout@v6');
    expect(content).toContain(`uses: voidzero-dev/setup-vp@${SETUP_VP_VERSION}`);
    expect(content).toContain('run-install: true');
    expect(content).toContain('- .github/workflows/copilot-setup-steps.yml');

    await mockFs.writeFile(workflowPath, 'custom workflow');
    await writeCopilotSetupWorkflow({ projectRoot: dir });

    expect(await mockFs.readText(workflowPath)).toBe('custom workflow');
  });

  it('suppresses logs in silent mode', async () => {
    const dir = await createProjectDir();
    const successSpy = vi.spyOn(prompts.log, 'success');

    await writeCopilotSetupWorkflow({ projectRoot: dir, silent: true });

    expect(successSpy).not.toHaveBeenCalled();
  });
});

describe('hasExistingAgentInstructions', () => {
  it('returns true when an agent file has start marker', async () => {
    const dir = await createProjectDir();
    await mockFs.writeFile(
      path.join(dir, 'AGENTS.md'),
      '<!--VITE PLUS START-->\ncontent\n<!--VITE PLUS END-->',
    );
    expect(hasExistingAgentInstructions(dir)).toBe(true);
  });

  it('returns true when CLAUDE.md has start marker', async () => {
    const dir = await createProjectDir();
    await mockFs.writeFile(
      path.join(dir, 'CLAUDE.md'),
      '<!--VITE PLUS START-->\ncontent\n<!--VITE PLUS END-->',
    );
    expect(hasExistingAgentInstructions(dir)).toBe(true);
  });

  it('returns false when files exist without markers', async () => {
    const dir = await createProjectDir();
    await mockFs.writeFile(path.join(dir, 'AGENTS.md'), '# No markers here');
    expect(hasExistingAgentInstructions(dir)).toBe(false);
  });

  it('returns false when no files exist', async () => {
    const dir = await createProjectDir();
    expect(hasExistingAgentInstructions(dir)).toBe(false);
  });
});
