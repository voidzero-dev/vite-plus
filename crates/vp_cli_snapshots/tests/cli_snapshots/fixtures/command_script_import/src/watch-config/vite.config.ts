import { getCallSites } from 'node:util';

// The file that Node.js runs for this config: the bundle that Vite wrote.
export default { define: { file: getCallSites({ sourceMap: false })[0].scriptName } };
