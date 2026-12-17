/// <reference lib="es2023.array" />
/// <reference types="node" />

// Run after the release build. All publishable artifacts have already been uploaded.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import type { JsonObject } from '../../packages/cli/src/utils/json-value.ts';
import { isStringRecord } from '../../packages/cli/src/utils/json-value.ts';
import { readJsonObject } from '../../scripts/json.ts';
import { normalizeBundleBom, readBundleBom } from '../../scripts/normalize-bundle-sbom.ts';

const root = resolve(import.meta.dirname, '../..');
const reportDir = join(root, 'tmp/bundled-sbom');
const inputDir = join(reportDir, 'inputs');
const packages = ['cli', 'core', 'prompts'];
const env = { ...process.env, BUNDLE_SBOM_DIR: inputDir, RELEASE_BUILD: 'true' };

function hashOutputs() {
  const files = new Map<string, string>();
  for (const pkg of packages) {
    const paths = globSync(`packages/${pkg}/dist/**/*.{js,mjs,cjs}`, { cwd: root });
    if (!paths.length) {
      throw new Error(`Build ${pkg} before generating the SBOM report`);
    }
    for (const file of paths) {
      files.set(
        file,
        createHash('sha256')
          .update(readFileSync(join(root, file)))
          .digest('hex'),
      );
    }
  }
  return files;
}

// Core copies Rolldown's dist. The upstream build does not export its config.
// Instrument a temporary sibling to keep its imports and cwd unchanged.
function buildRolldown() {
  const cwd = join(root, 'rolldown/packages/rolldown');
  const source = readFileSync(join(cwd, 'build.ts'), 'utf8');
  const build = 'await build(config);';
  if (!source.includes(build)) {
    throw new Error('Update the SBOM hook for the pinned Rolldown build');
  }
  const file = join(cwd, `build-sbom-${process.pid}.ts`);
  const instrumented = source.replace(
    build,
    `config.plugins = [config.plugins, bundleSbom('core-rolldown')];\n    ${build}`,
  );
  writeFileSync(
    file,
    `import { bundleSbom } from '../../../scripts/bundle-sbom.ts';\n${instrumented}`,
    { flag: 'wx' },
  );
  try {
    execFileSync(process.execPath, ['--import', '@oxc-node/core/register', '-C', 'dev', file], {
      cwd,
      env,
      stdio: 'inherit',
    });
  } finally {
    rmSync(file);
  }
}

const before = hashOutputs();
rmSync(reportDir, { recursive: true, force: true });
mkdirSync(inputDir, { recursive: true });
buildRolldown();
for (const args of [
  [
    '--filter',
    '@voidzero-dev/vite-plus-core',
    '--filter',
    '@voidzero-dev/vite-plus-prompts',
    'build',
  ],
  ['--filter', 'vite-plus', 'build-ts'],
]) {
  execFileSync('pnpm', args, { cwd: root, env, stdio: 'inherit' });
}

const after = hashOutputs();
const changed = [...new Set([...before.keys(), ...after.keys()])]
  .filter((file) => before.get(file) !== after.get(file))
  .toSorted();

// Only the three normalized SBOMs and the reports leave this directory.
// Absolute module paths are private build inputs.
const chunks = new Map<string, Array<string>>();
const boms = new Map<string, ReturnType<typeof readBundleBom>>();
const catalog = new Map<string, JsonObject>();
for (const file of readdirSync(inputDir).toSorted()) {
  const data = readJsonObject(join(inputDir, file));
  if (file.endsWith('.chunks.json')) {
    for (const [output, ids] of Object.entries(data)) {
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) {
        throw new Error(`Invalid module IDs in ${file}`);
      }
      chunks.set(output, ids);
    }
  } else if (file.endsWith('.cdx.json')) {
    const input = readBundleBom(data);
    boms.set(file, input);
    catalog.set(input.key, input.root);
    for (const [key, component] of input.components) {
      catalog.set(key, component);
    }
  }
}
rmSync(inputDir, { recursive: true });

const manifests = new Map<string, JsonObject>();
function sourcePackage(id: string) {
  // First-party sources, including generated shims, aren't third-party packages.
  if (id.startsWith(join(root, 'packages') + '/') && !id.includes('/node_modules/')) {
    return undefined;
  }
  // Walk up from the actual module, skipping nested type-only package.json
  // files. This works for both vendored source and parallel pnpm versions.
  for (let dir = dirname(id); dir !== root && dir !== dirname(dir); dir = dirname(dir)) {
    if (basename(dir) === 'node_modules') {
      break;
    }
    const path = join(dir, 'package.json');
    if (!existsSync(path)) {
      continue;
    }
    const manifest = manifests.get(path) ?? readJsonObject(path);
    manifests.set(path, manifest);
    if (typeof manifest.name === 'string' && typeof manifest.version === 'string') {
      return { key: `${manifest.name}@${manifest.version}`, inlined: manifest.inlinedDependencies };
    }
  }
  return undefined;
}

