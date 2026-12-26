#!/usr/bin/env node
// Stands in for version 1.0.0 of a published Bingo generator.
import fs from 'node:fs';

fs.writeFileSync('generated-by.txt', '@acme/generator@1.0.0\n');
