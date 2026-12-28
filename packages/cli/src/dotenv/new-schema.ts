// The text of a new schema: the example file of the project with the marks for
// varlock, and one item for each other variable. The values in the env files
// decide the marks. They never enter the schema, because Git has it.

import type { Exposure } from './classify.ts';
import {
  classifyVariable,
  hasPublicPrefix,
  hasSecretName,
  isSecretValue,
  withoutPublicPrefix,
} from './classify.ts';
import type { EnvFileValues } from './env-files.ts';
import { viteSchemaHeader, withoutViteDecorators } from './schema-header.ts';
import type { ItemDecorators, ItemEdit, ItemValue } from './schema-items.ts';
import {
  editItems,
  isCall,
  itemDecorators,
  itemValues,
  readValue,
  references,
} from './schema-items.ts';
import { variableType } from './variable-type.ts';

/** What the project and its env files say about the variables of a new schema. */
export interface SchemaFacts {
  /** The files for the types of `ENV`. */
  typesFiles: ReadonlyArray<string>;
  /** The prefixes of the variables that client code reads. Empty without a client app. */
  publicPrefixes: ReadonlyArray<string>;
  /** The text of the example file, `''` without one. The schema keeps its layout and its marks. */
  example: string;
  /** The other variables of the project. */
  names: ReadonlyArray<string>;
  /** The variables of the shell, which a value can refer to. */
  shellNames: ReadonlySet<string>;
  env: Pick<EnvFileValues, 'examples' | 'texts' | 'values'>;
}

export interface NewSchema {
  schema: string;
  /** Who may read each item. */
  exposures: ReadonlyMap<string, Exposure>;
  /** The items whose value was an example, and is an `@example` now. */
  moved: ReadonlyArray<string>;
  /** The items that lost an example value that fits into no `@example`. */
  removed: ReadonlyArray<string>;
  /** The items with a value of the example file, without those that the shell sets. */
  defaults: ReadonlyArray<string>;
  /** The items with the name of a secret that a public item gives to client code, with that item. */
  copied: ReadonlyMap<string, string>;
}

/** The parts of a text that asks for a value. */
const PLACEHOLDER_PARTS: ReadonlyArray<RegExp> = [
  // `your-api-key`, `yourdomain.com`, `/data/your/directory`
  /(?:^|[^a-z\d])your(?:[-_/]|domain|company|project|name|app|site)/i,
  // `pk_test_xxx`, `A0XXXXXXX`
  /(?:^|[^a-z\d])x{3,}(?![a-z\d])|x{4}/i,
  // `changeme`, `replace-with-id`
  /^(?:change|replace)[-_]?(?:me|with|this)(?![a-z])/i,
  // `get_a_key_from_aws`, `bucket_name_here`
  /^(?:get|generate|insert|enter|add|paste)[-_](?:an?|the|your|new)[-_]|[-_]here$/i,
  /(?:^|\/)path\/to\//i,
  // `https://[project-id].nhost.app`
  /^[a-z][a-z\d+.-]*:\/\/\S*(?:<[^<>]+>|\[[a-z][\w-]*\])/i,
];

/** Whether `value` is a text such as `<your key>`, which asks for a value. */
function isPlaceholder(value: string): boolean {
  if (/^(?:<[^<>]*>|\.{2,})$/.test(value)) {
    return true;
  }
  // Without `<` and `>`, a text with spaces can be a real one, such as the title "Your new app".
  return !/\s/.test(value) && PLACEHOLDER_PARTS.some((part) => part.test(value));
}

/** A domain that RFC 2606 reserves for examples. No app has it as a default. */
const EXAMPLE_DOMAIN = /(?:^|[/@.])example\.(?:com|net|org)(?![\w-]|\.\w)/i;

const REFERENCE = String.raw`\$(?:[A-Za-z_]\w*|\{[A-Za-z_][\w.]*\})`;
const WHOLE_REFERENCE = new RegExp(`^${REFERENCE}$`);
const ONLY_REFERENCES = new RegExp(`^(?:${REFERENCE})+$`);
const URL_WITH_PASSWORD_REFERENCE = new RegExp(
  String.raw`^[a-z][a-z\d+.-]*:\/\/[^/?#@\s]*:${REFERENCE}@`,
  'i',
);

