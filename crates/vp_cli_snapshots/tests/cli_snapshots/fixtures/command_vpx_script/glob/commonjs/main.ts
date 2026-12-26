// The glob call is the only ES module syntax here, and the package has no "type".
const plugins = import.meta.glob('./plugins/*.ts', { eager: true, import: 'name' });
console.log(typeof require, plugins);
