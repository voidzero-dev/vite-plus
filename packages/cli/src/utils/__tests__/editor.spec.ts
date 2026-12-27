import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// oxlint-disable-next-line import/no-namespace -- The spies replace individual exports on the prompt module.
import * as prompts from '@voidzero-dev/vite-plus-prompts';
import type { ParseError } from 'jsonc-parser';
import { parse as parseJsonc } from 'jsonc-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  detectExistingEditors,
  selectEditor,
  selectEditors,
  writeEditorConfigs,
} from '../editor.ts';
import type { JsonObject } from '../json-value.ts';
import { isJsonObject, parseJsonObject } from '../json-value.ts';
import { readJsonFile } from '../json.ts';

function asSettings(value: unknown): JsonObject {
  assert(isJsonObject(value));
  return value;
}

const tempDirs: Array<string> = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vp-editor-config-'));
  tempDirs.push(dir);
  return dir;
}

async function mergeZedSettingsTwice(input: JsonObject | string): Promise<string> {
  const projectRoot = createTempDir();
  const file = path.join(projectRoot, '.zed', 'settings.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, typeof input === 'string' ? input : JSON.stringify(input));

  const options = { projectRoot, editorId: 'zed', interactive: false, silent: true } as const;
  await writeEditorConfigs(options);
  const merged = fs.readFileSync(file, 'utf8');
  await writeEditorConfigs(options);
  expect(fs.readFileSync(file, 'utf8')).toBe(merged);
  return merged;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('selectEditors', () => {
  it('prompts with editor config targets and supports multiple selections', async () => {
    const multiselectSpy = vi.spyOn(prompts, 'multiselect').mockResolvedValue(['vscode', 'zed']);

    await expect(
      selectEditors({
        interactive: true,
      }),
    ).resolves.toEqual(['vscode', 'zed']);

    expect(multiselectSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('Which editors are you using?'),
        initialValues: ['vscode'],
        required: false,
        options: expect.arrayContaining([
          expect.objectContaining({
            label: 'VSCode',
            value: 'vscode',
            hint: '.vscode',
          }),
          expect.objectContaining({
            label: 'Zed',
            value: 'zed',
            hint: '.zed',
          }),
        ]),
      }),
    );
  });

  it('skips editor config selection when no editors are selected', async () => {
    vi.spyOn(prompts, 'multiselect').mockResolvedValue([]);

    await expect(
      selectEditors({
        interactive: true,
      }),
    ).resolves.toBeUndefined();
  });

  it('keeps explicit --editor selection as a single editor', async () => {
    await expect(
      selectEditors({
        interactive: false,
        editor: 'zed',
      }),
    ).resolves.toEqual(['zed']);
  });

  it('resolves --editor intellij to jetbrains and warns about the non-canonical ID used', async () => {
    const warnSpy = vi.spyOn(prompts.log, 'warn').mockImplementation(() => {});

    await expect(
      selectEditors({
        interactive: false,
        editor: 'intellij',
      }),
    ).resolves.toEqual(['jetbrains']);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "--editor intellij was passed; use --editor jetbrains instead, as it's the canonical ID for that editor.",
      ),
    );
  });

  it('resolves --editor webstorm to jetbrains and warns about the non-canonical ID used', async () => {
    const warnSpy = vi.spyOn(prompts.log, 'warn').mockImplementation(() => {});

    await expect(
      selectEditors({
        interactive: false,
        editor: 'webstorm',
      }),
    ).resolves.toEqual(['jetbrains']);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "--editor webstorm was passed; use --editor jetbrains instead, as it's the canonical ID for that editor.",
      ),
    );
  });

  it('warns about an unknown --editor value and lists the supported ones', async () => {
    const warnSpy = vi.spyOn(prompts.log, 'warn').mockImplementation(() => {});

    await expect(
      selectEditors({
        interactive: false,
        editor: 'vscod',
      }),
    ).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledExactlyOnceWith(
      'Unknown editor "vscod". Use vscode, zed, or jetbrains.',
    );
  });

  it('does not show intellij/webstorm aliases as interactive TUI options', async () => {
    const multiselectSpy = vi.spyOn(prompts, 'multiselect').mockResolvedValue(['vscode']);

    await selectEditors({
      interactive: true,
    });

    expect(multiselectSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        options: expect.not.arrayContaining([
          expect.objectContaining({ value: 'intellij' }),
          expect.objectContaining({ value: 'webstorm' }),
        ]),
      }),
    );
  });
});

