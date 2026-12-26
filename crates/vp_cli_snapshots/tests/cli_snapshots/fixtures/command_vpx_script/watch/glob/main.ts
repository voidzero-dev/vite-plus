// Does not change in the glob scenarios; each run prints the files that match. It stays alive
// like a server, so the loader must report the glob before the script ends.
setInterval(() => {}, 1000);
const routes = import.meta.glob('./routes/**/*.ts');
console.log(`routes: ${Object.keys(routes).map((key) => key.slice('./routes/'.length)).join(' ')};`);
