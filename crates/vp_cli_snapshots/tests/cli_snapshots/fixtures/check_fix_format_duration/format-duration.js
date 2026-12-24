// Snapshots redact durations, so check the time here. delay.cjs adds 500 ms to each of the two
// formatting passes and 3 s to lint.
import { execSync } from "node:child_process";

const output = execSync("vp check --fix src/index.js", {
  encoding: "utf8",
  env: { ...process.env, NODE_OPTIONS: "--require ./delay.cjs" },
});
const [, value, unit] = output.match(/Formatting completed .*\(([\d.]+)(ms|s)\)/);
const ms = unit === "s" ? value * 1000 : Number(value);
console.log(`includes both formatting passes: ${ms >= 1000}`);
console.log(`includes lint: ${ms >= 4000}`);