describe('selectEditor', () => {
  it('resolves --editor intellij to jetbrains and warns about the non-canonical ID used', async () => {
    const warnSpy = vi.spyOn(prompts.log, 'warn').mockImplementation(() => {});

    await expect(
      selectEditor({
        interactive: false,
        editor: 'intellij',
      }),
    ).resolves.toBe('jetbrains');

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "--editor intellij was passed; use --editor jetbrains instead, as it's the canonical ID for that editor.",
      ),
    );
  });
});

describe('detectExistingEditors', () => {
  it('detects multiple existing editor config directories', () => {
    const projectRoot = createTempDir();
    fs.mkdirSync(path.join(projectRoot, '.vscode'), { recursive: true });
    fs.mkdirSync(path.join(projectRoot, '.zed'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, '.vscode', 'settings.json'), '{}');
    fs.writeFileSync(path.join(projectRoot, '.zed', 'settings.json'), '{}');

    expect(detectExistingEditors(projectRoot)).toEqual(['vscode', 'zed']);
  });

  it('returns undefined when no editor config files exist', () => {
    expect(detectExistingEditors(createTempDir())).toBeUndefined();
  });

  it('detects existing jetbrains editor config files', () => {
    const projectRoot = createTempDir();
    fs.mkdirSync(path.join(projectRoot, '.idea'), { recursive: true });
    fs.writeFileSync(path.join(projectRoot, '.idea', 'workspace.xml'), '<project />');

    expect(detectExistingEditors(projectRoot)).toEqual(['jetbrains']);
  });
});

