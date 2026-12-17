import type { JsonObject } from '../packages/cli/src/utils/json-value.ts';
import { requireJsonObject } from './json.ts';

export function componentId(component: JsonObject) {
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
    components.set(componentId(component), component);
  }
  return { bom, root, key: componentId(root), components };
}

type BundleBom = ReturnType<typeof readBundleBom>;

// One inventory per published package. Preserve the plugin's rich metadata
// (including qualified purls) even for components first seen in another build.
export function normalizeBundleBom(
  manifest: JsonObject,
  inputs: Array<BundleBom>,
  catalog: Map<string, JsonObject>,
  included: Set<string>,
  imports: Map<string, Set<string>>,
) {
  const key = componentId(manifest);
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

  // Resolve observed imports to the final BOM references, including qualifiers.
  // Omit unknown relationships instead of asserting that a package has no dependencies.
  const refs = new Map<string, string>();
  const seen = new Set<string>();
  for (const component of [main.root, ...components]) {
    const ref = component['bom-ref'];
    if (typeof ref !== 'string' || seen.has(ref)) {
      throw new Error(`Missing or duplicate component reference in ${key}`);
    }
    seen.add(ref);
    refs.set(componentId(component), ref);
  }
  const dependencies = [];
  for (const [id, ref] of refs) {
    const dependsOn = [];
    for (const target of imports.get(id) ?? []) {
      const dependency = refs.get(target);
      if (dependency) {
        dependsOn.push(dependency);
      }
    }
    if (dependsOn.length) {
      dependencies.push({ ref, dependsOn: dependsOn.toSorted() });
    }
  }
  return { raw, bom: { ...main.bom, components, dependencies } };
}
