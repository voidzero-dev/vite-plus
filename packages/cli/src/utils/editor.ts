import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { styleText } from 'node:util';

import { log } from '@voidzero-dev/vite-plus-prompts';
import type { Edit, FormattingOptions, JSONPath, Node } from 'jsonc-parser';
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  parse as parseJsonc,
  parseTree,
} from 'jsonc-parser';

import { PackageManager } from '../types/package.ts';
import { multiselect, select } from './cli-prompts.ts';
import type { JsonObject } from './json-value.ts';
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
const ZED_FIX_ALL = 'source.fixAll.oxc';

function zedLanguageSettings(fixAll: boolean): JsonObject {
  const settings: JsonObject = {
    format_on_save: 'on',
    prettier: { allowed: false },
  };
  if (fixAll) {
    // Zed runs code actions before formatters, so Oxfmt formats the fixes.
    settings.code_actions_on_format = { [ZED_FIX_ALL]: true };
  }
  settings.formatter = [{ language_server: { name: 'oxfmt' } }];
  return settings;
}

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
    ].map((language) => [language, zedLanguageSettings(ZED_OXLINT_LANGUAGES.has(language))]),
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
}: {
  interactive: boolean;
  editor?: string | false;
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
}: {
  interactive: boolean;
  editor?: string | false;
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
        conflictAction = await select({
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
 * Preserve existing values except for the legacy Zed fix-all entry moved before Oxfmt.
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
  } else if (editorId === 'zed') {
    newText = mergeZedSettings(originalText, existing, formattingOptions);
  } else {
    newText = mergeSettingsText(originalText, existing, incoming, formattingOptions);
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

function isZedFixAll(item: Node): boolean {
  return findNodeAtLocation(item, ['code_action'])?.value === ZED_FIX_ALL;
}

function isOxfmt(item: Node): boolean {
  return findNodeAtLocation(item, ['language_server', 'name'])?.value === 'oxfmt';
}

function mergeZedSettings(
  text: string,
  existing: JsonObject,
  formattingOptions: FormattingOptions,
): string {
  const languages = { ...ZED_SETTINGS.languages };
  const tree = parseTree(text, [], { allowTrailingComma: true });
  const edits: Array<Edit> = [];

  for (const language of ZED_OXLINT_LANGUAGES) {
    const settings = tree && findNodeAtLocation(tree, ['languages', language]);
    const formatter = settings && findNodeAtLocation(settings, ['formatter']);
    if (!settings || !formatter) {
      continue;
    }
    const items = formatter.type === 'array' ? (formatter.children ?? []) : [formatter];
    if (!items.some(isZedFixAll)) {
      continue;
    }
    // A custom formatter without Oxfmt already runs fix-all in the user's chosen order.
    if (!items.some(isOxfmt)) {
      languages[language] = zedLanguageSettings(false);
      continue;
    }
    const actions = findNodeAtLocation(settings, ['code_actions_on_format']);
    const enabled = actions && findNodeAtLocation(actions, [ZED_FIX_ALL]);
    if ((actions && actions.type !== 'object') || (enabled && enabled.value !== true)) {
      continue;
    }

    edits.push(...removeZedFixAllEntries(text, items));
  }
  return mergeSettingsText(
    applyEdits(text, edits),
    existing,
    { ...ZED_SETTINGS, languages },
    formattingOptions,
  );
}

// jsonc-parser's array deletion can consume adjacent comments or leave a stray
// brace in compact arrays. Delete only the fix-all entries and their separators.
function removeZedFixAllEntries(text: string, items: ReadonlyArray<Node>): Array<Edit> {
  const edits: Array<Edit> = [];
  const scanner = createScanner(text, true);
  let kept = false;
  for (const [index, item] of items.entries()) {
    if (!isZedFixAll(item)) {
      kept = true;
      continue;
    }
    // Leading entries own the following comma. Others own the preceding one.
    const left = kept ? items[index - 1] : item;
    scanner.setPosition(left.offset + left.length);
    scanner.scan();
    const comma = scanner.getTokenOffset();
    if (text[comma] !== ',') {
      continue;
    }
    if (kept && !text.slice(comma + 1, item.offset).trim()) {
      edits.push({ offset: comma, length: item.offset + item.length - comma, content: '' });
    } else {
      edits.push(
        { offset: item.offset, length: item.length, content: '' },
        { offset: comma, length: 1, content: '' },
      );
    }
  }
  return edits;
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
