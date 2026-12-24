// Run after the release build. All publishable artifacts have already been uploaded.
import assert from 'node:assert/strict';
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
import { join, resolve } from 'node:path';

import type { JsonObject, JsonValue } from '../../packages/cli/src/utils/json-value.ts';
import { isStringRecord } from '../../packages/cli/src/utils/json-value.ts';
import { modulePackage } from '../../scripts/bundle-sbom.ts';
import { readLicenseNotices } from '../../scripts/generate-license.ts';
import { readJsonObject, requireJsonObject } from '../../scripts/json.ts';
import type { BundleBom } from '../../scripts/normalize-bundle-sbom.ts';
import {
  componentId,
  normalizeBundleBom,
  readBundleBom,
} from '../../scripts/normalize-bundle-sbom.ts';

const root = resolve(import.meta.dirname, '../..');
const reportDir = join(root, 'tmp/bundled-sbom');
const inputDir = join(reportDir, 'inputs');
const packages = ['cli', 'core', 'prompts'];
const licensePaths = new Map([
  ['cli', 'packages/cli/LICENSE'],
  ['core', 'packages/core/LICENSE'],
  ['prompts', 'packages/prompts/dist/LICENSE'],
]);
const env = { ...process.env, BUNDLE_SBOM_DIR: inputDir, RELEASE_BUILD: 'true' };

