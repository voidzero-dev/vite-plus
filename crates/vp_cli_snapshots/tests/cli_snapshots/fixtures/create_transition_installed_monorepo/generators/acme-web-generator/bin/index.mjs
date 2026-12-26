#!/usr/bin/env node
// Stands in for a published Bingo generator that only packages/web installs.
import fs from 'node:fs';

fs.writeFileSync('generated-by.txt', '@acme/web-generator@1.0.0\n');
