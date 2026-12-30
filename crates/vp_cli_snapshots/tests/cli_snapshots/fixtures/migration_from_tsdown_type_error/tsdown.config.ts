import { defineConfig } from 'tsdown';

import { entry } from './build/entry.ts';

export default defineConfig({ entry, format: ['cjs'], dts: false });
