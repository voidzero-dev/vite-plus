const path = require("node:path");
const { isMainThread } = require("node:worker_threads");

const delay = { oxfmt: 500, oxlint: 3000 }[path.parse(process.argv[1] ?? "").name];
if (delay && isMainThread) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
}
