// The script from https://github.com/voidzero-dev/vite-plus/issues/3525.
const routes = import.meta.glob('./routes/*.ts');
console.log(Object.keys(routes));
