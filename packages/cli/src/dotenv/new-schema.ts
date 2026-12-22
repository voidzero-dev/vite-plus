// The first version of a schema: the draft that `varlock init` writes, adapted
// to a Vite project and to the values in its env files.

import type { Exposure } from './classify.ts';
import { classifyVariable, hasPublicPrefix, isSecretValue, variableType } from './classify.ts';
import { adoptViteSchemaHeader } from './schema-header.ts';
import type { ItemDecorators, ItemDefault, ItemEdit } from './schema-items.ts';
import { editItems, isCall, itemDecorators, itemDefaults, itemNames } from './schema-items.ts';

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
  /\n*^# items added to schema by `varlock init`\n(# detected by scanning[^\n]*\n)?(?:#[^\n]*\n)*?# PLEASE REVIEW THESE!\n# ---\n/gm;

/** What the project and its env files say about the variables of a new schema. */
export interface DraftFacts {
  /** Whether the project has a client app, whose code can read public variables. */
  clientApp: boolean;
  /** The values of each variable in the env files that varlock loads. */
  values: ReadonlyMap<string, ReadonlyArray<string>>;
  /** The value of each variable in the example files, as varlock resolves it. */
  examples: ReadonlyMap<string, string>;
}

/** Where `varlock init` found an item. */
export type ItemSource =
  /** The example file that it copied, or the user who changed its draft. */
  | 'example'
  /** The names in the other env files. */
  | 'env-files'
  | 'code';

/** A schema that `adaptDraft` made. */
export interface NewSchema {
  schema: string;
  /** Who may read each item. */
  exposures: ReadonlyMap<string, Exposure>;
  sources: ReadonlyMap<string, ItemSource>;
  /** The items whose value was an example, and is an `@example` now. */
  moved: ReadonlyArray<string>;
  /** The items that lost an example value that fits into no `@example`. */
  removed: ReadonlyArray<string>;
}

/** The keys that Vite and its plugins put on `import.meta.env`. They are no variables of the environment. */
const VITE_KEYS = /^(?:MODE|DEV|PROD|SSR|BASE_URL|LEGACY)$/;
/** The keys in the files of dotenvx and dotenv-vault, such as `.env.keys` and `.env.vault`. */
const DOTENV_KEYS = /^DOTENV_(?:KEY|ME|VAULT|PRIVATE_KEY|PUBLIC_KEY)(?:_\w+)?$/;

/** A part of a text such as `your-api-key`, `pk_test_xxx`, or `changeme`. */
const PLACEHOLDER_WORD =
  /(?:^|[-_/.@])your[-_]|(?:^|[-_])x{3,}\b|^(?:change|replace)[-_]?(?:me|with|this)(?![a-z])/i;

/** Whether `value` is a text such as `<your key>`, which asks for a value. */
function isPlaceholder(value: string): boolean {
  // Without `<` and `>`, a text with spaces can be a real one, such as the title "Your new app".
  return /^(?:<[^<>]*>|\.{2,})$/.test(value) || (!/\s/.test(value) && PLACEHOLDER_WORD.test(value));
}

const REFERENCE = String.raw`\$(?:[A-Za-z_]\w*|\{[A-Za-z_][\w.]*\})`;
const WHOLE_REFERENCE = new RegExp(`^${REFERENCE}$`);
const URL_WITH_PASSWORD_REFERENCE = new RegExp(
  String.raw`^[a-z][a-z\d+.-]*:\/\/[^/?#@\s]*:${REFERENCE}@`,
  'i',
);

/** Whether a secret gets its value from elsewhere, so that the text of its default has no secret. */
function refersToSecret({ text, isComputed }: ItemDefault): boolean {
  return (
    isComputed &&
    (isCall(text) || WHOLE_REFERENCE.test(text) || URL_WITH_PASSWORD_REFERENCE.test(text))
  );
}

/** Where `varlock init` found each item of its `draft`. */
function itemSources(draft: string): Map<string, ItemSource> {
  const sources = new Map<string, ItemSource>();
  const notes = [...draft.matchAll(REVIEW_NOTE)];
  let source: ItemSource = 'example';
  let start = 0;
  for (const note of [...notes, undefined]) {
    for (const key of itemNames(draft.slice(start, note?.index))) {
      sources.set(key, source);
    }
    if (note !== undefined) {
      source = note[1] === undefined ? 'env-files' : 'code';
      start = note.index + note[0].length;
    }
  }
  return sources;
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
  const type = variableType(key, guess, values, isSecret);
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
  const { clientApp } = facts;
  const withoutPlaceholder = draft.replace(EXAMPLE_PLACEHOLDER, '');
  const sources = itemSources(withoutPlaceholder);
  const text = withoutPlaceholder.replaceAll(REVIEW_NOTE, '\n\n');
  const items = itemDecorators(text);
  const defaults = itemDefaults(text);
  const knownValues = (key: string) => {
    const { text: ownText = '', isComputed = false } = defaults.get(key) ?? {};
    // Only varlock knows a computed value, and the names in the other example files.
    const example = isComputed || ownText === '' ? facts.examples.get(key) : ownText;
    return [...(facts.values.get(key) ?? []), example ?? ''].filter(
      (value) => value !== '' && !isPlaceholder(value),
    );
  };
  const publicValues = [...items.keys()].filter(hasPublicPrefix).flatMap(knownValues);
  const exposures = new Map<string, Exposure>();
  const edits = new Map<string, ItemEdit | 'drop'>();
  const moved: Array<string> = [];
  const removed: Array<string> = [];
  for (const [key, decorators] of items) {
    const isOwn = sources.get(key) === 'example';
    if (!isOwn && !facts.values.has(key) && (VITE_KEYS.test(key) || DOTENV_KEYS.test(key))) {
      edits.set(key, 'drop');
      sources.delete(key);
      continue;
    }
    const value = defaults.get(key) ?? { text: '', isComputed: false };
    const values = knownValues(key);
    const exposure = classifyVariable(key, {
      // varlock may not resolve `postgres://app:$PASSWORD@db`, but its text shows the password.
      values: isSecretValue(value.text) ? [...values, value.text] : values,
      publicValues,
      isMarkedSensitive: decorators.has('sensitive'),
      isMarkedPublic: decorators.has('public'),
    });
    exposures.set(key, exposure);
    const isExample =
      isPlaceholder(value.text) || (exposure === 'sensitive' && !refersToSecret(value));
    // Always the text of the file: a value that varlock resolved can be a secret.
    const example = isExample && value.text !== '' ? value.text : undefined;
    if (example !== undefined) {
      (exampleDecorator(example) === undefined ? removed : moved).push(key);
    }
    edits.set(key, {
      ...itemEdit({ key, decorators, exposure, values, example }, clientApp),
      // The example file keeps its layout.
      separate: !isOwn,
    });
  }
  const schema = editItems(adoptViteSchemaHeader(text, clientApp), edits);
  return { schema: `${schema.trimEnd()}\n`, exposures, sources, moved, removed };
}
