#!/usr/bin/env node
// Stands in for a published Bingo generator that `vp create acme-lib` finds
// through its create- name.
import fs from 'node:fs';

console.log(`create-acme-lib ${process.argv.slice(2).join(' ')}`);
fs.mkdirSync('src', { recursive: true });
fs.writeFileSync('src/lib.ts', "export const name = 'acme-lib';\n");
