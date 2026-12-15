import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as tables from "../dist/core/static-tables.js";

test("AppSDK plans drive entry projection and refuse overlaps before replacing plans", t => {
  const cwd = mkdtempSync(join(tmpdir(), "nn-table-build-"));
  t.after(() => rmSync(cwd, {recursive:true,force:true}));
  for (const file of ["dist/filters/cli-entry-search.js","dist/core/table-engine.js",
    "dist/core/static-tables.js","dist/core/table-plans.js","scripts/build-tables.mjs",
    "lib/core/table-plans.d.ts"]) cpSync(file,join(cwd,file));
  writeFileSync(join(cwd,"package.json"),'{"type":"module"}');
  const build = () => spawnSync(process.execPath, ["scripts/build-tables.mjs"], {cwd,encoding:"utf8"});
  const project = () => {
    const r = spawnSync(process.execPath, ["--input-type=module","-e",`
      import {projectDomain} from './dist/filters/cli-entry-search.js';
      const req = {goal:{requirement:{predicate:{kind:'entrySelector',name:'target',type:'regular'}}}};
      const report = {states:[],errors:[],control:{stopReason:'budget'}};
      const results = [projectDomain(req,{report}).resolution];
      for (const outcome of ["type_mismatch","matched","stale_or_unverified"]) {
        const candidate = {path:"/target",outcome,inspected:{},issuedRef:{absolutePath:"/target"}};
        const directory = {listed:true,uncoveredReason:null,listing:{coverage:"complete",entries:[],physicalDirectory:"/"}};
        const value = {cardinality:"all",directories:[directory],pendingDirectories:outcome==="matched"?["/next"]:[],candidates:[candidate]};
        results.push(projectDomain(req,{report:{states:[{value}],errors:[]}}).resolution);
      }
      console.log(JSON.stringify(results));
    `], {cwd,encoding:"utf8"});
    assert.equal(r.status,0,r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.deepEqual(project(),["budget_exhausted","type_mismatch","partial","stale_or_unverified"]);
  const file = join(cwd,"dist/core/static-tables.js");
  const entry = structuredClone(tables.ENTRY_OUTCOMES);
  const save = () => writeFileSync(file,Object.entries({...tables,ENTRY_OUTCOMES:entry})
    .map(([name,table]) => `export const ${name} = ${JSON.stringify(table)};`).join("\n"));
  for (const row of entry.rows) {
    if (["budget_exhausted","type_mismatch","partial","stale_or_unverified"].includes(row.resolution))
      row.resolution = "interrupted";
  }
  save();
  const ok = build();
  assert.equal(ok.status,0,ok.stderr);
  assert.deepEqual(project(),Array(4).fill("interrupted"));
  const plans = join(cwd,"dist/core/table-plans.js");
  const previous = readFileSync(plans);
  const missing = spawnSync(process.execPath, ["scripts/build-tables.mjs"],
    {cwd,encoding:"utf8",env:{...process.env,HOME:cwd,USERPROFILE:cwd}});
  assert.notEqual(missing.status,0);
  assert.match(missing.stderr,/ENOENT/);
  assert.deepEqual(readFileSync(plans),previous);
  entry.rows.push(tables.ENTRY_OUTCOMES.rows.find(row => row.when.budget));
  save();
  const conflict = build();
  assert.notEqual(conflict.status,0);
  assert.match(conflict.stderr,/TABLE_RULE_AMBIGUOUS/);
  assert.deepEqual(readFileSync(plans),previous);
});
