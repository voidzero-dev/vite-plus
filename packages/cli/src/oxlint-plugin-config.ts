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

function hasVitePlusPlugin(plugins: unknown, pluginSpecifier: string): boolean {
  if (plugins === VITE_PLUS_OXLINT_PLUGIN_SPECIFIER || plugins === pluginSpecifier) {
    return true;
  }
  return (
    Array.isArray(plugins) &&
    plugins.some(
      (entry: unknown) =>
        entry === VITE_PLUS_OXLINT_PLUGIN_SPECIFIER ||
        entry === pluginSpecifier ||
        (typeof entry === 'object' &&
          entry !== null &&
          'specifier' in entry &&
          (entry.specifier === VITE_PLUS_OXLINT_PLUGIN_SPECIFIER ||
            entry.specifier === pluginSpecifier)),
    )
  );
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

function declaredRules(config: LintConfig): NonNullable<OxlintConfig['rules']> | undefined {
  const rules: unknown = Object.getOwnPropertyDescriptor(config, 'rules')?.value;
  return isRuleRecord(rules) ? rules : undefined;
}

function configArray(value: unknown): ReadonlyArray<LintConfig> {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((layer): layer is LintConfig => typeof layer === 'object' && layer !== null);
}

function declaredConfigLayers(config: LintConfig): Array<LintConfig> {
  const layers = configArray(Object.getOwnPropertyDescriptor(config, 'extends')?.value);
  return [config, ...layers.flatMap((layer) => declaredConfigLayers(layer))];
}

function ensureVitePlusRules<T extends LintConfig>(
  config: T,
  pluginSpecifier: string,
  ruleNames: ReadonlyArray<string>,
): T & LintConfig {
  const declaredPlugins: unknown = Object.getOwnPropertyDescriptor(config, 'jsPlugins')?.value;
  const pluginsDescriptor = Object.getOwnPropertyDescriptor(config, 'jsPlugins');
  if (pluginsDescriptor && !('value' in pluginsDescriptor)) {
    return config;
  }
  const jsPlugins: Array<JsPluginEntry> = isJsPluginArray(declaredPlugins)
    ? [...declaredPlugins]
    : [];
  if (!hasVitePlusPlugin(declaredPlugins, pluginSpecifier)) {
    jsPlugins.push({
      name: VITE_PLUS_OXLINT_PLUGIN_NAME,
      specifier: pluginSpecifier,
    });
  }

  const inherited = declaredConfigLayers(config);
  const existingRules = declaredRules(config);
  const rules = existingRules ? { ...existingRules } : {};
  for (const rule of ruleNames) {
    const configured = inherited.some((layer) => {
      const layerRules = declaredRules(layer);
      return layerRules !== undefined && rule in layerRules;
    });
    if (!configured && !(rule in rules)) {
      rules[rule] = 'error';
    }
  }

  const rulesDescriptor = Object.getOwnPropertyDescriptor(config, 'rules');
  if (rulesDescriptor && !('value' in rulesDescriptor)) {
    return config;
  }
  return {
    ...config,
    rules,
    jsPlugins,
  };
}

export function ensureVitePlusLintRuleDefaults<T extends LintConfig>(
  config: T,
  pluginSpecifier = VITE_PLUS_OXLINT_PLUGIN_SPECIFIER,
): T & LintConfig {
  return ensureVitePlusRules(config, pluginSpecifier, [VITEST_MATCHER_TYPES_RULE]);
}

export function ensureVitePlusImportRuleDefaults<T extends LintConfig>(config: T): T & LintConfig {
  return ensureVitePlusRules(config, VITE_PLUS_OXLINT_PLUGIN_SPECIFIER, VITE_PLUS_LINT_RULES);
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
