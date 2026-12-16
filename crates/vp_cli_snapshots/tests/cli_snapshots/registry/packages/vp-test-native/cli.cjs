#!/usr/bin/env node
try {
  require.resolve(`@vp-test/binding-${process.platform}-${process.arch}/package.json`);
  console.log('Binding loaded');
} catch {
  console.error('Binding missing');
  process.exitCode = 1;
}
