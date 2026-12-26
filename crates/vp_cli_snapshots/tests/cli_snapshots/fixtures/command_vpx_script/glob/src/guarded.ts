// Two unsupported calls that do not stop the script: one never runs, and one throws an
// error that the script catches. The supported call in the same file expands.
const rooted =
  typeof import.meta.glob === 'function' ? import.meta.glob('/src/routes/*.ts') : 'not called';
console.log('guarded', rooted);

try {
  import.meta.glob('./routes/*.ts', { query: '?raw' });
} catch (error) {
  console.log('caught', String(error));
}

console.log('supported', Object.keys(import.meta.glob('./routes/*.ts')));
