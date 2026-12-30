// Prints its name. With `--wait=<partner>`, it waits until the partner has started, which only
// returns when both run at the same time. Arguments without `--` (appended files) are ignored.
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout } from 'node:timers/promises';

const [name, ...rest] = process.argv.slice(2);
const option = (key) =>
  rest.find((arg) => arg.startsWith(`--${key}=`))?.slice(key.length + 3);
const partner = option('wait');
if (partner) {
  writeFileSync(`.${name}.started`, '');
  const deadline = Date.now() + 10_000;
  while (!existsSync(`.${partner}.started`)) {
    if (Date.now() > deadline) {
      console.error(`${name} never saw ${partner} start`);
      process.exit(1);
    }
    await setTimeout(10);
  }
  await setTimeout(Number(option('delay') ?? 0));
}
console.log(`ran ${name}`);
