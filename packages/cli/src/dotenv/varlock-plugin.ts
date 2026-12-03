// The varlock plugin that `@plugin(vite-plus)` loads through the `./plugin`
// export. It is built as one CommonJS file: varlock runs it with its own
// `varlock/plugin-lib`, so it works with the varlock copy that loads it.

import type { CodeGenContext } from 'varlock/plugin-lib';
import { plugin } from 'varlock/plugin-lib';

import { addVitePlusDotenvTypes } from './typegen.ts';

/**
 * `@generateVitePlusTypes` takes the options of `@generateTsTypes`. It runs
 * varlock's own TypeScript generator, then adds types for `vite-plus/dotenv`,
 * so varlock writes the final file itself on every load.
 */
plugin.registerCodeGenerator({
  decoratorName: 'generateVitePlusTypes',
  async generate(ctx: CodeGenContext) {
    const typescript = ctx.graph.codeGeneratorsRegistry.generateTsTypes;
    if (typescript === undefined) {
      throw new Error('This varlock version has no built-in @generateTsTypes generator.');
    }
    return addVitePlusDotenvTypes(await typescript.generate(ctx));
  },
});
