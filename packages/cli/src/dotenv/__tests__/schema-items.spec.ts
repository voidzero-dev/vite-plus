import { describe, expect, it } from 'vitest';

import type { ItemEdit } from '../schema-items.ts';
import {
  editItems,
  itemDecorators,
  itemDefaults,
  itemNames,
  itemReferences,
} from '../schema-items.ts';

const SCHEMA = `# @defaultSensitive=false
# ---

# The address of the API
# @type=url @required
API_URL=https://example.com

#--- Database ---
# @sensitive @example="a \\"b\\" c"
# @docs(https://example.com)
export DB_PASSWORD=
  PORT = 3000
`;

const PEM = `TLS_KEY="-----BEGIN PRIVATE KEY-----
NOT_AN_ITEM=1
-----END PRIVATE KEY-----"
PORT=8080
`;

describe('itemNames', () => {
  it('reads the keys of a schema in order', () => {
    expect(itemNames(SCHEMA)).toEqual(['API_URL', 'DB_PASSWORD', 'PORT']);
  });

  it('takes no line of a quoted value for an item', () => {
    expect(itemNames(PEM)).toEqual(['TLS_KEY', 'PORT']);
    expect(itemNames('A="""\nB=1\n"""\nC=1\n')).toEqual(['A', 'C']);
    expect(itemNames("A='one line'\nB=1\n")).toEqual(['A', 'B']);
    expect(itemNames('A="a \\" quote"\nB=1\n')).toEqual(['A', 'B']);
  });

  it('takes no line of a call, an object, or a list for an item', () => {
    const call = 'A=remap(\n  $B, # with (\n  # one "\n  main="a)",\n  dev=if($C, x)\n)\nB=1\n';
    expect(itemNames(call)).toEqual(['A', 'B']);
    expect(itemNames('A={\n  x=1,\n}\nB=[\n  y=2\n]\nC=1\n')).toEqual(['A', 'B', 'C']);
    // Without a second bracket, it is a text.
    expect(itemNames('A=text(open\nB=1\n')).toEqual(['A', 'B']);
  });

  it('reads a schema with CRLF line endings', () => {
    expect(itemNames('# @public\r\nA=1\r\nB=\r\n')).toEqual(['A', 'B']);
  });
});

describe('itemReferences', () => {
  it('reads the names in the value of an item', () => {
    const schema = 'A=fallback(\n  $B,\n  ref(C)\n)\nD=${E}-$A\nF="$G"\nH=plain\n';
    expect(itemReferences(schema, 'A')).toEqual(['B', 'C']);
    expect(itemReferences(schema, 'D')).toEqual(['E', 'A']);
    expect(itemReferences(schema, 'F')).toEqual(['G']);
    expect(itemReferences(schema, 'H')).toEqual([]);
    expect(itemReferences(schema, 'MISSING')).toEqual([]);
    expect(itemReferences('A=b # not $C\n', 'A')).toEqual([]);
  });
});

describe('itemDefaults', () => {
  it.each<[string, string, boolean]>([
    ['', '', false],
    ['plain text', 'plain text', false],
    [String.raw`"a \"quote\"\nand \$5"`, 'a "quote"\nand $5', false],
    ["'pa$word'", 'pa$word', false],
    ["`it's`", "it's", false],
    ['"""\na\nb\n"""', '\na\nb\n', false],
    ['[1, 2]', '[1, 2]', false],
    ['$OTHER', '$OTHER', true],
    ['"http://${HOST}:$PORT"', 'http://${HOST}:$PORT', true],
    ['$(openssl rand -hex 32)', '$(openssl rand -hex 32)', true],
    ['exec(`op read x`)', 'exec(`op read x`)', true],
  ])('reads KEY=%s', (value, text, isComputed) => {
    const [other, item] = [...itemDefaults(`OTHER=1\nKEY=${value} # comment\n`).values()];
    expect(item).toEqual({ text, isComputed });
    expect(other).toEqual({ text: '1', isComputed: false });
  });
});

describe('itemDecorators', () => {
  it('reads the decorators above each item, with their values', () => {
    const items = itemDecorators(SCHEMA);
    expect(items.get('API_URL')?.value('type')).toBe('url');
    expect(items.get('API_URL')?.has('required')).toBe(true);
    expect(items.get('API_URL')?.has('sensitive')).toBe(false);
    expect(items.get('DB_PASSWORD')?.value('example')).toBe(String.raw`"a \"b\" c"`);
    expect(items.get('DB_PASSWORD')?.has('sensitive')).toBe(true);
    expect(items.get('PORT')?.has('sensitive')).toBe(false);
  });

  it('ignores a decorator in text, and one above a blank line or a divider', () => {
    const items = itemDecorators(
      '# Add @sensitive to a secret\nA=\n# @sensitive\n\nB=\n# @sensitive\n# ---\nC=\n',
    );
    expect(Array.from(items.values(), (item) => item.has('sensitive'))).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('does not take the start of a longer name', () => {
    const [item] = itemDecorators('# @sensitiveData @type=string(minLength=2)\nA=\n').values();
    expect(item.has('sensitive')).toBe(false);
    expect(item.value('type')).toBe('string(minLength=2)');
  });
});

/** The schema with one item `A` after `editItems` removed its value. */
const clear = (line: string) => editItems(`${line}\n`, new Map([['A', { clear: true }]]));

describe('editItems', () => {
  it('changes only the lines that an edit names', () => {
    const edited = editItems(
      SCHEMA,
      new Map([
        ['API_URL', { remove: ['type'], add: ['@public'] }],
        ['DB_PASSWORD', { remove: ['sensitive', 'example'], add: ['@public', '@dynamic'] }],
        ['PORT', { add: ['@type=port'] }],
      ]),
    );
    expect(edited).toBe(`# @defaultSensitive=false
# ---

# The address of the API
# @required
# @public
API_URL=https://example.com

#--- Database ---
# @docs(https://example.com)
# @public @dynamic
export DB_PASSWORD=
# @type=port
  PORT = 3000
`);
  });

  it('removes an item with its comments, and the value of one', () => {
    const edits = new Map<string, ItemEdit | 'drop'>([
      ['TLS_KEY', { add: ['@sensitive'], clear: true }],
      ['PORT', 'drop'],
    ]);
    expect(editItems(PEM, edits)).toBe('# @sensitive\nTLS_KEY=\n');
    expect(editItems('# note\nA=1\nB=2\n', new Map([['A', 'drop']]))).toBe('B=2\n');
    // One blank line stays between the items around it.
    expect(editItems('A=\n\nB=\n\nC=\n', new Map([['B', 'drop']]))).toBe('A=\n\nC=\n');
  });

  it('keeps the comment behind a value that it removes', () => {
    expect(clear('A=re_xxx # Get it at https://example.com/#keys')).toBe(
      'A= # Get it at https://example.com/#keys\n',
    );
    expect(clear('A="a # b" # text')).toBe('A= # text\n');
    expect(clear('A=a#b')).toBe('A=\n');
    expect(clear('A=concat(\n  "a",\n  $B\n) # text')).toBe('A= # text\n');
    expect(clear('A=http(s)://b # text')).toBe('A= # text\n');
    expect(clear('A = # text')).toBe('A= # text\n');
    expect(clear('A=1\r')).toBe('A=\r\n');
  });

  it('separates an item from the one above it', () => {
    const edits = new Map(['A', 'B', 'C'].map((key) => [key, { separate: true }]));
    expect(editItems('A=\n# @type=url\nB=\n\nC=\n', edits)).toBe('A=\n\n# @type=url\nB=\n\nC=\n');
  });
});
