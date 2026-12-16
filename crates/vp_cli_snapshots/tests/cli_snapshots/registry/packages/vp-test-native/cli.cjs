#!/usr/bin/env node
try {
  require.resolve(`@vp-test/binding-${process.platform}-${process.arch}/package.json`);
  process.stdout.write('Binding loaded\n');
} catch {
  console.error('Binding missing');
  process.exitCode = 1;
}
