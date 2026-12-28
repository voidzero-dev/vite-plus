import { describe, expect, it } from 'vitest';

import {
  editItems,
  itemDecorators,
  itemNames,
  itemValues,
  readValue,
  references,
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

  it('reads an open bracket and an open quote before many escapes', () => {
    // A longer text takes as long as the universe exists when the parser tries each split.
    const key = String.raw`\n`.repeat(2000);
    expect(itemNames(`A=text(open "\nTLS_KEY=${key}\nB=1\n`)).toEqual(['A', 'TLS_KEY', 'B']);
    // The last quote closes a text also behind a backslash, as in a path of Windows.
    expect(itemNames('A=join("C:\\", x)\nB=1\n')).toEqual(['A', 'B']);
  });

  it('reads a schema with CRLF line endings', () => {
    expect(itemNames('# @public\r\nA=1\r\nB=\r\n')).toEqual(['A', 'B']);
  });
});

describe('itemValues', () => {
  it('has the text of each value with its quotes, and without the comment behind it', () => {
    const schema = `A=1 # one
B="a # b" # two
C=
D=fallback(
  $A, # three
  $B
)
E = plain text\u0020
F=http://a.test/#/start
G=#fff
A=2
`;
    expect(Object.fromEntries(itemValues(schema))).toEqual({
      // The last one wins, as in varlock.
      A: '2',
      B: '"a # b"',
      C: '',
      D: 'fallback(\n  $A, # three\n  $B\n)',
      E: 'plain text',
      F: 'http://a.test/',
      G: '',
    });
  });
});

describe('readValue', () => {
  it.each<[string, string, boolean]>([
    ['', '', false],
    ['plain text', 'plain text', false],
    [String.raw`"a \"quote\"\nand \$5"`, 'a "quote"\nand $5', false],
    ["'pa$word'", 'pa$word', false],
    ["`it's`", "it's", false],
    ['"""\na\nb\n"""', '\na\nb\n', false],
    ['[1, 2]', '[1, 2]', false],
    [String.raw`pa\$word`, 'pa$word', false],
    ['$OTHER', '$OTHER', true],
    ['"http://${HOST}:$PORT"', 'http://${HOST}:$PORT', true],
    ['${HOST:-localhost}', '${HOST:-localhost}', true],
    ['$(openssl rand -hex 32)', '$(openssl rand -hex 32)', true],
    // Without its end, an expansion is a text.
    ['pa${word', 'pa${word', false],
    ['pa${word:text}', 'pa${word:text}', false],
    ['pa$(word', 'pa$(word', false],
    ['exec(`op read x`)', 'exec(`op read x`)', true],
    // Text behind the call makes it a text.
    ['https(x)://a', 'https(x)://a', false],
  ])('reads %s', (raw, text, isComputed) => {
    expect(readValue(raw)).toEqual({ text, isComputed });
  });
});

describe('references', () => {
  it('reads the names in a value', () => {
    expect(references('fallback(\n  $B,\n  ref(C)\n)')).toEqual(['B', 'C']);
    expect(references('${E}-$A')).toEqual(['E', 'A']);
    expect(references('${A:-$B} ${C-text} ${app.host}')).toEqual(['A', 'B', 'C', 'app.host']);
    expect(references('plain')).toEqual([]);
  });

  it('finds none in single quotes, and none behind a backslash', () => {
    expect(references("'$A and ${B}'")).toEqual([]);
    expect(references(String.raw`"pa\$A"`)).toEqual([]);
  });

  it('finds none in a text that only looks like a reference', () => {
    expect(references('pa${word!9%aa')).toEqual([]);
    expect(references('"pa${word:text}"')).toEqual([]);
    expect(references('a ref(B)')).toEqual([]);
    expect(references('"ref(B)"')).toEqual([]);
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

  it('reads the decorators in the comment behind a value, as varlock does', () => {
    const [a, b] = itemDecorators(
      'A=x # @public @type=url\nB="# @public" # not @public\n',
    ).values();
    expect(a.has('public')).toBe(true);
    expect(a.value('type')).toBe('url');
    expect(b.has('public')).toBe(false);
  });
});

/** The schema with one item `A` after `editItems` removed its value. */
const clear = (line: string) => editItems(`${line}\n`, new Map([['A', { value: '' }]]));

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

  it('replaces a value that spans lines', () => {
    expect(editItems(PEM, new Map([['TLS_KEY', { add: ['@sensitive'], value: '' }]]))).toBe(
      '# @sensitive\nTLS_KEY=\nPORT=8080\n',
    );
    expect(editItems('A=[1] # one\n', new Map([['A', { value: "'[1]'" }]]))).toBe(
      "A='[1]' # one\n",
    );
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
});
