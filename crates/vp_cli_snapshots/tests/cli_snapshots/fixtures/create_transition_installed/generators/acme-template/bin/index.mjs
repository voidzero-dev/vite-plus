#!/usr/bin/env node
// Stands in for a published Bingo generator whose repository is the project's
// own repository. `vp create --transition` must stop before it runs.
import fs from 'node:fs';

fs.writeFileSync('ran-acme-template.txt', 'the generator ran\n');
