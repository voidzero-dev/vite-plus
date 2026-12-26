import { writeSync } from 'node:fs';

import type { OxlintConfig } from 'oxlint';
import type { InlineConfig } from 'vite';

import { PREFER_VITE_PLUS_IMPORTS_RULE } from '../../oxlint-plugin-config.ts';
import { configNodeEnv } from '../../utils/config-node-env.ts';
import { createMigrationReport } from '../report.ts';
import type { ResolvedEsbuildMinify } from './esbuild-minify.ts';
import { resolvedEsbuildMinify } from './esbuild-minify.ts';
import { checkManualChunksCompat } from './manual-chunks.ts';
import { LINT_CONFIG_RESULT_PREFIX, ROLLDOWN_COMPAT_RESULT_PREFIX } from './protocol.ts';

// Plugin objects and unrelated rule options need not be JSON serializable.
// Return only the settings used by migration's import rewrite, including extends.
function importRuleMetadata(lint: OxlintConfig): OxlintConfig {
  return {
    rules: { [PREFER_VITE_PLUS_IMPORTS_RULE]: lint.rules?.[PREFER_VITE_PLUS_IMPORTS_RULE] },
    extends: lint.extends?.map(importRuleMetadata),
    overrides: lint.overrides?.map((override) => ({
      files: override.files,
      excludeFiles: override.excludeFiles,
      rules: { [PREFER_VITE_PLUS_IMPORTS_RULE]: override.rules?.[PREFER_VITE_PLUS_IMPORTS_RULE] },
    })),
  };
}

function writeWorkerResult(
  prefix: string,
  result:
    | { lint: OxlintConfig | null }
    | { warnings: Array<string>; esbuild: ResolvedEsbuildMinify },
): void {
  writeSync(process.stdout.fd, `${prefix}${JSON.stringify(result)}\n`);
}

async function main(): Promise<void> {
  const rootDir = process.argv[2];
  if (!rootDir) {
    return;
  }

  const flags = new Set(process.argv.slice(3));
  if (flags.has('lint')) {
    const { loadUserConfig } = await import('../../load-user-config.ts');
    process.env.NODE_ENV = configNodeEnv();
    const loaded = await loadUserConfig({ cwd: rootDir, fields: ['lint'] });
    const lint = loaded?.config.lint;
    writeWorkerResult(LINT_CONFIG_RESULT_PREFIX, { lint: lint ? importRuleMetadata(lint) : null });
    return;
  }

  const { resolveConfig } = await import('../../index.js');
  const { withConfigMetadataResolution } = await import('../../define-config.js');
  // Vite adds `charset` and `legalComments` to the resolved `esbuild` option.
  // The last `config` hook reads the option that the config and its plugins
  // supply, before Vite adds those defaults.
  let esbuild: unknown;
  const compatConfig: InlineConfig = {
    root: rootDir,
    logLevel: 'silent',
    configLoader: flags.has('bundle') ? 'bundle' : 'runner',
    plugins: [
      {
        name: 'vite-plus:read-esbuild-option',
        enforce: 'post',
        config: {
          order: 'post',
          handler(userConfig) {
            esbuild = userConfig.esbuild;
          },
        },
      },
    ],
  };
  if (flags.has('ssr')) {
    compatConfig.build = { ssr: true };
  }
  // The runner avoids bundler warnings during compatibility checks, but it
  // cannot run CommonJS, so the parent asks for the bundle loader for a
  // CommonJS config. The check resolves the config as `vite build` does, so a
  // config function gets the production mode. With the `ssr` flag, it
  // resolves the config as `vite build --ssr` does.
  const config = await withConfigMetadataResolution(() =>
    resolveConfig(compatConfig, 'build', 'production', 'production'),
  );
  const report = createMigrationReport();
  checkManualChunksCompat(config.build?.rollupOptions?.output, report);
  writeWorkerResult(ROLLDOWN_COMPAT_RESULT_PREFIX, {
    warnings: report.warnings,
    esbuild: resolvedEsbuildMinify({
      build: config.build,
      environments: config.environments,
      esbuild,
    }),
  });
}

// Exit even if project plugins left active handles. On failure, the parent
// detects the missing result and applies the policy for the requested probe.
try {
  await main();
} finally {
  process.exit(0);
}
