import path from 'node:path';

for (const entry of process.env.PATH.split(path.delimiter)) {
  const [, local] = entry.replaceAll('\\', '/').split('/path-order/');
  if (local?.endsWith('.bin')) {
    console.log(local);
  }
}
