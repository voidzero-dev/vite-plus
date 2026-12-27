// Snapshots redact durations, so check the time here. delay.cjs adds 500 ms to each of the two
// formatting passes and 3 s to lint.
//
// The disk of a CI runner can stop for seconds, so a fixed upper limit can fail without a bug.
// Compare with the total time: lint takes at least 3 s of it, so a formatting time within 3 s of
// the total includes lint.
import { execSync } from "node:child_process";

const start = performance.now();
const output = execSync("vp check --fix src/index.js", {
  encoding: "utf8",
  env: { ...process.env, NODE_OPTIONS: "--require ./delay.cjs" },
});
const total = performance.now() - start;
const [, value, unit] = output.match(/Formatting completed .*\(([\d.]+)(ms|s)\)/);
const ms = unit === "s" ? value * 1000 : Number(value);
console.log(`includes both formatting passes: ${ms >= 1000}`);
console.log(`includes lint: ${ms > total - 3000}`);
