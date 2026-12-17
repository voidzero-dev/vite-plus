// Does not change in the glob scenarios; each run prints the files that match.
const routes = import.meta.glob('./routes/*.ts');
console.log(`routes: ${Object.keys(routes).map((key) => key.slice('./routes/'.length)).join(' ')};`);
