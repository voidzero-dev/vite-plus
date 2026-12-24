// The agent hook also scans backtick substitutions and treats any backslash
// inside double quotes as an escape. Graders preserve literal backslashes
// in package scripts unless the following character is special to the shell.
const DOUBLE_QUOTE_ESCAPES = new Set(['"', '\\', '$', '`', '\n']);

/** Split simple commands without executing or expanding shell input. */
export function splitShellCommands(source: string, mode: 'agent' | 'script'): Array<Array<string>> {
  const boundaries = mode === 'agent' ? ';&|()\n`' : ';&|()\n';
  const whitespace = mode === 'agent' ? ' \t\r' : ' \t\r\f\v';
  const commands: Array<Array<string>> = [];
  let words: Array<string> = [];
  // Keep empty quoted arguments distinct from whitespace between words.
  let word: string | undefined;
  let quote: "'" | '"' | undefined;

  function endWord(): void {
    if (word !== undefined) {
      words.push(word);
      word = undefined;
    }
  }

  function endCommand(): void {
    endWord();
    if (words.length > 0) {
      commands.push(words);
      words = [];
    }
  }

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === quote) {
      quote = undefined;
    } else if (
      ch === '\\' &&
      quote !== "'" &&
      i + 1 < source.length &&
      (!quote || mode === 'agent' || DOUBLE_QUOTE_ESCAPES.has(source[i + 1]))
    ) {
      word = (word ?? '') + source[++i];
    } else if (quote) {
      word = (word ?? '') + ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      word ??= '';
    } else if (ch === '#' && word === undefined) {
      while (i < source.length && source[i] !== '\n') {
        i++;
      }
      endCommand();
    } else if (boundaries.includes(ch)) {
      endCommand();
    } else if (whitespace.includes(ch)) {
      endWord();
    } else {
      word = (word ?? '') + ch;
    }
  }
  endCommand();
  return commands;
}
