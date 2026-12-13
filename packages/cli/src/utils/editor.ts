import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { styleText } from 'node:util';

import { isCancel, log, multiselect, select } from '@voidzero-dev/vite-plus-prompts';
import type { FormattingOptions, JSONPath } from 'jsonc-parser';
import { parse as parseJsonc } from 'jsonc-parser';

import { PackageManager } from '../types/package.ts';
import type { JsonObject, JsonValue } from './json-value.ts';
import { isJsonObject, isObjectValue } from './json-value.ts';
import {
  appendMissingJsoncArrayItems,
  applyJsoncEdit,
  detectFormattingOptions,
  writeJsonFile,
} from './json.ts';

// Language-specific overrides because user-level [lang] settings beat the workspace default
const VSCODE_LANGUAGE_OVERRIDES = {
  '[javascript]': { 'editor.defaultFormatter': 'oxc.oxc-vscode' },
  '[javascriptreact]': { 'editor.defaultFormatter': 'oxc.oxc-vscode' },
  '[typescript]': { 'editor.defaultFormatter': 'oxc.oxc-vscode' },
  '[typescriptreact]': { 'editor.defaultFormatter': 'oxc.oxc-vscode' },
} satisfies JsonObject;

const VSCODE_SETTINGS = {
  'editor.defaultFormatter': 'oxc.oxc-vscode',
  ...VSCODE_LANGUAGE_OVERRIDES,
  'oxc.disableNestedConfig': true,
  'oxc.fmt.disableNestedConfig': true,
  'editor.formatOnSave': true,
  // Oxfmt does not support partial formatting
  'editor.formatOnSaveMode': 'file',
  'editor.codeActionsOnSave': {
    'source.fixAll.oxc': 'explicit',
  },
} satisfies JsonObject;

const VSCODE_EXTENSIONS = {
  recommendations: ['VoidZero.vite-plus-extension-pack'],
} satisfies JsonObject;

// Languages that oxc-zed attaches the oxlint language server to, limited to the ones listed below.
const ZED_OXLINT_LANGUAGES = new Set(['JavaScript', 'JSX', 'TypeScript', 'TSX', 'Vue.js']);

const ZED_SETTINGS = {
  lsp: {
    oxlint: {
      initialization_options: {
        settings: {
          run: 'onType',
          fixKind: 'safe_fix',
        },
      },
    },
    oxfmt: {
      initialization_options: {
        settings: {
          'fmt.disableNestedConfig': true,
          run: 'onSave',
        },
      },
    },
  },
  languages: Object.fromEntries(
    [
      'CSS',
      'GraphQL',
      'Handlebars',
      'HTML',
      'JavaScript',
      'JSX',
      'JSON',
      'JSON5',
      'JSONC',
      'Less',
      'Markdown',
      'MDX',
      'SCSS',
      'TypeScript',
      'TSX',
      'Vue.js',
      'YAML',
    ].map((language) => [
      language,
      {
        format_on_save: 'on',
        prettier: { allowed: false },
        // Zed runs these before the formatter, so oxfmt formats the fixed code
        ...(ZED_OXLINT_LANGUAGES.has(language)
          ? { code_actions_on_format: { 'source.fixAll.oxc': true } }
          : {}),
        formatter: [{ language_server: { name: 'oxfmt' } }],
      },
    ]),
  ),
} satisfies JsonObject;

const JETBRAINS_EXTERNAL_DEPENDENCIES = `<?xml version="1.0" encoding="UTF-8"?>
<project version="4">
  <component name="ExternalDependencies">
    <plugin id="com.github.oxc.project.oxcintellijplugin" />
  </component>
</project>
`;

function jetbrainsWorkspaceConfig(packageManager: PackageManager): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<project version="4">
  <component name="PropertiesComponent">
    <![CDATA[${JSON.stringify(
      {
        keyToString: {
          'javascript.preferred.runtime.type.id': 'node',
          nodejs_package_manager_path: packageManager,
        },
      },
      null,
      2,
    )}]]>
  </component>
