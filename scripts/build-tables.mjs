import { execFileSync } from "node:child_process";
import { copyFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as tables from "../dist/core/static-tables.js";

const engine = join(homedir(), ".cargo/bin/appsdk-table-engine");
const output = new URL("../dist/core/table-plans.js", import.meta.url);
const compiled = [];
for (const [name, table] of Object.entries(tables)) {
  const transition = Array.isArray(table);
  const rules = transition
    ? table.map(({from,op,to}) => ({when:{from,op},plan:{to}}))
    : table.rows.map(({when,...plan}) => ({when,plan}));
  const inputs = transition ? rules.map(rule => rule.when)
    : Object.entries(table.domain).reduce((tuples,[key,values]) =>
        tuples.flatMap(tuple => values.map(value => ({...tuple,[key]:value}))), [{}]);
  const entries = inputs.map(facts => {
    const result = execFileSync(engine, [], {
      input: JSON.stringify({facts, rules}), encoding:"utf8",
    });
    return [JSON.stringify(Object.values(facts)), JSON.parse(result)];
  });
  if (transition) {
    compiled.push(`export const ${name} = new Map(${JSON.stringify(entries)});`);
  } else {
    const keys = JSON.stringify(Object.keys(table.domain));
    compiled.push(`const ${name}_plans = new Map(${JSON.stringify(entries)});
export const ${name} = facts => ${name}_plans.get(JSON.stringify(${keys}.map(k => facts[k])));`);
  }
}
const temp = new URL(output.href + "." + process.pid);
try {
  writeFileSync(temp, compiled.join("\n") + "\n");
  copyFileSync(new URL("../lib/core/table-plans.d.ts", import.meta.url), new URL("./table-plans.d.ts",output));
  renameSync(temp, output);
} finally {
  rmSync(temp,{force:true});
}
