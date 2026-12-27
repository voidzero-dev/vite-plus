#!/usr/bin/env node
// Stands in for a published Bingo generator whose template owns `package.json`.
import fs from 'node:fs';

const pkg = { name: 'web', private: true, scripts: { prepare: 'vp config' } };
fs.writeFileSync('package.json', `${JSON.stringify(pkg, null, 2)}\n`);
