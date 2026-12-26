#!/usr/bin/env node
// Stands in for version 2.0.0 of a published Bingo generator.
import fs from 'node:fs';

fs.writeFileSync('generated-by.txt', '@acme/generator@2.0.0\n');