/** Whether a secret gets its value from elsewhere, so that the text of its default has no secret. */
function refersToSecret({ text, isComputed }: ItemValue): boolean {
  return (
    isComputed &&
    (isCall(text) || WHOLE_REFERENCE.test(text) || URL_WITH_PASSWORD_REFERENCE.test(text))
  );
}

/** Whether `raw`, the text of a secret in an env file, has the secret, and no reference or placeholder. */
export function hasOwnValue(raw: string): boolean {
  const value = readValue(raw);
  return value.text !== '' && !isPlaceholder(value.text) && !refersToSecret(value);
}

/** Whether the `@example` of the item `key` in `schema` has the value of `raw`, a text in an env file. */
export function hasExample(schema: string, key: string, raw: string): boolean {
  const example = itemDecorators(schema).get(key)?.value('example');
  return example !== undefined && readValue(example).text === readValue(raw).text;
}

/** The texts of the variable `key` in the env files. */
function textsOf({ texts }: Pick<EnvFileValues, 'texts'>, key: string): Array<string> {
  return [...(texts.get(key)?.values() ?? [])];
}

/** `@example` with `value`, or `undefined` for a value that no quotes can take. */
function exampleDecorator(value: string): string | undefined {
  if (/[\r\n]/.test(value)) {
    return undefined;
  }
  if (!/["\\$]/.test(value)) {
    return `@example="${value}"`;
  }
  // varlock reads `\'` as a quote in the text, also at the end.
  return /'|\\$/.test(value) ? undefined : `@example='${value}'`;
}

/** A list or an object without quotes. varlock changes its text, such as `["en"]` to `en`. */
const UNQUOTED_LIST = /^(?:\[[^\n']*\]|\{[^\n']*\})$/;

/** Who may read an item, as the user marked it. */
function markedExposure(decorators: ItemDecorators): Exposure | undefined {
  if (decorators.has('sensitive') && decorators.value('sensitive') !== 'false') {
    return 'sensitive';
  }
  if (!decorators.has('sensitive') && !decorators.has('public')) {
    return undefined;
  }
  return decorators.has('dynamic') ? 'server' : 'public';
}

/** A variable such as `API_HOST`. `pa$word` is more often a password than a reference. */
const VARIABLE_NAME = /^(?:npm_\w+|[A-Z][A-Z\d]*(?:_[A-Z\d]+)+)$/;
/** A variable that varlock sets itself. */
const VARLOCK_NAME = /^VARLOCK_/;

/** The names that the values `texts` refer to, without those that can be a part of a plain text. */
function clearReferences(
  texts: ReadonlyArray<string>,
  shellNames: ReadonlySet<string>,
): Array<string> {
  return texts.flatMap((text) =>
    references(text).filter(
      (name) => VARIABLE_NAME.test(name) || shellNames.has(name) || text.includes(`\${${name}`),
    ),
  );
}

/** A variable of the project. */
interface Item {
  key: string;
  /** The decorators that the user wrote in the example file. */
  decorators: ItemDecorators;
  /** Who may read it, as these decorators say. */
  marked: Exposure | undefined;
  /** The text behind its `=` in the example file, `''` for none. */
  example: string;
  /** Its texts in the env files. */
  texts: ReadonlyArray<string>;
  /** The values that say something about it: no empty one, and no placeholder. */
  values: ReadonlyArray<string>;
  /** Whether only the value of another item names it, as `${HOME}/data` names `HOME`. */
  isReferenced: boolean;
}

/** The schema without its new marks, and the items in it. */
function collectItems(facts: SchemaFacts): { text: string; items: ReadonlyArray<Item> } {
  const { env, names, publicPrefixes, shellNames, typesFiles } = facts;
  const example = withoutViteDecorators(facts.example.replaceAll('\r\n', '\n'))
    .replace(/^(?:[ \t]*\n)+/, '')
    .trimEnd();
  const examples = itemValues(example);
  const named = new Set([...examples.keys(), ...names]);
  const texts = [
    ...examples.values(),
    ...[...env.texts.keys()].flatMap((key) => textsOf(env, key)),
  ];
  // varlock rejects a reference to a variable of the shell without an item.
  const referenced = new Set(
    clearReferences(texts, shellNames).filter(
      (name) => !named.has(name) && !VARLOCK_NAME.test(name),
    ),
  );
  const added = [...named, ...referenced].filter((name) => !examples.has(name));
  const text = [
    viteSchemaHeader(typesFiles, publicPrefixes[0]).trimEnd(),
    ...(example === '' ? [] : [example]),
    ...added.map((name) => `${name}=`),
  ].join('\n\n');
  const items = Array.from(itemDecorators(text), ([key, decorators]): Item => {
    const raw = examples.get(key) ?? '';
    const own = readValue(raw);
    // Only varlock knows a computed value, and the values in the other example files.
    const value = own.isComputed || own.text === '' ? env.examples.get(key) : own.text;
    return {
      key,
      decorators,
      marked: markedExposure(decorators),
      example: raw,
      texts: textsOf(env, key),
      values: [...(env.values.get(key) ?? []), value ?? ''].filter(
        (known) => known !== '' && !isPlaceholder(known),
      ),
      isReferenced: referenced.has(key),
    };
  });
  return { text: `${text}\n`, items };
}

/** The first guess who may read each of `items`. */
function classifyItems(
  items: ReadonlyArray<Item>,
  publicPrefixes: ReadonlyArray<string>,
): Map<string, Exposure> {
  const publicValues = items.flatMap(({ key, values }) =>
    hasPublicPrefix(key, publicPrefixes) ? values : [],
  );
  return new Map(
    items.map(({ key, marked, example, texts, values, isReferenced }) => {
      // varlock may not resolve `postgres://app:$PASSWORD@db`, but its text shows the password.
      const secrets = [...texts, example].flatMap((raw) => {
        const { text } = readValue(raw);
        return isSecretValue(text) ? [text] : [];
      });
      const exposure =
        marked ??
        classifyVariable(key, { values: [...values, ...secrets], publicPrefixes, publicValues });
      // The shell gives the value of `HOME`, which is no secret.
      return [key, exposure === 'unclear' && isReferenced ? 'server' : exposure];
    }),
  );
}

/**
 * Whether `publicItem` gives the value of `item` to client code: it refers to it,
 * or it is the item with the same name behind a public prefix and the same value.
 * Two other items can have one value by accident, such as `development`.
 */
function givesValueOf(
  publicItem: Item,
  { key, values }: Item,
  publicPrefixes: ReadonlyArray<string>,
): boolean {
  const { example, texts } = publicItem;
  return (
    [...texts, example].some((text) => references(text).includes(key)) ||
    (withoutPublicPrefix(publicItem.key, publicPrefixes) === key &&
      values.length > 0 &&
      values.every((value) => publicItem.values.includes(value)))
  );
}

/**
 * Make each item `server` in `exposures` whose value client code has anyway, as in
 * `VITE_APP_KEY=$APP_KEY`. As a secret, it would stop each build. Returns those that
 * the guess took for a secret, with the public item.
 */
function makeCopiedItemsPublic(
  items: ReadonlyArray<Item>,
  exposures: Map<string, Exposure>,
  publicPrefixes: ReadonlyArray<string>,
): Map<string, string> {
  const copied = new Map<string, string>();
  const publicItems = items.filter(
    ({ key }) => exposures.get(key) === 'public' && hasPublicPrefix(key, publicPrefixes),
  );
  for (const item of items) {
    const { key, marked, values } = item;
    const exposure = exposures.get(key);
    if (
      marked !== undefined ||
      (exposure !== 'sensitive' && exposure !== 'unclear') ||
      hasSecretName(key) ||
      values.some(isSecretValue)
    ) {
      continue;
    }
    const publicItem = publicItems.find((other) => givesValueOf(other, item, publicPrefixes));
    if (publicItem !== undefined) {
      exposures.set(key, 'server');
      if (exposure === 'sensitive') {
        copied.set(key, publicItem.key);
      }
    }
  }
  return copied;
}

/** The marks for who may read an item, which the user did not mark. */
function exposureMarks(
  { key, marked, decorators }: Item,
  exposure: Exposure,
  publicPrefix: string | undefined,
): Array<string> {
  if (marked !== undefined) {
    return [];
  }
  if (exposure === 'sensitive') {
    return ['@sensitive'];
  }
  // Without a client app, every other item is public and dynamic by default.
  if (publicPrefix === undefined || exposure === 'unclear' || key.startsWith(publicPrefix)) {
    return [];
  }
  const isOwn = decorators.has('dynamic') || decorators.has('static');
  return exposure === 'server' && !isOwn ? ['@public', '@dynamic'] : ['@public'];
}

/**
 * Whether the item `key` can have no value although it has one of `defaults`, for
 * which `@defaultRequired=infer` asks for a value: an env file sets it to an empty
 * text, or it takes the value of an item without a default.
 */
function canBeEmpty(
  key: string,
  defaults: ReadonlyMap<string, string>,
  env: Pick<EnvFileValues, 'texts'>,
): boolean {
  const isEmptied = (name: string) => textsOf(env, name).some((raw) => readValue(raw).text === '');
  const hasValue = (name: string, seen: ReadonlyArray<string>): boolean => {
    const raw = defaults.get(name);
    if (raw === undefined || seen.includes(name) || isEmptied(name)) {
      return false;
    }
    const { text, isComputed } = readValue(raw);
    return (
      !isComputed ||
      !ONLY_REFERENCES.test(text) ||
      references(raw).some((reference) => hasValue(reference, [...seen, name]))
    );
  };
  return defaults.has(key) && !hasValue(key, []);
}

/** Write the schema that `facts` describe. */
export function newSchema(facts: SchemaFacts): NewSchema {
  const { env, publicPrefixes, shellNames } = facts;
  const [publicPrefix] = publicPrefixes;
  const { text, items } = collectItems(facts);
  const exposures = classifyItems(items, publicPrefixes);
  const copied =
    publicPrefix === undefined
      ? new Map<string, string>()
      : makeCopiedItemsPublic(items, exposures, publicPrefixes);

  const examples = new Map<string, string>();
  const defaults = new Map<string, string>();
  for (const { key, example } of items) {
    const value = readValue(example);
    const isExample =
      isPlaceholder(value.text) ||
      EXAMPLE_DOMAIN.test(value.text) ||
      (exposures.get(key) === 'sensitive' && !refersToSecret(value));
    // Always the text of the file: a value that varlock resolved can be a secret.
    if (value.text === '') {
      continue;
    }
    if (isExample) {
      examples.set(key, value.text);
    } else {
      defaults.set(key, example);
    }
  }

  const moved: Array<string> = [];
  const removed: Array<string> = [];
  const edits = new Map<string, ItemEdit>();
  for (const item of items) {
    const { key, decorators, values } = item;
    const exposure = exposures.get(key) ?? 'unclear';
    const add = exposureMarks(item, exposure, publicPrefix);
    const isSecret =
      exposure === 'sensitive' || (publicPrefix !== undefined && exposure === 'unclear');
    const type = decorators.has('type') ? undefined : variableType(key, values, isSecret);
    if (type !== undefined) {
      add.push(`@type=${type}`);
    }
    if (
      !decorators.has('required') &&
      !decorators.has('optional') &&
      canBeEmpty(key, defaults, env)
    ) {
      add.push('@optional');
    }
    const edit: ItemEdit = { add };
    const example = examples.get(key);
    const text = defaults.get(key) ?? '';
    if (example !== undefined) {
      const decorator = decorators.has('example') ? '' : exampleDecorator(example);
      add.push(...(decorator ? [decorator] : []));
      (decorator === undefined ? removed : moved).push(key);
      edit.value = '';
    } else if (UNQUOTED_LIST.test(text)) {
      edit.value = `'${text}'`;
    }
    edits.set(key, edit);
  }
  return {
    schema: editItems(text, edits),
    exposures,
    moved,
    removed,
    defaults: [...defaults.keys()].filter((key) => !shellNames.has(key)),
    copied,
  };
}
