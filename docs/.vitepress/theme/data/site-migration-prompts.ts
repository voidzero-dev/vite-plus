import { createMigrationPrompts } from './migration-prompts.ts';

export const { migrationPrompt, upgradePrompt, setupPrompt } = createMigrationPrompts({
  docsOrigin: __DOCS_ORIGIN__,
  installShUrl: __DOCS_INSTALL_SH_URL__,
  installPs1Url: __DOCS_INSTALL_PS1_URL__,
});
