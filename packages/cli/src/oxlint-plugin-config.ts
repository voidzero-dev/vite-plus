import type { OxlintConfig } from 'oxlint';

import { VITE_PLUS_NAME } from './utils/constants.ts';

export const VITE_PLUS_OXLINT_PLUGIN_NAME = VITE_PLUS_NAME;
export const VITE_PLUS_OXLINT_PLUGIN_SPECIFIER = `${VITE_PLUS_NAME}/oxlint-plugin`;
export const PREFER_VITE_PLUS_IMPORTS_RULE_NAME = 'prefer-vite-plus-imports';
export const PREFER_VITE_PLUS_IMPORTS_RULE = `${VITE_PLUS_OXLINT_PLUGIN_NAME}/${PREFER_VITE_PLUS_IMPORTS_RULE_NAME}`;
export const VITEST_MATCHER_TYPES_RULE_NAME = 'vitest-matcher-types';
export const VITEST_MATCHER_TYPES_RULE = `${VITE_PLUS_OXLINT_PLUGIN_NAME}/${VITEST_MATCHER_TYPES_RULE_NAME}`;
export const VITE_PLUS_LINT_RULES = [
  PREFER_VITE_PLUS_IMPORTS_RULE,
  VITEST_MATCHER_TYPES_RULE,
] as const;

type JsPluginEntry = NonNullable<OxlintConfig['jsPlugins']>[number];
type LintConfig = Pick<OxlintConfig, 'jsPlugins' | 'rules' | 'extends' | 'overrides'>;

interface LintLayer {
  jsPlugins: Array<JsPluginEntry>;
  rules: NonNullable<OxlintConfig['rules']>;
}

function isJsPluginArray(value: unknown): value is Array<JsPluginEntry> {
  return (
    Array.isArray(value) &&
    value.every(
      (entry: unknown) =>
        typeof entry === 'string' ||
        (typeof entry === 'object' && entry !== null && 'specifier' in entry),
    )
  );
}

function isRuleRecord(value: unknown): value is NonNullable<OxlintConfig['rules']> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Only global declarations affect defaults. File-scoped overrides still apply later.
function declaredConfigLayers(config: LintConfig): Array<LintLayer> {
  const plugins: unknown = Object.getOwnPropertyDescriptor(config, 'jsPlugins')?.value;
  const rules: unknown = Object.getOwnPropertyDescriptor(config, 'rules')?.value;
  const parents: unknown = Object.getOwnPropertyDescriptor(config, 'extends')?.value;
  const layer = {
    jsPlugins: isJsPluginArray(plugins) ? plugins : [],
    rules: isRuleRecord(rules) ? rules : {},
  };
  if (!Array.isArray(parents)) {
    return [layer];
  }
  const configs = parents.filter(
    (parent): parent is LintConfig => typeof parent === 'object' && parent !== null,
  );
  return [layer, ...configs.flatMap(declaredConfigLayers)];
}

function hasAccessor(config: LintConfig, key: keyof LintLayer): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(config, key);
  return descriptor !== undefined && !('value' in descriptor);
}

function ensureVitePlusRules<T extends LintConfig>(
  config: T,
  pluginSpecifier: string,
  ruleNames: ReadonlyArray<string>,
): T & LintConfig {
  if (hasAccessor(config, 'jsPlugins') || hasAccessor(config, 'rules')) {
    return config;
  }

  const layers = declaredConfigLayers(config);
  const plugin = layers
    .flatMap((layer) => layer.jsPlugins)
    .find((entry) => {
      const specifier = typeof entry === 'string' ? entry : entry.specifier;
      return specifier === VITE_PLUS_OXLINT_PLUGIN_SPECIFIER || specifier === pluginSpecifier;
    });
  const pluginName = typeof plugin === 'object' ? plugin.name : VITE_PLUS_OXLINT_PLUGIN_NAME;
  const jsPlugins = [...layers[0].jsPlugins];
  if (!plugin) {
    jsPlugins.push({ name: pluginName, specifier: pluginSpecifier });
  }

  const rules = { ...layers[0].rules };
  for (const name of ruleNames) {
    const rule = `${pluginName}/${name}`;
    if (!layers.some((layer) => rule in layer.rules)) {
      rules[rule] = 'error';
    }
  }

  return { ...config, rules, jsPlugins };
}

export function ensureVitePlusLintRuleDefaults<T extends LintConfig>(
  config: T,
  pluginSpecifier = VITE_PLUS_OXLINT_PLUGIN_SPECIFIER,
): T & LintConfig {
  return ensureVitePlusRules(config, pluginSpecifier, [VITEST_MATCHER_TYPES_RULE_NAME]);
}

export function ensureVitePlusImportRuleDefaults<T extends LintConfig>(config: T): T & LintConfig {
  return ensureVitePlusRules(config, VITE_PLUS_OXLINT_PLUGIN_SPECIFIER, [
    PREFER_VITE_PLUS_IMPORTS_RULE_NAME,
    VITEST_MATCHER_TYPES_RULE_NAME,
  ]);
}

export function createDefaultVitePlusLintConfig(options?: {
  includeTypeAwareDefaults?: boolean;
}): Pick<OxlintConfig, 'jsPlugins' | 'options' | 'rules'> {
  const config: Pick<OxlintConfig, 'jsPlugins' | 'options' | 'rules'> =
    ensureVitePlusImportRuleDefaults({});
  if (options?.includeTypeAwareDefaults) {
    config.options = {
      typeAware: true,
      typeCheck: true,
    };
  }
  return config;
}