function hashOutputs(): Map<string, string> {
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

function readLicenses(): Map<string, string> {
  const contents = new Map<string, string>();
  for (const [pkg, file] of licensePaths) {
    if (!existsSync(join(root, file))) {
      throw new Error(`Build ${pkg} before generating the SBOM report: ${file} is missing`);
    }
    contents.set(pkg, readFileSync(join(root, file), 'utf8'));
  }
  return contents;
}

// Core copies Rolldown's dist. The upstream build does not export its config.
// Instrument a temporary sibling to keep its imports and cwd unchanged.
function buildRolldown(): void {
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

function rebuildPackages(): void {
  rmSync(reportDir, { recursive: true, force: true });
  mkdirSync(inputDir, { recursive: true });
  buildRolldown();
  const options = { cwd: root, env, stdio: 'inherit' } as const;
  execFileSync(
    'pnpm',
    [
      '--filter',
      '@voidzero-dev/vite-plus-core',
      '--filter',
      '@voidzero-dev/vite-plus-prompts',
      'build',
    ],
    options,
  );
  execFileSync('pnpm', ['--filter', 'vite-plus', 'build-ts'], options);
}

// The rebuild replaces the uploaded files. Read them first.
const before = hashOutputs();
const licenses = readLicenses();
rebuildPackages();
const after = hashOutputs();
const rebuiltLicenses = readLicenses();
const changedLicenses = [...licensePaths].flatMap(([pkg, file]) =>
  licenses.get(pkg) === rebuiltLicenses.get(pkg) ? [] : [file],
);
const changed = [...new Set([...before.keys(), ...after.keys()])]
  .filter((file) => before.get(file) !== after.get(file))
  .toSorted();

function readChunkModules(
  sources: JsonValue | undefined,
  file: string,
): Map<string, Array<string>> {
  const modules = new Map<string, Array<string>>();
  for (const [id, importers] of Object.entries(requireJsonObject(sources, file))) {
    if (!Array.isArray(importers) || !importers.every((path) => typeof path === 'string')) {
      throw new Error(`Invalid importers in ${file}`);
    }
    modules.set(id, importers);
  }
  return modules;
}

// Absolute module paths stay in the private build inputs.
const chunks = new Map<string, Map<string, Array<string>>>();
const boms = new Map<string, BundleBom>();
const catalog = new Map<string, JsonObject>();
for (const file of readdirSync(inputDir).toSorted()) {
  const data = readJsonObject(join(inputDir, file));
  if (file.endsWith('.chunks.json')) {
    for (const [output, sources] of Object.entries(data)) {
      chunks.set(output, readChunkModules(sources, file));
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

// Expand copied and re-bundled chunks starting from a file that survived the build.
function* sourceModules(file: string): Generator<[string, Array<string>]> {
  const inputs = new Set([join(root, file)]);
  for (const input of inputs) {
    for (const entry of chunks.get(input) ?? []) {
      const [id] = entry;
      if (chunks.has(id)) {
        inputs.add(id);
      }
      yield entry;
    }
  }
}

function add(map: Map<string, Set<string>>, key: string, value: string): void {
  const values = map.get(key) ?? new Set<string>();
  values.add(value);
  map.set(key, values);
}

// Upstream inlinedDependencies can include types. Require a source marker
// in the JavaScript that reached the final chunk.
function* inlinedComponents(id: string, inlined: JsonValue | undefined): Generator<string> {
  if (!isStringRecord(inlined)) {
    return;
  }
  const code = readFileSync(id, 'utf8');
  for (const [dep, version] of Object.entries(inlined)) {
    if (code.includes(`/node_modules/${dep}/`)) {
      yield `${dep}@${version}`;
    }
  }
}

interface BundleEvidence {
  evidence: Map<string, Set<string>>;
  imports: Map<string, Set<string>>;
  nested: Set<string>;
}

function collectEvidence(pkg: string, rootKey: string): BundleEvidence {
  const evidence = new Map<string, Set<string>>();
  const imports = new Map<string, Set<string>>();
  const nested = new Set<string>();

  function sourcePackage(id: string) {
    // First-party modules and generated shims belong to the published root.
    if (id.startsWith(join(root, 'packages') + '/') && !id.includes('/node_modules/')) {
      return { key: rootKey, inlined: undefined };
    }
    return modulePackage(id);
  }

  for (const file of after.keys()) {
    if (!file.startsWith(`packages/${pkg}/dist/`)) {
      continue;
    }
    for (const [id, importers] of sourceModules(file)) {
      const owner = sourcePackage(id);
      if (!owner || owner.key === rootKey) {
        continue;
      }
      add(evidence, owner.key, file);
      for (const importer of importers) {
        const parent = sourcePackage(importer);
        if (parent && parent.key !== owner.key) {
          add(imports, parent.key, owner.key);
        }
      }
      for (const key of inlinedComponents(id, owner.inlined)) {
        nested.add(`${key} via ${owner.key}`);
        add(evidence, key, file);
        add(imports, owner.key, key);
      }
    }
  }
  return { evidence, nested, imports };
}

interface InventoryDiff {
  rawCount: number;
  added: Array<string>;
  removed: Array<string>;
  sbomCount: number;
}

function compare(raw: Set<string>, final: Set<string>): InventoryDiff {
  return {
    rawCount: raw.size,
    added: [...final.difference(raw)].toSorted(),
    removed: [...raw.difference(final)].toSorted(),
    sbomCount: final.size,
  };
}

interface NoticeGaps {
  // No entry for this version.
  missing: Array<string>;
  // The entry has neither a license identifier nor a license text.
  withoutLicense: Array<string>;
  // The entry has only a license identifier.
  withoutText: Array<string>;
}

function noticeGaps(pkg: string, components: Iterable<string>): NoticeGaps {
  const notices = readLicenseNotices(licenses.get(pkg) ?? '');
  const gaps: NoticeGaps = { missing: [], withoutLicense: [], withoutText: [] };
  // The LICENSE can also list packages that are not SBOM components, for example
  // the source that Rolldown copies.
  for (const id of new Set([...components, ...notices.keys()].toSorted())) {
    const notice = notices.get(id);
    if (!notice) {
      gaps.missing.push(id);
    } else if (!notice.hasText) {
      (notice.hasLicense ? gaps.withoutText : gaps.withoutLicense).push(id);
    }
  }
  return gaps;
}

const results = [];
for (const pkg of packages) {
  const rootKey = componentId(readJsonObject(join(root, 'packages', pkg, 'package.json')));
  const { evidence, nested, imports } = collectEvidence(pkg, rootKey);
  const inputs = [...boms].filter(
    ([file]) => file === `${pkg}.cdx.json` || file.startsWith(`${pkg}-`),
  );
  const included = new Set(evidence.keys());
  const { raw, bom } = normalizeBundleBom(
    rootKey,
    inputs.map(([, input]) => input),
    catalog,
    included,
    imports,
  );
  const path = join(reportDir, `${pkg}.cdx.json`);
  writeFileSync(path, JSON.stringify(bom, null, 2) + '\n');
  const final = new Set(readBundleBom(readJsonObject(path)).components.keys());
  assert.deepEqual(final, included, `Component IDs changed after writing the ${pkg} SBOM`);
  results.push({
    pkg,
    inputs: inputs.map(([file]) => file),
    rawComponents: [...raw].toSorted(),
    components: [...final].toSorted(),
    ...compare(raw, final),
    nested: [...nested].toSorted(),
    notices: noticeGaps(pkg, final),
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
);
const summary = [
  '## Bundled JavaScript dependencies',
  '',
  changed.length
    ? `**Rebuild differs from release** in ${changed.length} files. See report.json.`
    : `All ${before.size} JavaScript files match the release build (SHA-256).`,
  '',
  ...(changedLicenses.length
    ? [`**Rebuilt license files differ from release** ${changedLicenses.join(', ')}`, '']
    : []),
  '| Package | Plugin | Added | Removed | Final SBOM |',
  '| --- | ---: | ---: | ---: | ---: |',
];
for (const row of [...results, { pkg: 'Unique across packages', ...combined }]) {
  summary.push(
    `| ${row.pkg} | ${row.rawCount} | ${row.added.length} | ${row.removed.length} | ${row.sbomCount} |`,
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
    ['Missing in LICENSE', result.notices.missing],
    ['No license identifier or text in LICENSE', result.notices.withoutLicense],
    ['No license text in LICENSE', result.notices.withoutText],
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
  JSON.stringify({ files: before.size, changed, changedLicenses, combined, results }, null, 2) +
    '\n',
);
writeFileSync(join(reportDir, 'report.md'), markdown);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
}
console.log(markdown);
