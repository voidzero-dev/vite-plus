// Preloaded through NODE_OPTIONS: append the arguments of each oxfmt process
// to oxfmt-calls.log, so the snapshot shows which files each format pass got.
const { appendFileSync } = require("node:fs");
const { join } = require("node:path");
const { isMainThread } = require("node:worker_threads");

if (isMainThread && /[\\/]oxfmt[\\/]bin[\\/]oxfmt(\.[cm]?js)?$/.test(process.argv[1] ?? "")) {
  appendFileSync(join(__dirname, "oxfmt-calls.log"), `oxfmt ${process.argv.slice(2).join(" ")}\n`);
}
