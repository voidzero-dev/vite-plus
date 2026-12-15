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
  }),
);
writeFileSync(`${name}/src/other.ts`, 'export const other = 1;\n');
