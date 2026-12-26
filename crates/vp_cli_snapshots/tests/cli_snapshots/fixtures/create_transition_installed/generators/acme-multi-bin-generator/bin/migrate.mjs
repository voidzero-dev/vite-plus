#!/usr/bin/env node
// vp create cannot choose this bin, so it never runs in the snapshots.
import fs from 'node:fs';

fs.writeFileSync('migrate.txt', 'migrate\n');
