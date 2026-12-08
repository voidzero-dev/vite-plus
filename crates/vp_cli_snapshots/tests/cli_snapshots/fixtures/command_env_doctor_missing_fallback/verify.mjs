import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

const bin = path.join(process.env.VP_HOME, "bin");
const vp = path.join(bin, process.platform === "win32" ? "vp.exe" : "vp");

function doctor(searchPath) {
  const result = spawnSync(vp, ["env", "doctor", "node"], {
    encoding: "utf8",
    // The Windows runner sets USERPROFILE only. Exercise the same HOME abbreviation everywhere.
    env: { ...process.env, HOME: path.dirname(process.env.VP_HOME), PATH: searchPath },
  });
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  return result.stdout.replace(/\u001B\[[0-9;]*m/g, "").split(/\r?\n/);
}

const lines = doctor(bin);
const index = lines.findIndex((line) => line.includes("Fallback dir"));
assert.ok(index >= 0);
assert.match(lines[index], /not in PATH/);
assert.match(lines[index + 1], /note: Expected: .*[/\\]fallback-bin$/);
const fallback = lines.slice(index, index + 2);

// Both missing directories should be actionable in a single doctor run.
const missing = doctor("");
const shim = missing.findIndex((line) => line.includes("Shim dir"));
assert.ok(shim >= 0);
assert.match(missing[shim], /not in PATH/);
assert.match(missing[shim + 1], /note: Expected: .*[/\\]bin$/);
assert.deepEqual(missing.slice(shim + 2, shim + 4), fallback);
console.log(fallback.join("\n").replaceAll("\\", "/"));
