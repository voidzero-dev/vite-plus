import { describe, expect, test } from 'vitest';

import { syncCrateVersions } from '../patch-oxc-node.ts';

describe('syncCrateVersions', () => {
  const cargoToml = `[dependencies]
globstar = "=0.0.7"
oxc = { version = "0.153.0", features = [
  "codegen",
] }
oxc_resolver = { version = "11.24.3" }
oxc_sourcemap = "9"
`;
  const workspaceToml = `globstar = "0.0.8"
oxc = { version = "0.159.0" }
oxc_sourcemap = "10.0.0"
`;

  test('follows the workspace oxc, sourcemap, and globstar versions and leaves other crates alone', () => {
    const patched = syncCrateVersions(cargoToml, workspaceToml);
    expect(patched).toContain('globstar = "0.0.8"');
    expect(patched).toContain('oxc = { version = "0.159.0", features = [');
    expect(patched).toContain('oxc_sourcemap = "10.0.0"');
    expect(patched).toContain('oxc_resolver = { version = "11.24.3" }');
    expect(syncCrateVersions(patched, workspaceToml)).toBe(patched);
  });

  test('fails without a crate that it aligns', () => {
    expect(() => syncCrateVersions('[dependencies]\n', workspaceToml)).toThrow(/`oxc` dependency/);
    expect(() => syncCrateVersions(cargoToml.replace('globstar', 'other'), workspaceToml)).toThrow(
      /`globstar` dependency in oxc-node\/Cargo\.toml/,
    );
  });
});
