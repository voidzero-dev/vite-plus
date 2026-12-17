// An error after a glob call on the same line keeps its position in the source.
const frame = (error: Error) => error.stack?.match(/position\.ts:\d+:\d+/)?.[0];
const routes = import.meta.glob('./routes/*.ts'), error = new Error('after the glob call');
console.log(Object.keys(routes).length, frame(error));
