import { createServer } from 'node:http';

const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
const server = createServer((_request, response) => response.end('<h1>Node.js server</h1>'));
server.listen(port, '127.0.0.1', () => {
  console.log(`listening ${server.address().port} ${process.pid}`);
});
