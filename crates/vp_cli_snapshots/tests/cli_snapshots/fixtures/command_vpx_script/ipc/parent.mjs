// Starts `vpx ./child.ts` with an IPC channel, as tools that fork a TypeScript runner do,
// and checks that messages reach the script and come back.
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const start = (args, options) =>
  spawn('vpx', args, { stdio: ['inherit', 'inherit', 'inherit', 'ipc'], ...options });

const timer = setTimeout(() => {
  console.log('timeout: no IPC message');
  process.exit(1);
}, 20_000);

// The project-local vpx runs the first script in its own process. The Node.js option makes it
// start a second process, and it passes the messages on.
for (const options of [[], ['--no-warnings']]) {
  console.log(`# vpx ${[...options, '<script>'].join(' ')}`);
  const child = start([...options, './child.ts']);
  child.send('ping');
  const [reply] = await once(child, 'message');
  console.log('reply', JSON.stringify(reply));

  let received = 0;
  child.on('message', () => received++);
  child.send('burst');
  const [code] = await once(child, 'exit');
  await new Promise((resolve) => setImmediate(resolve));
  console.log('messages before exit', received, 'exit code', code);

  // The parent closes the channel first; the script's exit code still comes back.
  const second = start([...options, './wait-for-disconnect.ts']);
  second.send('ping');
  await once(second, 'message');
  second.disconnect();
  const [secondCode] = await once(second, 'exit');
  console.log('exit code after the parent disconnects', secondCode);
}

// Without a second process, a value that JSON cannot hold arrives too.
const child = start(['./child.ts'], { serialization: 'advanced' });
child.send(new Map([['size', 10n]]));
const [{ echo }] = await once(child, 'message');
console.log('advanced serialization', echo);
child.disconnect();
clearTimeout(timer);
