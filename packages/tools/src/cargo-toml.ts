// Cargo.toml version helpers shared by `sync-remote` and `patch-oxc-node`. Keep this
// module free of package imports: CI runs `patch-oxc-node` before installing dependencies.

function escapeRegExp(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

// Parse every `oxc*` crate version from a Cargo.toml in a single pass, keyed by
// crate name. Handles both the bare `oxc_x = "X"` form and the inline-table
// `oxc = { version = "X", features = [...] }` form (which may span lines, but
// always lists `version` before its `[...]` feature array, so `[^}]*?` reaches
// it without crossing the closing `}`).
export function parseCargoOxcVersions(src: string): Map<string, string> {
  const versions = new Map<string, string>();
  const re = /^\s*(oxc[\w-]*)\s*=\s*(?:"([^"]+)"|\{[^}]*?version\s*=\s*"([^"]+)")/gm;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    versions.set(m[1], m[2] ?? m[3]);
  }
  return versions;
}

// The version of a single crate entry, in either form that `parseCargoOxcVersions` reads.
export function getCargoCrateVersion(src: string, key: string): string | undefined {
  const re = new RegExp(
    `^\\s*${escapeRegExp(key)}\\s*=\\s*(?:"([^"]+)"|\\{[^}]*?version\\s*=\\s*"([^"]+)")`,
    'm',
  );
  const match = re.exec(src);
  return match?.[1] ?? match?.[2];
}

