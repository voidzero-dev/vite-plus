import type { JsonObject } from '../packages/cli/src/utils/json-value.ts';
import { isObjectValue } from '../packages/cli/src/utils/json-value.ts';
import { requireJsonObject } from './json.ts';

function identity(component: JsonObject) {
  const { group, name, version } = component;
  if (typeof name !== 'string' || typeof version !== 'string') {
    throw new Error('Expected a versioned npm component');
  }
  return `${typeof group === 'string' ? group + '/' : ''}${name}@${version}`;
}

function npmComponent(key: string): JsonObject {
  const at = key.lastIndexOf('@');
  const pkg = key.slice(0, at);
  const version = key.slice(at + 1);
  const slash = pkg.indexOf('/');
  const purl = `pkg:npm/${pkg.split('/').map(encodeURIComponent).join('/')}@${encodeURIComponent(version)}`;
  return {
    type: 'library',
    group: slash < 0 ? undefined : pkg.slice(0, slash),
    name: pkg.slice(slash + 1),
    version,
    'bom-ref': purl,
    purl,
  };
}

export function readBundleBom(bom: JsonObject) {
  const metadata = requireJsonObject(bom.metadata, 'SBOM metadata');
  const root = requireJsonObject(metadata.component, 'SBOM root');
  const components = new Map<string, JsonObject>();
  for (const entry of Array.isArray(bom.components) ? bom.components : []) {
    const component = requireJsonObject(entry, 'SBOM component');
    components.set(identity(component), component);
  }
  return { bom, root, key: identity(root), components };
}

type BundleBom = ReturnType<typeof readBundleBom>;

// One inventory per published package. Preserve the plugin's rich metadata
// (including qualified purls) even for components first seen in another build.
export function normalizeBundleBom(
  manifest: JsonObject,
  inputs: Array<BundleBom>,
  catalog: Map<string, JsonObject>,
  included: Set<string>,
) {
  const key = identity(manifest);
  const main = inputs.find((input) => input.key === key);
  if (!main) {
    throw new Error(`Missing root SBOM for ${key}`);
  }
  const raw = new Set<string>();
  for (const input of inputs) {
    // A copied upstream build is itself a component of this package.
    if (input.key !== key) {
      raw.add(input.key);
    }
    for (const id of input.components.keys()) {
      raw.add(id);
    }
  }
  const components = [...included].toSorted().map((id) => catalog.get(id) ?? npmComponent(id));

  // Merge the input graphs, dropping both ends of references to removed
  // components. Don't turn every transitive dependency into a direct one.
  const graph = new Map<string, Set<string>>();
  for (const component of [main.root, ...components]) {
    const ref = component['bom-ref'];
    if (typeof ref !== 'string' || graph.has(ref)) {
      throw new Error(`Missing or duplicate component reference in ${key}`);
    }
    graph.set(ref, new Set());
  }
  for (const { bom } of inputs) {
    for (const row of Array.isArray(bom.dependencies) ? bom.dependencies : []) {
      if (!isObjectValue(row) || typeof row.ref !== 'string') {
        throw new Error(`Invalid dependency in ${key}`);
      }
      const target = graph.get(row.ref);
      if (target && Array.isArray(row.dependsOn)) {
        for (const ref of row.dependsOn) {
          if (typeof ref === 'string' && graph.has(ref)) {
            target.add(ref);
          }
        }
      }
    }
  }
  const dependencies = Array.from(graph, ([ref, refs]) => ({
    ref,
    dependsOn: [...refs].toSorted(),
  }));
  return { raw, bom: { ...main.bom, components, dependencies } };
}
