import type { JsonObject } from '../packages/cli/src/utils/json-value.ts';
import { requireJsonObject } from './json.ts';

export interface BundleBom {
  bom: JsonObject;
  root: JsonObject;
  key: string;
  components: Map<string, JsonObject>;
}

export function componentId(component: JsonObject): string {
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

export function readBundleBom(bom: JsonObject): BundleBom {
  const metadata = requireJsonObject(bom.metadata, 'SBOM metadata');
  const root = requireJsonObject(metadata.component, 'SBOM root');
  const components = new Map<string, JsonObject>();
  for (const entry of Array.isArray(bom.components) ? bom.components : []) {
    const component = requireJsonObject(entry, 'SBOM component');
    components.set(componentId(component), component);
  }
  return { bom, root, key: componentId(root), components };
}

interface NormalizedBom {
  raw: Set<string>;
  bom: JsonObject;
}

// One inventory per published package. Preserve the plugin's rich metadata
// (including qualified purls) even for components first seen in another build.
export function normalizeBundleBom(
  rootKey: string,
  inputs: Array<BundleBom>,
  catalog: Map<string, JsonObject>,
  included: Set<string>,
  imports: Map<string, Set<string>>,
): NormalizedBom {
  const main = inputs.find((input) => input.key === rootKey);
  if (!main) {
    throw new Error(`Missing root SBOM for ${rootKey}`);
  }
  const raw = new Set<string>();
  for (const input of inputs) {
    // A copied upstream build is itself a component of this package.
    if (input.key !== rootKey) {
      raw.add(input.key);
    }
    for (const id of input.components.keys()) {
      raw.add(id);
    }
  }
  const components = [...included].toSorted().map((id) => catalog.get(id) ?? npmComponent(id));
  const dependencies = dependencyGraph(main, components, imports);
  return { raw, bom: { ...main.bom, components, dependencies } };
}

// Resolve imports to the final BOM references, including any purl qualifiers.
function dependencyGraph(
  main: BundleBom,
  components: Array<JsonObject>,
  imports: Map<string, Set<string>>,
): Array<JsonObject> {
  const refs = new Map<string, string>();
  const seen = new Set<string>();
  for (const component of [main.root, ...components]) {
    const ref = component['bom-ref'];
    if (typeof ref !== 'string' || seen.has(ref)) {
      throw new Error(`Missing or duplicate component reference in ${main.key}`);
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
    // An empty row would assert that this component has no dependencies.
    if (dependsOn.length) {
      dependencies.push({ ref, dependsOn: dependsOn.toSorted() });
    }
  }
  return dependencies;
}