function collectEvidence(pkg: string) {
  const evidence = new Map<string, Set<string>>();
  const nested = new Set<string>();
  function add(key: string, file: string) {
    const paths = evidence.get(key) ?? new Set<string>();
    paths.add(file);
    evidence.set(key, paths);
  }

  // Start from surviving files, not all chunks ever emitted. Following the
  // input paths also expands copied or re-bundled outputs of earlier builds.
  for (const file of after.keys()) {
    if (!file.startsWith(`packages/${pkg}/dist/`)) {
      continue;
    }
    const sources = new Set(chunks.get(join(root, file)));
    for (const id of sources) {
      for (const source of chunks.get(id) ?? []) {
        sources.add(source);
      }
      const owner = sourcePackage(id);
      if (!owner) {
        continue;
      }
      add(owner.key, file);
      // Upstream inlinedDependencies can include types. Only count entries
      // with a source marker in the JS module that reached this chunk.
      if (isStringRecord(owner.inlined)) {
        const code = readFileSync(id, 'utf8');
        for (const [dep, version] of Object.entries(owner.inlined)) {
          if (code.includes(`/node_modules/${dep}/`)) {
            nested.add(`${dep}@${version} via ${owner.key}`);
            add(`${dep}@${version}`, file);
          }
        }
      }
    }
  }
  return { evidence, nested };
}

function difference(a: Set<string>, b: Set<string>) {
  return [...a].filter((key) => !b.has(key)).toSorted();
}

function compare(raw: Set<string>, final: Set<string>, output: Set<string>) {
  return {
    rawCount: raw.size,
    added: difference(final, raw),
    removed: difference(raw, final),
    sbomCount: final.size,
    outputCount: output.size,
    sbomOnly: difference(final, output),
    outputOnly: difference(output, final),
  };
}

const results = [];
for (const pkg of packages) {
  const { evidence, nested } = collectEvidence(pkg);
  const inputs = [...boms].filter(
    ([file]) => file === `${pkg}.cdx.json` || file.startsWith(`${pkg}-`),
  );
  const included = new Set(evidence.keys());
  const { raw, bom } = normalizeBundleBom(
    readJsonObject(join(root, 'packages', pkg, 'package.json')),
    inputs.map(([, input]) => input),
    catalog,
    included,
  );
  const path = join(reportDir, `${pkg}.cdx.json`);
  writeFileSync(path, JSON.stringify(bom, null, 2) + '\n');
  const final = new Set(readBundleBom(readJsonObject(path)).components.keys());
  results.push({
    pkg,
    inputs: inputs.map(([file]) => file),
    rawComponents: [...raw].toSorted(),
    components: [...final].toSorted(),
    ...compare(raw, final, included),
    nested: [...nested].toSorted(),
    evidence: Object.fromEntries(
      [...evidence]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([key, paths]) => [key, [...paths].toSorted()]),
    ),
  });
}

const combined = compare(
  new Set(results.flatMap((result) => result.rawComponents)),
  new Set(results.flatMap((result) => result.components)),
  new Set(results.flatMap((result) => Object.keys(result.evidence))),
);
const summary = [
  '## Bundled JavaScript dependencies',
  '',
  changed.length
    ? `**Rebuild differs from release** in ${changed.length} files. See report.json.`
    : `All ${before.size} JavaScript files match the release build (SHA-256).`,
  '',
  '| Package | Plugin | Added | Removed | Final SBOM | Output | SBOM only | Output only |',
  '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
];
for (const row of [...results, { pkg: 'Unique across packages', ...combined }]) {
  summary.push(
    `| ${row.pkg} | ${row.rawCount} | ${row.added.length} | ${row.removed.length} | ${row.sbomCount} | ${row.outputCount} | ${row.sbomOnly.length} | ${row.outputOnly.length} |`,
  );
}
summary.push(
  '',
  'Each count represents unique package versions. The final SBOM uses the module IDs of surviving chunks, copied files and identifiable inlined dependencies. See `report.json` for output paths.',
);
for (const result of results) {
  for (const [label, list] of [
    ['Added', result.added],
    ['Removed', result.removed],
    ['SBOM only', result.sbomOnly],
    ['Output only', result.outputOnly],
  ] as const) {
    if (list.length) {
      summary.push(
        '',
        `**${result.pkg} · ${label}** ${list.map((key) => '`' + key + '`').join(', ')}`,
      );
    }
  }
}

const markdown = summary.join('\n') + '\n';
writeFileSync(
  join(reportDir, 'report.json'),
  JSON.stringify({ files: before.size, changed, combined, results }, null, 2) + '\n',
);
writeFileSync(join(reportDir, 'report.md'), markdown);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
}
console.log(markdown);