// Replace the version of a single crate entry in-place, preserving features,
// formatting, and surrounding text. Only the first matching entry is rewritten.
export function replaceCargoCrateVersion(src: string, key: string, newVersion: string): string {
  const escaped = escapeRegExp(key);
  const bareRe = new RegExp(`^(\\s*${escaped}\\s*=\\s*")[^"]+(")`, 'm');
  if (bareRe.test(src)) {
    return src.replace(bareRe, `$1${newVersion}$2`);
  }
  const tableStart = new RegExp(`^\\s*${escaped}\\s*=\\s*\\{`, 'm').exec(src);
  if (!tableStart) {
    return src;
  }
  const start = tableStart.index;
  const close = src.indexOf('}', start);
  const end = close >= 0 ? close : src.length;
  const table = src.slice(start, end).replace(/(version\s*=\s*")[^"]+(")/, `$1${newVersion}$2`);
  return src.slice(0, start) + table + src.slice(end);
}

interface CargoDependency {
  name: string;
  /** The TOML value: a quoted requirement or an inline table. */
  value: string;
  end: number;
}

/** Returns the bounds of the `[workspace.dependencies]` table, header included. */
export function findWorkspaceDependencies(src: string) {
  const header = '[workspace.dependencies]';
  const start = src.indexOf(header);
  if (start < 0) {
    return undefined;
  }
  const bodyStart = start + header.length;
  const nextHeader = src.slice(bodyStart).search(/\n\[[^\]\n]+\]/);
  return { start, end: nextHeader < 0 ? src.length : bodyStart + nextHeader };
}

function parseDependencies(section: string): Array<CargoDependency> {
  const dependencies: Array<CargoDependency> = [];
  const entry = /^([\w-]+)[ \t]*=[ \t]*/gm;
  for (let match = entry.exec(section); match; match = entry.exec(section)) {
    const valueStart = entry.lastIndex;
    let end = valueStart;
    let depth = 0;
    let quoted = false;
    // An inline table can span lines. The value ends where every bracket is closed.
    for (; end < section.length; end++) {
      const char = section[end];
      if (char === '"') {
        quoted = !quoted;
      } else if (!quoted && (char === '{' || char === '[')) {
        depth += 1;
      } else if (!quoted && (char === '}' || char === ']')) {
        depth -= 1;
      } else if (!quoted && depth === 0 && (char === '\n' || char === '#')) {
        break;
      }
    }
    const value = section.slice(valueStart, end).trimEnd();
    dependencies.push({
      name: match[1],
      value,
      end: valueStart + value.length,
    });
    entry.lastIndex = end;
  }
  return dependencies;
}

function dependencyRequirement({ value }: CargoDependency): string | undefined {
  return (/^"([^"]+)"/.exec(value) ?? /\bversion\s*=\s*"([^"]+)"/.exec(value))?.[1];
}

function parsePlainRequirement(requirement: string): Array<number> | undefined {
  return /^\d+(?:\.\d+){0,2}$/.test(requirement) ? requirement.split('.').map(Number) : undefined;
}

// Whether `next` starts at a higher version than `current`. A requirement with an
// operator in the root manifest is a deliberate constraint, so it never counts as older.
function raisesRequirement(current: string, next: string): boolean {
  const from = parsePlainRequirement(current);
  const to = parsePlainRequirement(next.replace(/^[=^]\s*/, ''));
  if (!from || !to) {
    return false;
  }
  for (let index = 0; index < 3; index++) {
    const difference = (to[index] ?? 0) - (from[index] ?? 0);
    if (difference !== 0) {
      return difference > 0;
    }
  }
  return false;
}

/** Returns the dependency names that a crate manifest inherits from its workspace. */
export function parseInheritedDependencies(cargoToml: string): Array<string> {
  const inherited = /^([\w-]+)(?:\.workspace\s*=\s*true|\s*=\s*\{[^}]*?\bworkspace\s*=\s*true)/gm;
  return Array.from(cargoToml.matchAll(inherited), (match) => match[1]);
}

export interface CargoDependencyChange {
  key: string;
  from?: string;
  to: string;
}

/**
 * Makes the root `[workspace.dependencies]` cover the vendored Rolldown crates. They
 * inherit from the root workspace, so cargo rejects a Rolldown commit that adds a crate
 * or a registry dependency until the root declares it.
 *
 * Adds each missing dependency that a Rolldown crate inherits, and raises a shared
 * requirement that is older than Rolldown's. Keeps root features and every requirement
 * with an operator. `syncCargoOxcVersions` runs first and sets the `oxc*` entries of the
 * root to the versions of Rolldown, so this pass only adds an `oxc*` crate that the root
 * does not declare.
 */
export function syncCargoRolldownDependencies(
  mainCargoSrc: string,
  rolldownCargoSrc: string,
  inherited: ReadonlySet<string>,
) {
  const changes: Array<CargoDependencyChange> = [];
  const bounds = findWorkspaceDependencies(mainCargoSrc);
  const rolldownBounds = findWorkspaceDependencies(rolldownCargoSrc);
  if (!bounds || !rolldownBounds) {
    return { content: mainCargoSrc, changes };
  }

  let section = mainCargoSrc.slice(bounds.start, bounds.end);
  const upstream = parseDependencies(
    rolldownCargoSrc.slice(rolldownBounds.start, rolldownBounds.end),
  );
  for (const dependency of upstream) {
    const { name } = dependency;
    if (!inherited.has(name)) {
      continue;
    }
    const entries = parseDependencies(section);
    const existing = entries.find((entry) => entry.name === name);
    if (existing) {
      const from = dependencyRequirement(existing);
      const to = dependencyRequirement(dependency);
      if (from && to && raisesRequirement(from, to)) {
        section = replaceCargoCrateVersion(section, name, to);
        changes.push({ key: name, from, to });
      }
      continue;
    }

    const isCrate = isPathDependency(dependency);
    // Root entries of vendored crates have no version: only the path selects them.
    const value = isCrate
      ? dependency.value
          .replace(/\bversion\s*=\s*"[^"]*"\s*,?\s*/, '')
          .replace(/\bpath\s*=\s*"(?:\.\/)?/, 'path = "./rolldown/')
      : dependency.value;
    const previous = entries
      .filter((entry) => isPathDependency(entry) === isCrate && entry.name < name)
      .reduce<CargoDependency | undefined>(
        (latest, entry) => (latest && latest.name > entry.name ? latest : entry),
        undefined,
      );
    // Insert after the whole line, which can end with a comment.
    const lineEnd = section.indexOf('\n', previous?.end ?? 0);
    const position = lineEnd < 0 ? section.length : lineEnd;
    section = `${section.slice(0, position)}\n${name} = ${value}${section.slice(position)}`;
    changes.push({ key: name, to: value });
  }

  return {
    content: mainCargoSrc.slice(0, bounds.start) + section + mainCargoSrc.slice(bounds.end),
    changes,
  };
}

function isPathDependency({ value }: CargoDependency): boolean {
  return /\bpath\s*=/.test(value);
}
