// Snapshots redact durations, so compare the formatting time with the 3 s lint delay here.
import { execSync } from "node:child_process";

const output = execSync("vp check --fix src/index.js", { encoding: "utf8" });
const [, value, unit] = output.match(/Formatting completed .*\(([\d.]+)(ms|s)\)/);
const ms = unit === "s" ? value * 1000 : Number(value);
console.log(`formatting time includes lint: ${ms >= 3000}`);
