// The Rolldown types of upstream Vite, which has no `vite/rolldown` entry.
// `#rolldown-types` in `package.json` selects this file when that entry is missing.
import type { Rolldown } from 'vite' with { 'resolution-mode': 'import' };
export = Rolldown;
