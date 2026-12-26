import { writeFileSync } from "node:fs";
import { format, resolveConfig } from "prettier";

const options = await resolveConfig("output.js");
writeFileSync("output.js", await format('const value = "1"', { ...options, filepath: "output.js" }));
