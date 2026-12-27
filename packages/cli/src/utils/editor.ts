import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual, styleText } from 'node:util';

import { log } from '@voidzero-dev/vite-plus-prompts';
import type { Edit, FormattingOptions, JSONPath } from 'jsonc-parser';
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  parse as parseJsonc,
  parseTree,
  visit,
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

// Vite+ defaults for languages that oxc-zed supports with Oxlint.
const ZED_OXLINT_LANGUAGES = new Set([
  'Astro',
  'JavaScript',
  'JSX',
  'Svelte',
  'TypeScript',
  'TSX',
  'Vue.js',
]);
const ZED_FIX_ALL = 'source.fixAll.oxc';
const ZED_OXFMT_ONLY = [{ language_server: { name: 'oxfmt' } }];
const ZED_LEGACY_FORMATTER = [...ZED_OXFMT_ONLY, { code_action: ZED_FIX_ALL }];

function zedLanguageSettings(fixAll: boolean): JsonObject {
  const settings: JsonObject = {
    format_on_save: 'on',
    prettier: { allowed: false },
  };
  if (fixAll) {
    // Zed runs code actions before formatters, so Oxfmt formats the fixes.
    settings.code_actions_on_format = { [ZED_FIX_ALL]: true };
  }
  settings.formatter = ZED_OXFMT_ONLY;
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
  // The names in https://github.com/oxc-project/oxc-zed/blob/main/extension.toml, which Zed
  // matches exactly.
  languages: Object.fromEntries(
    [
      'Angular',
      'Astro',
      'CSS',
      'GraphQL',
      'Handlebars',
      'HTML',
      'JavaScript',
      'JSX',
      'JSON',
      'JSON5',
      'JSONC',
      'LESS',
      'Markdown',
      'MDX',
      'SCSS',
      'Svelte',
      'TOML',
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

export function promptEditorConflict({
  displayPath,
  editorId,
  label = 'editor',
  offerOverwrite = false,
}: {
  displayPath: string;
  editorId: EditorId | undefined;
  label?: string;
  offerOverwrite?: boolean;
}): Promise<'merge' | 'skip'> {
  let description: string;
  if (editorId === 'zed' && !offerOverwrite) {
    description =
      'Merge adds missing settings and moves the old default Oxlint action before Oxfmt unless disabled. Custom formatter sequences stay unchanged.';
  } else {
    const action = offerOverwrite
      ? 'Overwrite replaces the existing file with the generated config.'
      : 'Merge adds new keys without overwriting existing ones.';
    description = `Vite+ adds ${label} settings for the built-in linter and formatter. ${action}`;
  }

  return select({
    message: `${displayPath} already exists.\n  ` + styleText('gray', description),
    options: [
      {
        label: offerOverwrite ? 'Overwrite' : 'Merge',
        value: 'merge',
        hint: offerOverwrite
          ? 'Replace existing file with generated config'
          : 'Merge new settings into existing file',
      },
      { label: 'Skip', value: 'skip', hint: 'Leave existing file unchanged' },
    ],
    initialValue: 'skip',
  });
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
        conflictAction = await promptEditorConflict({
          displayPath,
          editorId,
          label: editorConfig.label,
          offerOverwrite: !jsonFormat,
        });
      } else {
        // Non-interactive: merge JSON safely, skip non-JSON to avoid destructive overwrite.
        conflictAction = jsonFormat ? 'merge' : 'skip';
      }

      if (conflictAction !== 'merge') {
        if (!silent) {
          log.info(`Skipped writing ${displayPath}`);
        }
        continue;
      }
      if (!jsonFormat) {
        writeTextEditorConfig(filePath, incoming, displayPath, silent);
        continue;
      }
      if (!isObjectValue(incoming)) {
        throw new Error(`Cannot merge editor config: ${displayPath} incoming value is not JSON`);
      }
      mergeAndWriteEditorConfig(filePath, incoming, editorId, displayPath, silent);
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
  displayPath: string,
  silent = false,
): void {
  const originalText = fs.readFileSync(filePath, 'utf8');
  const existing: unknown = parseJsonc(originalText);
  if (!isJsonObject(existing)) {
    throw new Error(`Cannot merge editor config: ${displayPath} is not a JSON object`);
  }

  const formattingOptions = detectFormattingOptions(originalText);
  let newText: string;
  if (path.basename(filePath) === 'extensions.json') {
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

function mergeZedSettings(
  text: string,
  existing: JsonObject,
  formattingOptions: FormattingOptions,
): string {
  const languages = { ...ZED_SETTINGS.languages };
  const configured = isObjectValue(existing.languages) ? existing.languages : {};
  const actions = existing.code_actions_on_format;
  const projectDisablesFixAll = isObjectValue(actions) && actions[ZED_FIX_ALL] === false;
  const legacyLanguages: Array<string> = [];

  for (const language of Object.keys(languages)) {
    const settings = configured[language];
    const formatter = isObjectValue(settings) ? settings.formatter : undefined;
    const supportsOxlint = ZED_OXLINT_LANGUAGES.has(language);
    const hasLegacyFixAll = supportsOxlint && isDeepStrictEqual(formatter, ZED_LEGACY_FORMATTER);
    if (hasLegacyFixAll) {
      legacyLanguages.push(language);
    }

    // Only a missing formatter or one of the two Vite+ defaults gets the other Oxc settings.
    const usesDefaultFormatter =
      formatter === undefined || hasLegacyFixAll || isDeepStrictEqual(formatter, ZED_OXFMT_ONLY);
    if (!usesDefaultFormatter) {
      // A custom formatter can be Prettier, which fails in Zed if `prettier.allowed` is false.
      languages[language] = { format_on_save: 'on' };
    } else if (projectDisablesFixAll) {
      languages[language] = zedLanguageSettings(false);
    }
  }

  const defaults = { ...ZED_SETTINGS, languages };
  const merged = mergeSettingsText(text, existing, defaults, formattingOptions);
  if (legacyLanguages.length === 0) {
    return merged;
  }
  return removeLegacyZedFixAll(merged, legacyLanguages, formattingOptions.eol);
}

function jsoncComments(text: string): Array<string> {
  const comments: Array<string> = [];
  visit(text, {
    onComment(offset, length) {
      comments.push(text.slice(offset, offset + length));
    },
  });
  return comments;
}

// jsonc-parser's array deletion can consume comments or leave a stray brace
// in compact arrays. Remove only the old second entry and its preceding comma.
function removeLegacyZedFixAll(text: string, languages: ReadonlyArray<string>, eol = '\n'): string {
  const tree = parseTree(text, [], { allowTrailingComma: true });
  if (!tree) {
    return text;
  }
  const edits: Array<Edit> = [];
  const scanner = createScanner(text, true);
  for (const language of languages) {
    const settings = findNodeAtLocation(tree, ['languages', language]);
    if (!settings) {
      continue;
    }
    const action = findNodeAtLocation(settings, ['code_actions_on_format', ZED_FIX_ALL]);
    const items = findNodeAtLocation(settings, ['formatter'])?.children;
    // Keep the formatter action unless the merged settings enable its replacement.
    if (action?.value !== true || !action.parent || items?.length !== 2) {
      continue;
    }

    const [oxfmt, fixAll] = items;
    scanner.setPosition(oxfmt.offset + oxfmt.length);
    scanner.scan();
    const comma = scanner.getTokenOffset();
    if (text[comma] !== ',') {
      continue;
    }

    const end = fixAll.offset + fixAll.length;
    const between = text.slice(comma + 1, fixAll.offset);
    edits.push({ offset: comma, length: end - comma, content: between.trim() ? between : '' });

    // Comments inside the removed object belong with the new action.
    const comments = jsoncComments(text.slice(fixAll.offset, end));
    if (comments.length > 0) {
      const offset = action.parent.offset;
      const line = text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset);
      const indent = line.match(/^[\t ]*/)?.[0] ?? '';
      const separator = eol + indent;
      edits.push({ offset, length: 0, content: comments.join(separator) + separator });
    }
  }
  return applyEdits(text, edits);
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

  const supported = new Intl.ListFormat('en', { type: 'disjunction' }).format(
    EDITORS.map((option) => option.id),
  );
  log.warn(`Unknown editor "${editor}". Use ${supported}.`);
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
