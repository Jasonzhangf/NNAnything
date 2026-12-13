import { readFileSync } from "node:fs";
import { observeCppCallSites } from "../../dist/adapters/cli/cpp-direct-call-observation.js";

const request = JSON.parse(readFileSync(0, "utf8"));
const result = await observeCppCallSites(request);
process.stdout.write(JSON.stringify(result));