</project>
`;
}

const JETBRAINS_OXFMT_SETTINGS = `<?xml version="1.0" encoding="UTF-8"?>
<project version="4">
  <component name="OxfmtSettings">
    <option name="preferOxfmtCodeStyleSettings" value="true" />
  </component>
</project>
`;

type EditorConfigValue = JsonObject | string;

export const EDITORS = [
  {
    id: 'vscode',
    label: 'VSCode',
    targetDir: '.vscode',
    files: {
      'settings.json': VSCODE_SETTINGS,
      'extensions.json': VSCODE_EXTENSIONS,
    },
  },
  {
    id: 'zed',
    label: 'Zed',
    targetDir: '.zed',
    files: {
      'settings.json': ZED_SETTINGS,
    },
  },
  {
    id: 'jetbrains',
    label: 'JetBrains (IntelliJ, WebStorm, etc)',
    targetDir: '.idea',
    files: {
      'externalDependencies.xml': JETBRAINS_EXTERNAL_DEPENDENCIES,
      // Placeholder; writeEditorConfig() regenerates this with the resolved package manager.
      'workspace.xml': jetbrainsWorkspaceConfig(PackageManager.pnpm),
      'OxfmtSettings.xml': JETBRAINS_OXFMT_SETTINGS,
    },
  },
] as const;

// Deprecated aliases kept for backwards-compatible `--editor` values; not shown as TUI options.
const EDITOR_ALIASES = [
  { id: 'intellij', alias: 'jetbrains' },
  { id: 'webstorm', alias: 'jetbrains' },
] as const;

export type EditorId = (typeof EDITORS)[number]['id'];
type EditorSelection = EditorId | ReadonlyArray<EditorId> | undefined;

export async function selectEditor({
  interactive,
  editor,
  onCancel,
}: {
  interactive: boolean;
  editor?: string | false;
  onCancel: () => void;
}): Promise<EditorId | undefined> {
  // Skip entirely if --no-editor is passed
  if (editor === false) {
    return undefined;
  }

  if (interactive && !editor) {
    const editorOptions = EDITORS.map((option) => ({
      label: option.label,
      value: option.id,
      hint: option.targetDir,
    }));
    const otherOption = {
      label: 'Other',
      value: null,
      hint: 'Skip writing editor configs',
    };
    const selectedEditor = await select({
      message:
        'Which editor are you using?\n  ' +
        styleText(
          'gray',
          'Writes editor config files to enable recommended extensions and Oxlint/Oxfmt integrations.',
        ),
      options: [...editorOptions, otherOption],
      initialValue: 'vscode',
    });

    if (isCancel(selectedEditor)) {
      onCancel();
      return undefined;
    }

    if (selectedEditor === null) {
      return undefined;
    }
    return resolveEditorId(selectedEditor);
  }

  if (editor) {
    return resolveEditorId(editor);
  }

  return undefined;
}

export async function selectEditors({
  interactive,
  editor,
  onCancel,
}: {
  interactive: boolean;
  editor?: string | false;
  onCancel: () => void;
}): Promise<Array<EditorId> | undefined> {
  if (editor === false) {
    return undefined;
  }

  if (interactive && !editor) {
    const selectedEditors = await multiselect({
      message:
        'Which editors are you using?\n  ' +
        styleText(
          'gray',
          'Writes editor config files to enable recommended extensions and Oxlint/Oxfmt integrations.',
        ),
      options: EDITORS.map((option) => ({
        label: option.label,
        value: option.id,
        hint: option.targetDir,
      })),
      initialValues: ['vscode'],
      required: false,
    });

    if (isCancel(selectedEditors)) {
      onCancel();
      return undefined;
    }

    return selectedEditors.length === 0 ? undefined : resolveEditorIds(selectedEditors);
  }

  if (editor) {
    const editorId = resolveEditorId(editor);
    return editorId ? [editorId] : undefined;
  }

  return undefined;
}

export function detectExistingEditors(projectRoot: string): Array<EditorId> | undefined {
  const editors: Array<EditorId> = [];
  for (const option of EDITORS) {
    for (const fileName of Object.keys(option.files)) {
      const filePath = path.join(projectRoot, option.targetDir, fileName);
      if (fs.existsSync(filePath)) {
        editors.push(option.id);
        break;
      }
    }
  }
  return editors.length === 0 ? undefined : editors;
}

export interface EditorConflictInfo {
  fileName: string;
  displayPath: string;
}

/**
 * Detect editor config files that would conflict (already exist).
 * Read-only — does not write or modify any files.
 */
export function detectEditorConflicts({
  projectRoot,
  editorId,
}: {
  projectRoot: string;
  editorId: EditorId | undefined;
}): Array<EditorConflictInfo> {
  if (!editorId) {
    return [];
  }

  const editorConfig = EDITORS.find((e) => e.id === editorId);
  if (!editorConfig) {
    return [];
  }

  const conflicts: Array<EditorConflictInfo> = [];
  for (const fileName of Object.keys(editorConfig.files)) {
    const filePath = path.join(projectRoot, editorConfig.targetDir, fileName);
    if (fs.existsSync(filePath)) {
      conflicts.push({
        fileName,
        displayPath: `${editorConfig.targetDir}/${fileName}`,
      });
    }
  }

  return conflicts;
}

export async function writeEditorConfigs({
  projectRoot,
  editorId,
  interactive,
  conflictDecisions,
  silent = false,
  packageManager = PackageManager.pnpm,
}: {
  projectRoot: string;
  editorId: EditorSelection;
  interactive: boolean;
  conflictDecisions?: Map<string, 'merge' | 'skip'>;
  silent?: boolean;
  packageManager?: PackageManager;
}) {
  const editorIds = normalizeEditorSelection(editorId);
  if (editorIds.length === 0) {
    return;
  }

  for (const currentEditorId of editorIds) {
    await writeEditorConfig({
      projectRoot,
      editorId: currentEditorId,
      interactive,
      conflictDecisions,
      silent,
      packageManager,
    });
  }
}

async function writeEditorConfig({
  projectRoot,
  editorId,
  interactive,
  conflictDecisions,
  silent,
  packageManager,
}: {
  projectRoot: string;
  editorId: EditorId;
  interactive: boolean;
  conflictDecisions?: Map<string, 'merge' | 'skip'>;
  silent: boolean;
  packageManager: PackageManager;
}) {
  const editorConfig = EDITORS.find((e) => e.id === editorId);
  if (!editorConfig) {
    return;
  }

  const targetDir = path.join(projectRoot, editorConfig.targetDir);
  await fsPromises.mkdir(targetDir, { recursive: true });

  for (const [fileName, baseIncoming] of Object.entries<EditorConfigValue>(editorConfig.files)) {
    const incoming =
      editorId === 'jetbrains' && fileName === 'workspace.xml'
        ? jetbrainsWorkspaceConfig(packageManager)
        : baseIncoming;
    const filePath = path.join(targetDir, fileName);
    const jsonFormat = isJsonLikeFile(fileName);

    if (fs.existsSync(filePath)) {
      const displayPath = `${editorConfig.targetDir}/${fileName}`;

      // Determine conflict action from pre-resolved decisions, interactive prompt, or default
      let conflictAction: 'merge' | 'skip';
      const preResolved = conflictDecisions?.get(displayPath) ?? conflictDecisions?.get(fileName);
      if (preResolved) {
        conflictAction = preResolved;
      } else if (interactive) {
        const action = await select({
          message:
            `${displayPath} already exists.\n  ` +
            styleText(
              'gray',
              jsonFormat
                ? `Vite+ adds ${editorConfig.label} settings for the built-in linter and formatter. Merge adds new keys without overwriting existing ones.`
                : `Vite+ adds ${editorConfig.label} settings for the built-in linter and formatter. Overwrite replaces the existing file with the generated config.`,
            ),
          options: [
            {
              label: jsonFormat ? 'Merge' : 'Overwrite',
              value: 'merge',
              hint: jsonFormat
                ? 'Merge new settings into existing file'
                : 'Replace existing file with generated config',
            },
            {
              label: 'Skip',
              value: 'skip',
              hint: 'Leave existing file unchanged',
            },
          ],
          initialValue: 'skip',
        });
        conflictAction = isCancel(action) || action === 'skip' ? 'skip' : 'merge';
      } else {
        // Non-interactive: merge JSON safely, skip non-JSON to avoid destructive overwrite.
        conflictAction = jsonFormat ? 'merge' : 'skip';
      }

      if (conflictAction === 'merge') {
        if (jsonFormat) {
          if (!isObjectValue(incoming)) {
            throw new Error(
              `Cannot merge editor config: ${displayPath} incoming value is not JSON`,
            );
          }
          mergeAndWriteEditorConfig(filePath, incoming, editorId, fileName, displayPath, silent);
        } else {
          writeTextEditorConfig(filePath, incoming, displayPath, silent);
        }
      } else {
        if (!silent) {
          log.info(`Skipped writing ${displayPath}`);
        }
      }
      continue;
    }

    if (jsonFormat) {
      if (!isObjectValue(incoming)) {
        throw new Error(
          `Cannot write editor config: ${editorConfig.targetDir}/${fileName} must be JSON`,
        );
      }
      writeJsonFile(filePath, incoming);
    } else {
      writeTextEditorConfig(filePath, incoming, `${editorConfig.targetDir}/${fileName}`, silent);
    }
    if (!silent) {
      log.success(`Wrote editor config to ${editorConfig.targetDir}/${fileName}`);
    }
  }
}

export function isJsonLikeFile(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase();
  return ext === '.json' || ext === '.jsonc';
}

function writeTextEditorConfig(
  filePath: string,
  incoming: EditorConfigValue,
  displayPath: string,
  silent = false,
) {
  if (typeof incoming !== 'string') {
    throw new Error(`Cannot write editor config: ${displayPath} must be text content`);
  }

  const existingText = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : undefined;
  if (existingText === incoming) {
    if (!silent) {
      log.info(`No changes needed for ${displayPath}`);
    }
    return;
  }

  fs.writeFileSync(filePath, incoming, 'utf8');
}

function normalizeEditorSelection(editorId: EditorSelection): Array<EditorId> {
  if (!editorId) {
    return [];
  }
  return [...new Set(typeof editorId === 'string' ? [editorId] : editorId)];
}

/**
 * Merge incoming settings into an existing editor JSON/JSONC file by patching the
 * original text with `jsonc-parser` instead of re-serializing a merged object.
 * This preserves comments, key order, trailing commas, and untouched formatting.
 * Existing values always win; only missing keys/branches are inserted.
 */
function mergeAndWriteEditorConfig(
  filePath: string,
  incoming: JsonObject,
  editorId: EditorId,
  fileName: string,
  displayPath: string,
  silent = false,
) {
  const originalText = fs.readFileSync(filePath, 'utf8');
  const existing: unknown = parseJsonc(originalText);
  if (!isJsonObject(existing)) {
    throw new Error(`Cannot merge editor config: ${displayPath} is not a JSON object`);
  }

  const formattingOptions = detectFormattingOptions(originalText);
  let newText: string;
  if (fileName === 'extensions.json') {
    const { recommendations } = incoming;
    newText = appendMissingJsoncArrayItems(
      originalText,
      ['recommendations'],
      existing.recommendations,
      Array.isArray(recommendations) ? recommendations : [],
      formattingOptions,
    );
  } else {
    newText = mergeSettingsText(originalText, existing, incoming, formattingOptions);
    if (editorId === 'zed') {
      newText = removeDuplicateZedFixAll(newText, formattingOptions);
    }
  }

  // Do not rewrite when the merge produced no changes (keeps the operation idempotent).
  if (newText === originalText) {
    if (!silent) {
      log.info(`No changes needed for ${displayPath}`);
    }
    return;
  }

  fs.writeFileSync(filePath, newText, 'utf8');
  if (!silent) {
    log.success(`Merged editor config into ${displayPath}`);
  }
}

/**
 * Deep-merge missing keys from `incoming` into the existing text. Inserts a whole
 * branch when it is absent, and recurses only when both sides are non-array objects
 * so comments inside existing branches are preserved.
 */
function mergeSettingsText(
  text: string,
  existing: JsonObject,
  incoming: JsonObject,
  formattingOptions: FormattingOptions,
): string {
  let currentText = text;
  const insertMissing = (
    existingNode: JsonObject,
    incomingNode: JsonObject,
    basePath: JSONPath,
  ) => {
    for (const [key, value] of Object.entries(incomingNode)) {
      const fullPath = [...basePath, key];
      if (!(key in existingNode)) {
        currentText = applyJsoncEdit(currentText, fullPath, value, { formattingOptions });
      } else if (isObjectValue(existingNode[key]) && isObjectValue(value)) {
        insertMissing(existingNode[key], value, fullPath);
      }
      // Otherwise the existing value wins and is left untouched.
    }
  };
  insertMissing(existing, incoming, []);
  return currentText;
}

/**
 * Remove fix-all from the Zed `formatter` array where `code_actions_on_format` already
 * runs it, so Zed does not run it again after oxfmt (v1.10.0 put fix-all in the JavaScript formatter).
 * Other formatter entries are kept.
 */
function removeDuplicateZedFixAll(
  text: string,
  formattingOptions: FormattingOptions,
): string {
  const asObject = (value: unknown) => (isJsonObject(value) ? value : undefined);
  const isFixAll = (item: JsonValue) =>
    isObjectValue(item) && item.code_action === 'source.fixAll.oxc';
  const languages = asObject(asObject(parseJsonc(text))?.languages);

  let currentText = text;
  for (const language of ZED_OXLINT_LANGUAGES) {
    const settings = asObject(languages?.[language]);
    const formatter = settings?.formatter;
    // Keep a fix-all-only formatter, since an empty array would disable formatting
    if (
      asObject(settings?.code_actions_on_format)?.['source.fixAll.oxc'] !== true ||
      !Array.isArray(formatter) ||
      formatter.every(isFixAll)
    ) {
      continue;
    }
    // Remove from the end so earlier indexes stay valid
    for (let index = formatter.length - 1; index >= 0; index--) {
      if (isFixAll(formatter[index])) {
        currentText = applyJsoncEdit(
          currentText,
          ['languages', language, 'formatter', index],
          undefined,
          { formattingOptions },
        );
      }
    }
  }
  return currentText;
}

function resolveEditorId(editor: string): EditorId | undefined {
  const normalized = editor.trim().toLowerCase();
  const match = EDITORS.find(
    (option) => option.id === normalized || option.label.toLowerCase() === normalized,
  );
  if (match) {
    return match.id;
  }

  const aliasMatch = EDITOR_ALIASES.find((option) => option.id === normalized);
  if (aliasMatch) {
    log.warn(
      `--editor ${aliasMatch.id} was passed; use --editor ${aliasMatch.alias} instead, as it's the canonical ID for that editor.`,
    );
    return aliasMatch.alias;
  }

  return undefined;
}

function resolveEditorIds(editors: ReadonlyArray<string>): Array<EditorId> | undefined {
  const editorIds = editors.flatMap((editor) => {
    const editorId = resolveEditorId(editor);
    return editorId ? [editorId] : [];
  });
  const uniqueEditorIds = [...new Set(editorIds)];
  return uniqueEditorIds.length === 0 ? undefined : uniqueEditorIds;
}