describe('writeEditorConfigs', () => {
  it('writes vscode settings that align formatter config with vite.config.ts', async () => {
    const projectRoot = createTempDir();

    await writeEditorConfigs({
      projectRoot,
      editorId: 'vscode',
      interactive: false,
      silent: true,
    });

    const settings = readJsonFile(path.join(projectRoot, '.vscode', 'settings.json'));

    expect(settings['editor.defaultFormatter']).toBe('oxc.oxc-vscode');
    expect(settings['oxc.disableNestedConfig']).toBe(true);
    expect(settings['oxc.fmt.disableNestedConfig']).toBe(true);
    expect(settings['editor.formatOnSave']).toBe(true);
    expect(settings['npm.scriptRunner']).toBeUndefined();
    for (const lang of ['[javascript]', '[javascriptreact]', '[typescript]', '[typescriptreact]']) {
      expect(settings[lang]).toEqual({ 'editor.defaultFormatter': 'oxc.oxc-vscode' });
    }
  });

  it('explains the Zed fix-all move before merging editor settings', async () => {
    const projectRoot = createTempDir();
    const settings = path.join(projectRoot, '.zed', 'settings.json');
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(settings, '{}');
    const select = vi.spyOn(prompts, 'select').mockResolvedValue('skip');

    await writeEditorConfigs({ projectRoot, editorId: 'zed', interactive: true, silent: true });

    expect(select).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringMatching(
          /old default Oxlint action before Oxfmt.*Custom formatter sequences stay unchanged/,
        ),
        initialValue: 'skip',
      }),
    );
    expect(fs.readFileSync(settings, 'utf8')).toBe('{}');
  });

  it('stops on cancellation instead of skipping a conflicting editor file', async () => {
    const projectRoot = createTempDir();
    const settings = path.join(projectRoot, '.vscode', 'settings.json');
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(settings, '{}');
    vi.spyOn(prompts, 'select').mockResolvedValue(prompts.CANCEL_SYMBOL);
    vi.spyOn(prompts, 'cancel').mockImplementation(() => {});
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exit');
    });

    await expect(
      writeEditorConfigs({ projectRoot, editorId: 'vscode', interactive: true, silent: true }),
    ).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(0);
    expect(fs.readFileSync(settings, 'utf8')).toBe('{}');
  });

  it('merges existing vscode JSONC settings (comments, trailing commas)', async () => {
    const projectRoot = createTempDir();

    const vscodeDir = path.join(projectRoot, '.vscode');
    fs.mkdirSync(vscodeDir, { recursive: true });
    fs.writeFileSync(
      path.join(vscodeDir, 'settings.json'),
      `{
  // JSONC comment
  "npm.scriptRunner": "pnpm",
  "editor.formatOnSave": false,
  "[typescript]": {
    "editor.defaultFormatter": "esbenp.prettier-vscode",
  },
  "editor.codeActionsOnSave": {
    // preserve existing key
    "source.organizeImports": "explicit",
  },
}
`,
      'utf8',
    );

    await writeEditorConfigs({
      projectRoot,
      editorId: 'vscode',
      interactive: false,
      silent: true,
    });

    const resultText = fs.readFileSync(path.join(projectRoot, '.vscode', 'settings.json'), 'utf8');

    // Comments survive the merge
    expect(resultText).toContain('// JSONC comment');
    expect(resultText).toContain('// preserve existing key');

    const settings = asSettings(parseJsonc(resultText));

    // Existing key is preserved (merge never overwrites)
    expect(settings['npm.scriptRunner']).toBe('pnpm');
    expect(settings['editor.formatOnSave']).toBe(false);
    expect(settings['[typescript]']).toEqual({
      'editor.defaultFormatter': 'esbenp.prettier-vscode',
    });

    // New keys are added
    expect(settings['editor.defaultFormatter']).toBe('oxc.oxc-vscode');
    expect(settings['oxc.disableNestedConfig']).toBe(true);
    expect(settings['oxc.fmt.disableNestedConfig']).toBe(true);
    for (const lang of ['[javascript]', '[javascriptreact]', '[typescriptreact]']) {
      expect(settings[lang]).toEqual({ 'editor.defaultFormatter': 'oxc.oxc-vscode' });
    }

    const codeActions = asSettings(settings['editor.codeActionsOnSave']);
    expect(codeActions['source.organizeImports']).toBe('explicit');
    expect(codeActions['source.fixAll.oxc']).toBe('explicit');
  });

  it('preserves a top-level comment before an existing setting (Vue Core style)', async () => {
    const projectRoot = createTempDir();

    const vscodeDir = path.join(projectRoot, '.vscode');
    fs.mkdirSync(vscodeDir, { recursive: true });
    fs.writeFileSync(
      path.join(vscodeDir, 'settings.json'),
      `{
  // Use the project's typescript version
  "typescript.tsdk": "node_modules/typescript/lib"
}
`,
      'utf8',
    );

    await writeEditorConfigs({
      projectRoot,
      editorId: 'vscode',
      interactive: false,
      silent: true,
    });

    const resultText = fs.readFileSync(path.join(projectRoot, '.vscode', 'settings.json'), 'utf8');

    expect(resultText).toContain("// Use the project's typescript version");

    const settings = asSettings(parseJsonc(resultText));
    expect(settings['typescript.tsdk']).toBe('node_modules/typescript/lib');
    expect(settings['editor.defaultFormatter']).toBe('oxc.oxc-vscode');
  });

  it('preserves a nested comment while adding source.fixAll.oxc', async () => {
    const projectRoot = createTempDir();

    const vscodeDir = path.join(projectRoot, '.vscode');
    fs.mkdirSync(vscodeDir, { recursive: true });
    fs.writeFileSync(
      path.join(vscodeDir, 'settings.json'),
      `{
  "editor.codeActionsOnSave": {
    // keep my organize imports
    "source.organizeImports": "explicit"
  }
}
`,
      'utf8',
    );

    await writeEditorConfigs({
      projectRoot,
      editorId: 'vscode',
      interactive: false,
      silent: true,
    });

    const resultText = fs.readFileSync(path.join(projectRoot, '.vscode', 'settings.json'), 'utf8');

    expect(resultText).toContain('// keep my organize imports');

    const settings = asSettings(parseJsonc(resultText));
    const codeActions = asSettings(settings['editor.codeActionsOnSave']);
    expect(codeActions['source.organizeImports']).toBe('explicit');
    expect(codeActions['source.fixAll.oxc']).toBe('explicit');
  });

  it('never overwrites existing values during merge', async () => {
    const projectRoot = createTempDir();

    const vscodeDir = path.join(projectRoot, '.vscode');
    fs.mkdirSync(vscodeDir, { recursive: true });
    fs.writeFileSync(
      path.join(vscodeDir, 'settings.json'),
      `{
  "editor.formatOnSave": false,
  "[typescript]": {
    "editor.defaultFormatter": "esbenp.prettier-vscode"
  }
}
`,
      'utf8',
    );

    await writeEditorConfigs({
      projectRoot,
      editorId: 'vscode',
      interactive: false,
      silent: true,
    });

    const settings = readJsonFile(path.join(projectRoot, '.vscode', 'settings.json'), true);

    expect(settings['editor.formatOnSave']).toBe(false);
    expect(settings['[typescript]']).toEqual({
      'editor.defaultFormatter': 'esbenp.prettier-vscode',
    });
  });

  it('keeps trailing-comma JSONC valid after merge', async () => {
    const projectRoot = createTempDir();

    const vscodeDir = path.join(projectRoot, '.vscode');
    fs.mkdirSync(vscodeDir, { recursive: true });
    fs.writeFileSync(
      path.join(vscodeDir, 'settings.json'),
      `{
  "editor.codeActionsOnSave": {
    "source.organizeImports": "explicit",
  },
}
`,
      'utf8',
    );

    await writeEditorConfigs({
      projectRoot,
      editorId: 'vscode',
      interactive: false,
      silent: true,
    });

    const settings = readJsonFile(path.join(projectRoot, '.vscode', 'settings.json'), true);

    expect(settings['editor.defaultFormatter']).toBe('oxc.oxc-vscode');
    const codeActions = asSettings(settings['editor.codeActionsOnSave']);
    expect(codeActions['source.organizeImports']).toBe('explicit');
    expect(codeActions['source.fixAll.oxc']).toBe('explicit');
  });

  it('appends extension recommendation without losing comments or duplicating', async () => {
    const projectRoot = createTempDir();

    const vscodeDir = path.join(projectRoot, '.vscode');
    fs.mkdirSync(vscodeDir, { recursive: true });
    fs.writeFileSync(
      path.join(vscodeDir, 'extensions.json'),
      `{
  "recommendations": [
    // keep my favorite extension
    "dbaeumer.vscode-eslint",
  ],
}
`,
      'utf8',
    );

    await writeEditorConfigs({
      projectRoot,
      editorId: 'vscode',
      interactive: false,
      silent: true,
    });

    const resultText = fs.readFileSync(
      path.join(projectRoot, '.vscode', 'extensions.json'),
      'utf8',
    );

    expect(resultText).toContain('// keep my favorite extension');

    const extensions = asSettings(parseJsonc(resultText));
    assert(Array.isArray(extensions.recommendations));
    expect(extensions.recommendations).toContain('dbaeumer.vscode-eslint');
    expect(
      extensions.recommendations.filter((r) => r === 'VoidZero.vite-plus-extension-pack'),
    ).toHaveLength(1);
  });

  it('is idempotent: a second merge makes no textual change', async () => {
    const projectRoot = createTempDir();

    const vscodeDir = path.join(projectRoot, '.vscode');
    fs.mkdirSync(vscodeDir, { recursive: true });
    fs.writeFileSync(
      path.join(vscodeDir, 'settings.json'),
      `{
  // JSONC comment
  "editor.formatOnSave": false,
}
`,
      'utf8',
    );

    const settingsPath = path.join(projectRoot, '.vscode', 'settings.json');

    await writeEditorConfigs({
      projectRoot,
      editorId: 'vscode',
      interactive: false,
      silent: true,
    });
    const afterFirst = fs.readFileSync(settingsPath, 'utf8');

    await writeEditorConfigs({
      projectRoot,
      editorId: 'vscode',
      interactive: false,
      silent: true,
    });
    const afterSecond = fs.readFileSync(settingsPath, 'utf8');

    expect(afterSecond).toBe(afterFirst);
  });

  it('preserves an existing Zed JSONC comment while adding nested settings', async () => {
    const projectRoot = createTempDir();

    const zedDir = path.join(projectRoot, '.zed');
    fs.mkdirSync(zedDir, { recursive: true });
    fs.writeFileSync(
      path.join(zedDir, 'settings.json'),
      `{
  // my zed settings
  "lsp": {
    "oxlint": {
      // keep this comment
      "initialization_options": {}
    }
  }
}
`,
      'utf8',
    );

    await writeEditorConfigs({
      projectRoot,
      editorId: 'zed',
      interactive: false,
      silent: true,
    });

    const resultText = fs.readFileSync(path.join(projectRoot, '.zed', 'settings.json'), 'utf8');

    expect(resultText).toContain('// my zed settings');
    expect(resultText).toContain('// keep this comment');

    const settings = asSettings(parseJsonc(resultText));
    expect(settings).toHaveProperty(
      ['lsp', 'oxfmt', 'initialization_options', 'settings', 'fmt.disableNestedConfig'],
      true,
    );
  });

  const oxfmt = { language_server: { name: 'oxfmt' } };
  const fixAll = { code_action: 'source.fixAll.oxc' };
  const organize = { code_action: 'source.organizeImports' };
  const fixAllPath = ['code_actions_on_format', 'source.fixAll.oxc'];

  it('writes zed settings that use the lint and formatter config from vite.config.ts', async () => {
    const projectRoot = createTempDir();

    await writeEditorConfigs({
      projectRoot,
      editorId: 'zed',
      interactive: false,
      silent: true,
    });

    const settings = readJsonFile(path.join(projectRoot, '.zed', 'settings.json'));

    const lintPath = ['lsp', 'oxlint', 'initialization_options', 'settings'];
    expect(settings).toHaveProperty(lintPath);
    expect(settings).not.toHaveProperty([...lintPath, 'typeAware']);
    expect(settings).not.toHaveProperty([...lintPath, 'unusedDisableDirectives']);
    const fmtPath = ['lsp', 'oxfmt', 'initialization_options', 'settings'];
    expect(settings).not.toHaveProperty([...fmtPath, 'fmt.configPath']);
    expect(settings).toHaveProperty([...fmtPath, 'fmt.disableNestedConfig'], true);

    for (const language of [
      'Astro',
      'JavaScript',
      'JSX',
      'Svelte',
      'TypeScript',
      'TSX',
      'Vue.js',
    ]) {
      expect(settings).toHaveProperty(['languages', language, ...fixAllPath], true);
      expect(settings).toHaveProperty(['languages', language, 'formatter'], [oxfmt]);
    }
    for (const language of ['Angular', 'CSS', 'LESS', 'TOML']) {
      expect(settings).not.toHaveProperty(['languages', language, 'code_actions_on_format']);
      expect(settings).toHaveProperty(['languages', language, 'formatter'], [oxfmt]);
    }
  });

  it('respects a project-wide Zed fix-all opt-out and explicit language overrides', async () => {
    const result = await mergeZedSettingsTwice({
      code_actions_on_format: { 'source.fixAll.oxc': false },
      languages: {
        TypeScript: { formatter: [oxfmt] },
        JavaScript: {
          code_actions_on_format: { 'source.fixAll.oxc': true },
          formatter: [oxfmt, fixAll],
        },
        JSX: { formatter: [oxfmt, fixAll] },
      },
    });

    const settings = parseJsonObject(result);
    expect(settings).toHaveProperty(fixAllPath, false);
    for (const language of ['TypeScript', 'JSX', 'TSX', 'Vue.js']) {
      expect(settings).not.toHaveProperty(['languages', language, ...fixAllPath]);
    }
    expect(settings).toHaveProperty(['languages', 'TypeScript', 'formatter'], [oxfmt]);
    expect(settings).toHaveProperty(['languages', 'JavaScript', ...fixAllPath], true);
    expect(settings).toHaveProperty(['languages', 'JavaScript', 'formatter'], [oxfmt]);
    expect(settings).toHaveProperty(['languages', 'JSX', 'formatter'], [oxfmt, fixAll]);
  });

  it('migrates a compact legacy Zed formatter once and keeps valid JSON', async () => {
    const result = await mergeZedSettingsTwice(`{
  "languages": {
    "JavaScript": {
      "formatter": [{"language_server":{"name":"oxfmt"}},{"code_action":"source.fixAll.oxc"}],
      "format_on_save": "on"
    }
  }
}
`);

    expect(parseJsonObject(result)).toHaveProperty(['languages', 'JavaScript'], {
      format_on_save: 'on',
      prettier: { allowed: false },
      code_actions_on_format: { 'source.fixAll.oxc': true },
      formatter: [oxfmt],
    });
  });

  it('migrates both old Zed defaults and preserves JSONC comments and explicit settings', async () => {
    const result = await mergeZedSettingsTwice(`{
  "languages": {
    "JavaScript": {
      "formatter": [
        { "language_server": { "name": "oxfmt" } } /* keep, including comma */,
        // keep this comment
        {
          // run once on save
          /* team note */ "code_action": "source.fixAll.oxc"
        },
      ],
      "code_actions_on_format": { "source.organizeImports": true }
    },
    "JSX": {
      "formatter": [{ "language_server": { "name": "oxfmt" } }]
    },
    "TypeScript": {
      "code_actions_on_format": { "source.fixAll.oxc": false },
      "formatter": [
        { "language_server": { "name": "oxfmt" } },
        { "code_action": "source.fixAll.oxc" }
      ]
    }
  }
}
`);

    const errors: Array<ParseError> = [];
    const settings = asSettings(parseJsonc(result, errors, { allowTrailingComma: true }));
    expect(errors).toEqual([]);
    expect(result).toContain('/* keep, including comma */');
    expect(result).toContain('// keep this comment');
    expect(result).toMatch(
      /\/\/ run once on save\s*\/\* team note \*\/\s*"source\.fixAll\.oxc": true/,
    );
    for (const language of ['JavaScript', 'JSX']) {
      expect(settings).toHaveProperty(['languages', language, ...fixAllPath], true);
      expect(settings).toHaveProperty(['languages', language, 'formatter'], [oxfmt]);
    }
    expect(settings).toHaveProperty(
      ['languages', 'JavaScript', 'code_actions_on_format', 'source.organizeImports'],
      true,
    );
    expect(settings).toHaveProperty(['languages', 'TypeScript', ...fixAllPath], false);
    expect(settings).toHaveProperty(['languages', 'TypeScript', 'formatter'], [oxfmt, fixAll]);
  });

  it.each([
    { formatter: [organize, fixAll, oxfmt] },
    { formatter: [fixAll, oxfmt] },
    { formatter: [oxfmt, fixAll, organize, fixAll] },
    { formatter: [organize, oxfmt] },
    { formatter: [fixAll] },
    { formatter: fixAll },
    { formatter: 'none' },
  ])('keeps the custom Zed formatter $formatter without adding fix-all', async ({ formatter }) => {
    const result = await mergeZedSettingsTwice({ languages: { JavaScript: { formatter } } });

    const settings = parseJsonObject(result);
    expect(settings).toHaveProperty(['languages', 'JavaScript', 'formatter'], formatter);
    expect(settings).not.toHaveProperty(['languages', 'JavaScript', 'code_actions_on_format']);
  });

  it.each([
    { language: 'Svelte', formatter: 'prettier' },
    { language: 'Astro', formatter: ['prettier', { code_action: 'source.fixAll.eslint' }] },
    { language: 'CSS', formatter: 'prettier' },
  ])(
    'does not disable Prettier for $language with the formatter $formatter',
    async ({ language, formatter }) => {
      const custom = { formatter, format_on_save: 'on' };
      const result = await mergeZedSettingsTwice({ languages: { [language]: custom } });

      const settings = parseJsonObject(result);
      expect(settings).toHaveProperty(['languages', language], custom);
      expect(settings).toHaveProperty(['languages', 'TypeScript', 'prettier', 'allowed'], false);
    },
  );

  it('writes multiple editor configs in one call', async () => {
    const projectRoot = createTempDir();

    await writeEditorConfigs({
      projectRoot,
      editorId: ['vscode', 'zed'],
      interactive: false,
      silent: true,
    });

    const vscodeSettings = readJsonFile(path.join(projectRoot, '.vscode', 'settings.json'));
    const vscodeExtensions = readJsonFile(path.join(projectRoot, '.vscode', 'extensions.json'));
    const zedSettings = readJsonFile(path.join(projectRoot, '.zed', 'settings.json'));

    expect(vscodeSettings['editor.defaultFormatter']).toBe('oxc.oxc-vscode');
    expect(vscodeExtensions.recommendations).toContain('VoidZero.vite-plus-extension-pack');
    expect(zedSettings.lsp).toBeDefined();
  });

  it('writes all jetbrains editor config files', async () => {
    const projectRoot = createTempDir();

    await writeEditorConfigs({
      projectRoot,
      editorId: 'jetbrains',
      interactive: false,
      silent: true,
    });

    const externalDependenciesXml = fs.readFileSync(
      path.join(projectRoot, '.idea', 'externalDependencies.xml'),
      'utf8',
    );
    expect(externalDependenciesXml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(externalDependenciesXml).toContain(
      '<plugin id="com.github.oxc.project.oxcintellijplugin" />',
    );

    const workspaceXml = fs.readFileSync(path.join(projectRoot, '.idea', 'workspace.xml'), 'utf8');
    expect(workspaceXml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(workspaceXml).toContain('"javascript.preferred.runtime.type.id": "node"');
    expect(workspaceXml).not.toContain('nodejs_interpreter_path');
    expect(workspaceXml).toContain('"nodejs_package_manager_path": "pnpm"');

    const oxfmtSettingsXml = fs.readFileSync(
      path.join(projectRoot, '.idea', 'OxfmtSettings.xml'),
      'utf8',
    );
    expect(oxfmtSettingsXml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(oxfmtSettingsXml).toContain('<component name="OxfmtSettings">');
    expect(oxfmtSettingsXml).toContain(
      '<option name="preferOxfmtCodeStyleSettings" value="true" />',
    );
  });

  it('writes workspace.xml with the resolved package manager', async () => {
    const projectRoot = createTempDir();

    await writeEditorConfigs({
      projectRoot,
      editorId: 'jetbrains',
      interactive: false,
      silent: true,
      packageManager: 'yarn',
    });

    const workspaceXml = fs.readFileSync(path.join(projectRoot, '.idea', 'workspace.xml'), 'utf8');
    expect(workspaceXml).toContain('"nodejs_package_manager_path": "yarn"');
  });

  it('does not overwrite existing non-JSON jetbrains file in non-interactive mode', async () => {
    const projectRoot = createTempDir();
    const xmlPath = path.join(projectRoot, '.idea', 'externalDependencies.xml');
    fs.mkdirSync(path.dirname(xmlPath), { recursive: true });
    fs.writeFileSync(xmlPath, '<project version="4"><component name="Custom"/></project>', 'utf8');

    await writeEditorConfigs({
      projectRoot,
      editorId: 'jetbrains',
      interactive: false,
      silent: true,
    });

    const xml = fs.readFileSync(xmlPath, 'utf8');
    expect(xml).toBe('<project version="4"><component name="Custom"/></project>');

    const workspaceXml = fs.readFileSync(path.join(projectRoot, '.idea', 'workspace.xml'), 'utf8');
    expect(workspaceXml).toContain('<?xml version="1.0" encoding="UTF-8"?>');

    const oxfmtSettingsXml = fs.readFileSync(
      path.join(projectRoot, '.idea', 'OxfmtSettings.xml'),
      'utf8',
    );
    expect(oxfmtSettingsXml).toContain('<component name="OxfmtSettings">');
  });
});
