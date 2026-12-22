// The first version of a schema: the draft that `varlock init` writes, adapted
// to a Vite project and to the values in its env files.

import type { Exposure } from './classify.ts';
import { classifyVariable, hasPublicPrefix, variableType } from './classify.ts';
import { adoptViteSchemaHeader } from './schema-header.ts';
import type { ItemDecorators, ItemEdit } from './schema-items.ts';
import { editItems, itemDecorators } from './schema-items.ts';

// The placeholder item that `varlock init` always writes after the header,
// with the blank lines after it.
const EXAMPLE_PLACEHOLDER =
  /^# example env variable injected by `varlock init`[^\n]*\n#[^\n]*\nEXAMPLE_ITEM="delete me!"[ \t]*\r?\n(?:[ \t]*\r?\n)*/m;

/**
 * Whether `schema` still has the unchanged `EXAMPLE_ITEM` placeholder, so it
 * is the draft of a `varlock init` that no one adapted.
 */
export function hasExamplePlaceholder(schema: string): boolean {
  return EXAMPLE_PLACEHOLDER.test(schema);
}

// The note above the items that `varlock init` adds from other env files or from
// the source code, with the blank lines above it.
const REVIEW_NOTE =
  /\n*^# items added to schema by `varlock init`\n(?:#[^\n]*\n)*?# PLEASE REVIEW THESE!\n# ---\n/gm;

/** What the project and its env files say about the variables of a new schema. */
export interface DraftFacts {
  /** Whether the project has a client app, whose code can read public variables. */
  clientApp: boolean;
  /** The values of each variable in the env files that varlock loads. */
  values: ReadonlyMap<string, ReadonlyArray<string>>;
  /** The value of each variable in the example file. */
  examples: ReadonlyMap<string, string>;
}

/** A schema that `adaptDraft` made. */
export interface NewSchema {
  schema: string;
  /** Who may read each item. */
  exposures: ReadonlyMap<string, Exposure>;
  /** The items that lost their value: it was an example, and no default. */
  emptied: ReadonlyArray<string>;
}

/** The keys that Vite and its plugins put on `import.meta.env`. They are no variables of the environment. */
const VITE_KEYS = new Set(['MODE', 'DEV', 'PROD', 'SSR', 'BASE_URL', 'LEGACY']);

/** Whether `value` is a text such as `<your-key>`, which asks for a value. */
function isPlaceholder(value: string): boolean {
  return /^<.*>$/s.test(value);
}

/** `@example` with `value`, or `undefined` for a value that no quotes can take. */
function exampleDecorator(value: string): string | undefined {
  if (/[\r\n]/.test(value)) {
    return undefined;
  }
  if (!/["\\$]/.test(value)) {
    return `@example="${value}"`;
  }
  return value.includes("'") ? undefined : `@example='${value}'`;
}

interface ItemFacts {
  key: string;
  decorators: ItemDecorators;
  exposure: Exposure;
  /** The values that say something about the type. */
  values: ReadonlyArray<string>;
  /** The example value, when it must not stay as the default. */
  example: string | undefined;
}

function itemEdit(facts: ItemFacts, clientApp: boolean): ItemEdit {
  const { key, decorators, exposure, values, example } = facts;
  const remove: Array<string> = [];
  const add: Array<string> = [];
  if (exposure === 'sensitive') {
    if (!decorators.has('sensitive')) {
      add.push('@sensitive');
    }
  } else if (decorators.has('sensitive')) {
    remove.push('sensitive');
  }
  // Without a client app, every other item is public and dynamic by default.
  if (clientApp && !decorators.has('public')) {
    if (exposure === 'server') {
      add.push('@public', '@dynamic');
    } else if (exposure === 'public' && !key.startsWith('VITE_')) {
      add.push('@public');
    }
  }
  const guess = decorators.value('type');
  const isSecret = exposure === 'sensitive' || (clientApp && exposure === 'unclear');
  const type = variableType(guess, values, isSecret);
  if (type !== guess) {
    remove.push('type');
    if (type !== undefined) {
      add.push(`@type=${type}`);
    }
  }
  if (example !== undefined) {
    remove.push('example');
    const decorator = exampleDecorator(example);
    if (decorator !== undefined) {
      add.push(decorator);
    }
  }
  return { remove, add, clear: example !== undefined };
}

/**
 * Adapt the `draft` of `varlock init`: remove its placeholder and its notes, set
 * the defaults for a Vite project, and correct what it guessed from the names of
 * the variables alone.
 */
export function adaptDraft(draft: string, facts: DraftFacts): NewSchema {
  const { clientApp, examples } = facts;
  const text = draft.replace(EXAMPLE_PLACEHOLDER, '').replaceAll(REVIEW_NOTE, '\n\n');
  const items = itemDecorators(text);
  const knownValues = (key: string) =>
    [...(facts.values.get(key) ?? []), examples.get(key) ?? ''].filter(
      (value) => value !== '' && !isPlaceholder(value),
    );
  const publicValues = [...items.keys()].filter(hasPublicPrefix).flatMap(knownValues);
  const exposures = new Map<string, Exposure>();
  const edits = new Map<string, ItemEdit | 'drop'>();
  const emptied: Array<string> = [];
  for (const [key, decorators] of items) {
    if (VITE_KEYS.has(key) && !facts.values.has(key) && !examples.has(key)) {
      edits.set(key, 'drop');
      continue;
    }
    const values = knownValues(key);
    const exposure = classifyVariable(key, {
      values,
      publicValues,
      isMarkedSensitive: decorators.has('sensitive'),
      isMarkedPublic: decorators.has('public'),
    });
    exposures.set(key, exposure);
    const value = examples.get(key) ?? '';
    const example =
      value !== '' && (exposure === 'sensitive' || isPlaceholder(value)) ? value : undefined;
    if (example !== undefined) {
      emptied.push(key);
    }
    edits.set(key, {
      ...itemEdit({ key, decorators, exposure, values, example }, clientApp),
      // The example file keeps its layout.
      separate: !examples.has(key),
    });
  }
  const schema = editItems(adoptViteSchemaHeader(text, clientApp), edits);
  return { schema: `${schema.trimEnd()}\n`, exposures, emptied };
}
