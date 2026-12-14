import path from 'node:path';

import type { Node, ObjectExpression } from '@oxc-project/types';

import { parseConfig } from '../../dotenv/config-edit.ts';
import { hasDotenvSchema } from '../../dotenv/varlock.ts';
import { isBoolean, isString, lookupProperty, unwrapTypeExpression } from '../ast-utils.ts';

/**
 * Whether Vite+ adds its varlock integration to a Vite config, by the rule
 * that `detectSchemaRoot` in `dotenv/vite-plugin.ts` applies at run time.
 */
export type VitePlusIntegration =
  /** Vite+ loads the schema of `schemaRoot`. */
  | { state: 'loads'; schemaRoot: string }
  /** The config sets `dotenv.schema` to `false`: the project keeps its own integration. */
  | { state: 'off' }
  /** `root` has no `.env.schema`, and its `package.json` sets no `varlock.loadPath`. */
  | { state: 'no-schema'; root: string }
  /** The migration cannot read `option` of the config, such as a variable or a spread. */
  | { state: 'unknown'; option: 'root' | 'dotenv' };

/** The value of the `key` property of `object`, `null` when it sets none, or `undefined` when it cannot be read. */
function staticProperty(object: ObjectExpression, key: string): Node | null | undefined {
  const { property, unknown } = lookupProperty(object, key);
  if (unknown) {
    return undefined;
  }
  return property === undefined ? null : unwrapTypeExpression(property.value);
}

/** Whether `object` sets `dotenv.schema` to `false`, or `undefined` when it cannot be read. */
function turnsSchemaOff(object: ObjectExpression): boolean | undefined {
  const dotenv = staticProperty(object, 'dotenv');
  if (dotenv === null) {
    return false;
  }
  if (dotenv?.type !== 'ObjectExpression') {
    return undefined;
  }
  const schema = staticProperty(dotenv, 'schema');
  if (schema === null || isString(schema)) {
    return false;
  }
  return isBoolean(schema) ? !schema.value : undefined;
}

function isMember(node: Node, object: string, property: string): boolean {
  return (
    node.type === 'MemberExpression' &&
    !node.computed &&
    node.property.name === property &&
    ((node.object.type === 'Identifier' && node.object.name === object) ||
      (node.object.type === 'MetaProperty' &&
        `${node.object.meta.name}.${node.object.property.name}` === object))
  );
}

/**
 * The directory that `object` sets as the Vite root, or `undefined` when it
 * cannot be read. A config without `root` uses the working directory, which
 * is `dir` for a command that runs in the project.
 */
function configRoot(object: ObjectExpression, file: string, dir: string): string | undefined {
  const root = staticProperty(object, 'root');
  if (root === null) {
    return dir;
  }
  if (isString(root)) {
    return path.resolve(dir, root.value);
  }
  const isConfigDirectory =
    root !== undefined &&
    (isMember(root, 'import.meta', 'dirname') ||
      (root.type === 'Identifier' && root.name === '__dirname'));
  return isConfigDirectory ? path.dirname(file) : undefined;
}

/**
 * Whether Vite+ adds its varlock integration to the config `file` of the
 * project in `dir`. A config with more than one config object, such as the
 * returns of two branches, is `off` only when each one turns the schema off.
 */
export function vitePlusIntegration(
  file: string,
  source: string,
  dir: string,
): VitePlusIntegration {
  const { objects } = parseConfig(file, source);
  const off = objects.map(turnsSchemaOff);
  if (objects.length > 0 && off.every((value) => value === true)) {
    return { state: 'off' };
  }
  const [object] = objects;
  if (objects.length !== 1 || off[0] === undefined) {
    return { state: 'unknown', option: 'dotenv' };
  }
  const root = configRoot(object, file, dir);
  if (root === undefined) {
    return { state: 'unknown', option: 'root' };
  }
  return hasDotenvSchema(root)
    ? { state: 'loads', schemaRoot: root }
    : { state: 'no-schema', root };
}
