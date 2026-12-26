#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require('node:fs');

// vp create @tanstack/start runs @tanstack/cli create <name>.
const name = process.argv[3];
mkdirSync(`${name}/src`, { recursive: true });
writeFileSync(
  `${name}/package.json`,
  JSON.stringify({
    name,
    dependencies: { '@tanstack/react-start': 'file:../../react-start' },
    devDependencies: { vite: '^8.0.0' },
    scripts: {
      'generate-routes': `node -e "const fs = require('node:fs'); if (!fs.existsSync('node_modules/vite-plus/package.json')) process.exit(1); fs.writeFileSync('src/routeTree.gen.ts', 'export const route = 1;\\n')"`,
    },
  }),
);
writeFileSync(`${name}/.cta.json`, '{"mode":"file-router","framework":"react"}');
writeFileSync(`${name}/src/other.ts`, 'export const other = 1;\n');
