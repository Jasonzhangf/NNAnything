import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DIST_SHA256, verifySourceRevision } from "../application/browser-runner/install-global.mjs";
import { assertNonAdhocSigned } from "../scripts/lib/macos-codesign.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const NN_BROWSER_BIN = resolve(
  REPO_ROOT,
  "dist/bin",
  process.platform === "win32" ? "nn-browser.exe" : "nn-browser",
);
const BOOTSTRAP_MODEL = resolve(REPO_ROOT, "dist/models/nn-browser-policy.nnbin");
const DRIVER_PATH = resolve(REPO_ROOT, "application/browser-runner/driver.mjs");

function makeSandbox(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `nn-browser-${prefix}-`));
  const dbPath = join(dir, "state.sqlite3");
  const modelPath = join(dir, "policy.nnbin");
  copyFileSync(BOOTSTRAP_MODEL, modelPath);
  return {
    dir,
    dbPath,
    modelPath,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// spawnSync blocks this thread, so serve the isolated fixture directory off-thread.
let fixtures, origin, fixtureDir;
before(async () => {
  fixtureDir = mkdtempSync(join(tmpdir(), "nn-browser-pages-"));
  fixtures = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    const { readFile } = require("node:fs");
    const server = require("node:http").createServer((req, res) => {
      if (!/^[/][0-9]+[.]html$/.test(req.url)) return res.writeHead(404).end();
      readFile(workerData + req.url, (error, html) => {
        res.writeHead(error ? 404 : 200, { "Content-Type": "text/html;charset=utf-8" });
        res.end(html);
      });
    });
    server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
  `, { eval: true, workerData: fixtureDir });
  const [port] = await once(fixtures, "message");
  origin = `http://127.0.0.1:${port}`;
});
after(async () => {
  await fixtures.terminate();
  rmSync(fixtureDir, { recursive: true, force: true });
});

const pages = new Map();
function fixtureUrl(path) {
  if (!pages.has(path)) pages.set(path, `${pages.size}.html`);
  const name = pages.get(path);
  copyFileSync(path, join(fixtureDir, name));
  return `${origin}/${name}`;
}

function writeViewportFixture(dir, name, specObj) {
  const filePath = join(dir, `${name}.html`);
  const html = `<!doctype html><html><body><script id="nn-viewport-spec" type="application/json">${JSON.stringify(specObj)}</script></body></html>`;
  writeFileSync(filePath, html, "utf8");
  return fixtureUrl(filePath);
}

function runNnBrowser(args, extraEnv = {}) {
  return spawnSync(NN_BROWSER_BIN, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      NN_BROWSER_BACKEND: "http-viewport",
      NN_BROWSER_DRIVER_PATH: DRIVER_PATH,
      ...extraEnv,
    },
  });
}

test("Ego transport bounds shutdown when the SDK disconnects but stays alive", async () => {
  const sb=makeSandbox("ego-disconnect");
  try {
    writeFileSync(join(sb.dir,"ego-browser"),`#!/usr/bin/env node
      const url=new URL(JSON.parse(process.argv[4].slice("await import(".length,-1)));
      const socket=require("node:net").createConnection(url.searchParams.get("egoSocket"));
      socket.once("data",()=>socket.end());
      setInterval(()=>{},60000);
    `,{mode:0o700});
    const error=await new Promise(done=>execFile(process.execPath,[DRIVER_PATH],{
      env:{...process.env,PATH:sb.dir+":"+process.env.PATH,NN_BROWSER_BACKEND:"ego-browser"},
      timeout:8000},err=>done(err)));
    assert.equal(error?.killed,false);
    assert.match(error.message,/EGO_RUNTIME_FAILED/);
  } finally {sb.cleanup();}
});

test("Ego transport opens p1 on the bound profile and closes after observation failure", () => {
  const sb=makeSandbox("ego");
  try {
    const log=join(sb.dir,"events");
    writeFileSync(join(sb.dir,"ego-browser"),`#!/usr/bin/env node
      if(process.argv[2]==="--version") process.exit(0);
      require("node:assert/strict").deepEqual(process.argv.slice(2,4),["nodejs","-e"]);
      const record=x=>require("node:fs").appendFileSync(${JSON.stringify(log)},x+"\\n");
      if(process.env.EGO_FAIL_START) process.exit(2);
      const mode=process.env.PROFILE_CASE;
      const dedicated={id:"Profile 1",name:"nn-browser",isDefault:mode==="unknown"?undefined:mode==="default"};
      globalThis.profiles=async()=>[{id:"iso-test"},{id:"work@example.test",isDefault:false},{id:"Default",isDefault:true},
        ...(mode==="missing"?[]:[dedicated]),
        {id:"Profile 3",name:"nn-browser-isolated",isDefault:mode==="switched"},...(mode==="duplicate"?[{...dedicated,id:"second"}]:[])];
      globalThis.taskSpace=async(name,{profileId})=>{
        record(typeof name+" "+profileId);
        return {page(label){record(label);if(mode==="broken")throw Error("P1_FAILED");
            return {async goto(url){record(url)},async evaluate(fn,arg){
              if(mode==="redirect"){globalThis.location={href:"https://example.invalid/"};return fn(arg)}
              throw Error("no frame")}}},
          async finish({keep}){record("finish "+keep.length)}};
      };
      (async()=>eval("(async()=>{"+process.argv[4]+"})()"))();
    `,{mode:0o700});
    const goal={profileId:"iso-test",url:"https://example.invalid/",conditions:[
      {id:"ready",kind:"reach_text",expectedValue:"ready"}]};
    const env={...process.env,HOME:sb.dir,PATH:sb.dir+":"+process.env.PATH,NN_BROWSER_BACKEND:"ego-browser"};
    for(const [mode,code] of [["valid",0],["default",3],["missing",3],["duplicate",3]]) {
      const check=runNnBrowser(["doctor","--profile-id","iso-test"],{...env,PROFILE_CASE:mode,
        NN_BROWSER_EGO_PROFILES:JSON.stringify({"iso-test":"nn-browser"})});
      assert.equal(check.status,code,check.stderr);
      const result=JSON.parse(check.stdout);
      assert.equal(result.ok,code===0);
      if(mode==="default") assert.equal(result.errorCode,"EGO_PROFILE_IS_DEFAULT");
      assert.equal(existsSync(log),false);
    }
    for(const [id,message,mode] of [[undefined,"INVALID_EGO_PROFILE"],["Default","INVALID_EGO_PROFILE"],
      ["work@example.test","INVALID_EGO_PROFILE"],["Profile 1","INVALID_EGO_PROFILE"],
      ["nn-browser","EGO_PROFILE_IS_DEFAULT","default"],["nn-browser","EGO_PROFILE_NOT_FOUND","missing"],["nn-browser","INVALID_EGO_PROFILE","unknown"],
      ["nn-browser","INVALID_EGO_PROFILE","duplicate"],["nn-browser","P1_FAILED","broken"],["nn-browser",null]]){
      const run=runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,
        "--driver-path",DRIVER_PATH,"--goal",JSON.stringify(goal)],{
        ...env,PROFILE_CASE:mode,
        NN_BROWSER_EGO_PROFILES:JSON.stringify({"iso-test":id})});
      assert.equal(run.status,3,run.stderr);
      const report=JSON.parse(run.stdout);
      if(message) assert.equal(report.message,message);
      const failure=report.observationFailure;
      assert.equal(failure.phase,message?"OPEN":"OBSERVE",run.stderr+JSON.stringify(failure));
      assert.notEqual(failure.errorCode,"DRIVER_IO_ERROR");
      if(message?.includes("EGO_PROFILE")){
        assert.equal(failure.errorCode,message);
        const trace=runNnBrowser(["trace","--db-path",sb.dbPath,"--run-id",report.runId]);
        assert.deepEqual(JSON.parse(trace.stdout).observationFailure,failure);
      }
    }
    const eof=extra=>spawnSync(process.execPath,[DRIVER_PATH],{
      input:JSON.stringify({...goal,cmd:"OPEN",goal})+"\n",timeout:10000,encoding:"utf8",
      env:{...env,NN_BROWSER_EGO_PROFILES:JSON.stringify({"iso-test":"nn-browser"}),...extra}});
    const result=eof({});
    assert.equal(result.status,0,result.stderr);
    assert.equal(JSON.parse(result.stdout).mode,"ego-browser");
    assert.equal(eof({EGO_FAIL_START:"1"}).status,1);
    assert.equal(readFileSync(log,"utf8"),"string Profile 1\np1\nfinish 0\n"+
      ("string Profile 1\np1\n"+goal.url+"\nfinish 0\n").repeat(2));
    const config=join(sb.dir,".nn-node","nn-browser-ego.json");
    mkdirSync(dirname(config),{recursive:true});
    for(const [id,mode,code] of [["Profile 3","default",0],["Profile 2","default",3],
        ["Default","default",3],["Profile 3","switched",3],["Profile 1","valid",3]]){
      writeFileSync(config,JSON.stringify({id,name:"nn-browser-isolated"}));
      const check=runNnBrowser(["doctor","--profile-id","iso-test"],{...env,PROFILE_CASE:mode,
        NN_BROWSER_EGO_PROFILES:JSON.stringify({"iso-test":"nn-browser"})});
      assert.equal(check.status,code,check.stdout+check.stderr);
    }
    writeFileSync(config,JSON.stringify({id:"Profile 3",name:"nn-browser-isolated",alias:"iso-search"}));
    for(const [map,code] of [[undefined,0],["{}",3],['{"iso-search":"Default"}',3]]){
      const check=runNnBrowser(["doctor","--profile-id","iso-search"],{...env,PROFILE_CASE:"default",
        NN_BROWSER_EGO_PROFILES:map});
      assert.equal(check.status,code,check.stdout+check.stderr);
    }
    writeFileSync(config,"{");
    const invalid=runNnBrowser(["doctor","--profile-id","iso-test"],{...env,
      NN_BROWSER_EGO_PROFILES:'{"iso-test":"nn-browser"}'});
    assert.equal(invalid.status,3);
    const weibo="https://s.weibo.com/weibo?q=spring";
    const xhs="https://www.xiaohongshu.com/search_result?keyword=spring";
    const read={id:"items",kind:"extract_items",targetCount:200};
    const offline=runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,
      "--driver-path",DRIVER_PATH,"--goal",JSON.stringify({profileId:"media-default",url:weibo,conditions:[read]})]);
    assert.equal(JSON.parse(offline.stdout).message,"EGO_RUNTIME_REQUIRED");
    writeFileSync(log,"");
    for(const [url,condition,allowed] of [[weibo,read,true],[xhs,read,true],
      [weibo.replace(".com/",".com.example.org/"),read,false],[weibo+"&q=other",read,false],
      [xhs+"&redirect=x",read,false],[goal.url,read,false],[weibo,{kind:"click_target",id:"click",expectedValue:"Send"},false]]){
      const media={profileId:"media-default",url,conditions:[condition]};
      const result=runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,
        "--driver-path",DRIVER_PATH,"--goal",JSON.stringify(media)],{...env,
        NN_BROWSER_EGO_PROFILES:JSON.stringify({"media-default":"Default"})});
      const report=JSON.parse(result.stdout);
      assert.equal(report.observationFailure.phase,allowed?"OBSERVE":"OPEN",result.stdout);
      if(!allowed) assert.equal(report.message,"INVALID_MEDIA_SEARCH");
    }
    assert.equal(readFileSync(log,"utf8"),[weibo,xhs].map(url=>"string Default\np1\n"+url+"\nfinish 0\n").join(""));
    const probe=spawnSync(process.execPath,[DRIVER_PATH],{encoding:"utf8",timeout:10000,
      env:{...env,PROFILE_CASE:"redirect",NN_BROWSER_EGO_PROFILES:'{"media-default":"Default"}'},
      input:[{cmd:"OPEN",profileId:"media-default",url:weibo,goal:{conditions:[read]}},
        {cmd:"ACTUATE",op:"MOUSE_CLICK_AT"},{cmd:"OBSERVE"}].map(x=>JSON.stringify(x)+"\n").join("")});
    assert.deepEqual(probe.stdout.trim().split("\n").map(x=>JSON.parse(x).message),
      [undefined,"MEDIA_READ_ONLY","MEDIA_SEARCH_LOCATION_CHANGED"]);
  } finally {sb.cleanup();}
});

test("first-frame failures retain the exact boundary across trace reload", () => {
  const sb = makeSandbox("first-frame");
  try {
    const goal = {profileId:"iso-start",url:"https://example.invalid/",conditions:[
      {id:"ready",kind:"reach_text",expectedValue:"ready"}]};
    for (const [phase, reply, code] of [
      ["DRIVER_SPAWN", null, "DRIVER_SPAWN_ERROR"],
      ["OPEN", {ok:false,errorCode:"OPEN_FAILED"}, "OPEN_FAILED"],
      ["OPEN", {ok:false,errorCode:"PRIVATE_DRIVER_TEXT"}, "UNKNOWN_DRIVER_ERROR"],
      ["OBSERVE", {ok:false,errorCode:"OBSERVATION_INCOMPLETE"}, "OBSERVATION_INCOMPLETE"],
      ["FRAME_PARSE", {ok:true,frame:{}}, "INVALID_FRAME"],
      ["FRAME_PARSE", {ok:true,frame:{vw:0,vh:720,elements:[]}}, "INVALID_FRAME"],
    ]) {
      const driver = join(sb.dir, phase + ".mjs");
      if (reply) writeFileSync(driver, `
        import {createInterface} from "node:readline";
        for await (const line of createInterface({input:process.stdin})) {
          const {cmd} = JSON.parse(line);
          if (cmd==="CLOSE") break;
          console.log(JSON.stringify(cmd==="OPEN" && "${phase}"!=="OPEN" ? {ok:true} : ${JSON.stringify(reply)}));
        }`);
      const res = runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,
        "--driver-path",driver,"--goal",JSON.stringify(goal)]);
      assert.equal(res.status,3,res.stderr+res.stdout);
      const initial = JSON.parse(res.stdout);
      const trace = JSON.parse(runNnBrowser(["trace","--db-path",sb.dbPath,"--run-id",initial.runId]).stdout);
      assert.deepEqual(trace.observationFailure,{phase,errorCode:code});
      assert.deepEqual(initial.observationFailure,trace.observationFailure);
      assert.equal(trace.framesCount,0);
      assert.equal(trace.stepCount,0);
      assert.equal(trace.stopReason,"OBSERVATION_INCOMPLETE");
      assert.ok(!JSON.stringify(trace).includes("PRIVATE_DRIVER_TEXT"));
    }
    const legacy = spawnSync("sqlite3",[sb.dbPath,"DROP TABLE observation_failures; SELECT run_id FROM episodes LIMIT 1;"],{encoding:"utf8"});
    assert.equal(legacy.status,0,legacy.stderr);
    const old = runNnBrowser(["trace","--db-path",sb.dbPath,"--run-id",legacy.stdout.trim()]);
    assert.equal(JSON.parse(old.stdout).observationFailure,null);
  } finally { sb.cleanup(); }
});

test("behavior report replays the fixed curriculum from an explicit model without bootstrapping", () => {
  const dir = mkdtempSync(join(tmpdir(), "nn-browser-report-"));
  try {
    const path = join(dir, "offline.nnbin");
    const report = () => runNnBrowser(["behavior-report", "--model-path", path]);
    assert.notEqual(report().status, 0);
    assert.equal(existsSync(path), false);
    const trained = runNnBrowser(["flywheel", "bootstrap", "--model-path", path,
      "--db-path", join(dir, "offline.db")]);
    assert.equal(trained.status, 0, trained.stderr);
    const replay = report();
    assert.equal(replay.status, 0, replay.stderr);
    const {rows, digest, evidence, catalog} = JSON.parse(replay.stdout);
    const goals = new Map(catalog.map(b => [b.behavior, b]));
    assert.equal(goals.size, catalog.length);
    for (const {behavior, related, effect} of catalog) {
      assert.ok(effect && related.every(key => key !== behavior && goals.has(key)));
    }
    assert.ok(rows.every(r => goals.has(r.behavior)));
    assert.ok(goals.get("search").related.includes("input"));
    assert.ok(goals.get("search").related.includes("read"));
    assert.ok(!rows.some(r => r.behavior === "search"));
    assert.equal(goals.get("control").kind, "control");
    assert.equal(digest, JSON.parse(trained.stdout).digest);
    assert.equal(evidence, "synthetic_template_replay");
    assert.equal(new Set(rows.map(r => r.family)).size, 56);
    const held = rows.filter(r => r.split === "verification");
    assert.equal(held.length, 14);
    assert.ok(held.some(r => r.allowed > 1 && r.seed.index !== r.gold.index));
    assert.ok(held.every(r => r.selected.index === r.gold.index && r.allowed >= 1));
    assert.equal(held.find(r => r.lesson === "cards").selected.target, "btn_card_3");
    assert.deepEqual(held.filter(r => r.behavior === "input").map(r => r.selected.op),
      ["MOUSE_CLICK_AT", "KEY_TYPE_TEXT"]);
    assert.equal(held.find(r => r.lesson === "pause_human").behavior, "control");
    writeFileSync(path, "invalid");
    assert.notEqual(report().status, 0);
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
});

test("browser installer preserves an already installed nn-code table audit", () => {
  const sb = makeSandbox("install-boundary");
  try {
    const binDir = join(sb.dir, "bin");
    const stateDir = join(sb.dir, "state");
    const project = join(sb.dir, "project");
    const suffix = process.platform === "win32" ? ".exe" : "";
    // The installer fixture consumes only the actual sealed clean successor revision.
    // It never manufactures a temporary commit from dirty worktree inputs, so a dirty
    // worktree fails here instead of being laundered into fixture-only seal evidence.
    const headStatus = spawnSync("git", ["status", "--porcelain", "--untracked-files=normal"],
      {cwd: REPO_ROOT, encoding: "utf8"});
    assert.equal(headStatus.status, 0, headStatus.stderr);
    assert.equal(headStatus.stdout.trim(), "",
      "INSTALLER_FIXTURE_REQUIRES_SEALED_CLEAN_SOURCE: seal the successor revision before running this fixture");
    const sealedSource = join(sb.dir, "sealed-source");
    const git = (cwd, args) => execFileSync("git", args, {cwd, encoding:"utf8"});
    const revision = git(REPO_ROOT, ["rev-parse", "HEAD"]).trim();
    mkdirSync(sealedSource);
    git(sealedSource, ["init", "--quiet"]);
    git(sealedSource, ["fetch", "--quiet", "--no-tags", REPO_ROOT, revision]);
    git(sealedSource, ["checkout", "--quiet", "FETCH_HEAD"]);
    assert.equal(git(sealedSource, ["rev-parse", "HEAD"]).trim(), revision);
    // dist/bin is ignored, so the retained signed binary is supplied without altering
    // any tracked input of the sealed revision.
    const browserPath = `dist/bin/nn-browser${suffix}`;
    mkdirSync(join(sealedSource, "dist/bin"), {recursive:true});
    copyFileSync(NN_BROWSER_BIN, join(sealedSource, browserPath));
    const sha256 = path => createHash("sha256").update(readFileSync(path)).digest("hex");
    assert.equal(sha256(join(sealedSource, browserPath)), DIST_SHA256);
    assert.equal(sha256(NN_BROWSER_BIN), DIST_SHA256);
    assertNonAdhocSigned(join(sealedSource, browserPath));
    const identity = verifySourceRevision(sealedSource, revision);
    assert.equal(identity.sourceRevision, revision);
    assert.equal(identity.binarySha256, DIST_SHA256);
    mkdirSync(binDir);
    mkdirSync(project);
    assert.equal(spawnSync("git", ["init", "-q", project]).status, 0);
    writeFileSync(join(project, "policy.mjs"),
      "function effect() {}\nfunction facade() { effect(); }\n");
    writeFileSync(join(project, "rules.json"), JSON.stringify({
      schema: "nnanything.nn-code.table-call-boundary.v1",
      boundaries: [{ id: "policy", file: "policy.mjs", effect: "effect", facades: ["facade"] }],
    }));

    const codeLink = join(binDir, `nn-code${suffix}`);
    const inferLink = join(binDir, `nn-infer${suffix}`);
    const codeTarget = join(REPO_ROOT, "dist", "bin", `nn-code${suffix}`);
    const inferTarget = join(REPO_ROOT, "dist", "bin", `nn-infer${suffix}`);
    symlinkSync(codeTarget, codeLink);
    symlinkSync(inferTarget, inferLink);
    const audit = () => spawnSync(codeLink, ["table", "audit", "--repo", project, "--rules", "rules.json", "--strict"], {
      encoding: "utf8",
      env: { ...process.env, NN_CODE_NO_AUTO_DAEMON: "1", NN_CODE_DB_PATH: join(sb.dir, "code.sqlite3") },
    });
    const before = audit();
    assert.equal(before.status, 0, before.stderr || before.stdout);
    assert.equal(JSON.parse(before.stdout).results[0].classification, "facade_only");

    const installBrowser = () => spawnSync(process.execPath, [
      join(sealedSource, "application", "browser-runner", "install-global.mjs"),
      "--skip-build", "--no-skill", "--no-timer", "--from-commit", revision,
      "--bin-dir", binDir, "--nn-node-home", stateDir,
    ], { cwd: sealedSource, encoding: "utf8", env: { ...process.env, HOME: sb.dir, NN_BROWSER_USER_HOME: sb.dir } });
    const checkInstall = result => {
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const receipt = JSON.parse(result.stdout);
      assert.equal(receipt.sourceIdentity.sourceRevision, revision);
      assert.equal(receipt.sourceIdentity.binarySha256, DIST_SHA256);
      assert.equal(receipt.installedIdentity[join(stateDir, "bin", `nn-browser${suffix}`)], DIST_SHA256);
      assert.equal(receipt.launchAgentPlist, null);
      assert.equal(receipt.scheduleMode, null);
      assert.equal(receipt.intervalSec, null);
      assert.equal(existsSync(join(stateDir, "com.nnanything.nn-browser-flywheel.plist")), false);
      assert.equal(existsSync(join(sb.dir, "Library", "LaunchAgents")), false);
      assert.equal(sha256(join(stateDir, "bin", `nn-browser${suffix}`)), DIST_SHA256);
      console.log(JSON.stringify({case:"isolated_install", revision, binarySha256:DIST_SHA256,
        launchAgentPlist:receipt.launchAgentPlist, scheduleMode:receipt.scheduleMode, intervalSec:receipt.intervalSec}));
    };
    const install = installBrowser();
    checkInstall(install);
    const installedModel = join(stateDir, "models", "nn-browser-policy.nnbin");
    const inode = statSync(installedModel).ino;
    const reinstall = installBrowser();
    checkInstall(reinstall);
    assert.equal(statSync(installedModel).ino, inode);
    const driver = spawnSync(process.execPath, [join(stateDir, "share", "nn-browser", "driver.mjs")],
      { input: '{"cmd":"CLOSE"}\n', encoding: "utf8" });
    assert.equal(driver.status, 0, driver.stderr);
    assert.equal(JSON.parse(driver.stdout).ok, true);
    const after = audit();
    assert.equal(after.status, 0, after.stderr || after.stdout);
    assert.equal(JSON.parse(after.stdout).results[0].classification, "facade_only");
    assert.equal(readlinkSync(codeLink), codeTarget);
    assert.equal(readlinkSync(inferLink), inferTarget);

    const browser = spawnSync(join(binDir, `nn-browser${suffix}`), [
      "verify-features", "--db-path", join(stateDir, "nn_browser_state.sqlite3"),
      "--model-path", join(stateDir, "models", "nn-browser-policy.nnbin"),
    ], { encoding: "utf8" });
    assert.equal(browser.status, 0, browser.stderr || browser.stdout);
    assert.equal(JSON.parse(browser.stdout).collisionCount, 0);
    // A foreign project must never need its own copy of NNAnything's driver.
    const url=writeViewportFixture(project,"page",{vw:720,vh:400,nodes:[
      {id:"welcome",tag:"p",label:"Installed browser ready",x:20,y:20,w:340,h:45}
    ]});
    const goal={url,profileId:"iso-search",maxSteps:2,conditions:[
      {id:"ready",kind:"reach_text",expectedValue:"Installed browser ready"}
    ]};
    const env={...process.env,NN_BROWSER_BACKEND:"http-viewport",NN_NODE_HOME:stateDir};
    for(const key of ["NN_BROWSER_DRIVER","NN_BROWSER_DRIVER_PATH","NN_BROWSER_MODEL_PATH","NN_BROWSER_DB_PATH"]) delete env[key];
    const execute=()=>spawnSync(join(binDir,`nn-browser${suffix}`),["run","--goal",JSON.stringify(goal)],
      {cwd:project,encoding:"utf8",env,timeout:15000});
    const foreign=execute();
    assert.equal(foreign.status,0,foreign.stderr+foreign.stdout);
    assert.equal(JSON.parse(foreign.stdout).status,"Achieved");
    rmSync(join(stateDir,"share","nn-browser","driver.mjs"));
    assert.equal(JSON.parse(execute().stdout).driverSource,"embedded_cached");
    env.NN_BROWSER_DRIVER_PATH=join(stateDir,"share","nn-browser","driver.mjs");
    const missing=execute();
    assert.equal(JSON.parse(missing.stdout).errorCode,"DRIVER_SPAWN_ERROR");
    assert.ok(JSON.parse(missing.stdout).message.includes(join("share","nn-browser","driver.mjs")));
  } finally {
    sb.cleanup();
  }
});

test("a goal cannot dispatch or claim success with a partial condition ledger", () => {
  const sb = makeSandbox("ledger");
  try {
    const actionLogPath = join(sb.dir, "actions.jsonl");
    const url = writeViewportFixture(sb.dir, "goal", {
      actionLogPath,
      nodes: [{ id: "go", tag: "button", role: "button", surfaceKind: "control", label: "Submit",
        x: 50, y: 60, w: 120, h: 40, onClickEffect: { addTexts: ["Submitted"] } }],
    });
    const run = (firstId, secondId, expectedValue = "Submitted") => runNnBrowser([
      "run", "--db-path", sb.dbPath, "--model-path", sb.modelPath, "--run-id", "ledger",
      "--goal", JSON.stringify({ profileId: "iso-ledger", url, conditions: [
        { id: firstId, kind: "click_target", expectedValue: "Submit" },
        { id: secondId, kind: "reach_text", expectedValue },
      ] }),
    ]);
    for (const ids of [["same", "same"], [undefined, "cond_1"]]) {
      const rejected = run(...ids);
      assert.equal(rejected.status, 1, rejected.stdout);
      assert.equal(JSON.parse(rejected.stdout).errorCode, "INVALID_GOAL_SPEC");
      assert.equal(existsSync(sb.dbPath), false);
    }
    const init = runNnBrowser(["verify-features", "--db-path", sb.dbPath, "--model-path", sb.modelPath]);
    assert.equal(init.status, 0, init.stderr);
    const sql = statement => {
      const result = spawnSync("sqlite3", [sb.dbPath, statement], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    for (const [failure, reason] of [["ABORT,'ledger unavailable'", /ledger unavailable/], ["IGNORE", /affected 0 rows/]]) {
      sql(`CREATE TRIGGER refuse_second BEFORE INSERT ON goal_ledger WHEN NEW.cond_id='done' BEGIN SELECT RAISE(${failure}); END;`);
      const failed = run("send", "done", "Never present");
      assert.equal(failed.status, 1, failed.stdout);
      assert.match(failed.stderr, reason);
      assert.equal(sql("SELECT count(*) FROM episodes WHERE run_id='ledger'"), "0");
      assert.equal(sql("SELECT count(*) FROM goal_ledger WHERE run_id='ledger'"), "0");
      assert.equal(existsSync(actionLogPath), false);
      sql("DROP TRIGGER refuse_second");
    }
    const completed = run("send", "done");
    assert.equal(completed.status, 0, completed.stderr || completed.stdout);
    assert.equal(sql("SELECT count(*) FROM goal_ledger WHERE run_id='ledger' AND status='satisfied'"), "2");
    assert.equal(readFileSync(actionLogPath, "utf8").trim().split("\n").length, 1);
  } finally {
    sb.cleanup();
  }
});

for (const [table, event, clicks, status] of [
  ["episodes", "UPDATE", 0, "Observing"],
  ["decision_steps", "INSERT", 0],
  ["receipts", "INSERT", 1],
  ["goal_ledger", "UPDATE", 1, "satisfied"],
]) test(`failed ${table} persistence cannot cause success or a repeated action`, () => {
  const sb = makeSandbox("missing-receipt");
  try {
    const actionLogPath = join(sb.dir, "actions.jsonl");
    const url = writeViewportFixture(sb.dir, "submit", { actionLogPath, nodes: [
      { id: "go", tag: "button", role: "button", surfaceKind: "control", label: "Submit",
        x: 50, y: 60, w: 120, h: 40, onClickEffect: { addTexts: ["Submitted"] } },
    ] });
    const paths = ["--db-path", sb.dbPath, "--model-path", sb.modelPath];
    assert.equal(runNnBrowser(["verify-features", ...paths]).status, 0);
    const trigger = spawnSync("sqlite3", [sb.dbPath,
      `CREATE TRIGGER unavailable BEFORE ${event} ON ${table}
       WHEN NEW.run_id='submit' ${status ? `AND NEW.status='${status}'` : ""}
       BEGIN SELECT RAISE(ABORT,'unavailable'); END;`], { encoding: "utf8" });
    assert.equal(trigger.status, 0, trigger.stderr);
    const result = runNnBrowser(["run", ...paths, "--run-id", "submit", "--goal",
      JSON.stringify({ profileId: "iso-submit", url, conditions: [
        { id: "send", kind: "click_target", expectedValue: "Submit" },
      ] })]);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /unavailable/);
    const trace = runNnBrowser(["trace", ...paths, "--run-id", "submit"]);
    const report = JSON.parse(trace.stdout);
    assert.equal(report.observationComplete, false);
    assert.equal(report.stopReason, "EVIDENCE_WRITE_ERROR");
    if (table === "receipts") {
      assert.equal(report.steps[0].actuationStatus, "unknown");
      assert.equal(report.steps[0].beforeFrameId, report.frames[0].frameId);
      assert.equal(report.steps[0].receiptId, null);
      assert.equal(report.steps[0].afterFrameId, null);
      assert.equal(report.steps[0].noEffect, null);
      assert.equal(report.steps[0].focusAcquired, null);
    }
    assert.equal(existsSync(actionLogPath) ? readFileSync(actionLogPath, "utf8").trim().split("\n").length : 0, clicks);
  } finally {
    sb.cleanup();
  }
});

test("1. profile safety gate refuses empty and Default profileId with exit code 4", () => {
  const sb = makeSandbox("profile-gate");
  try {
    const fixtureUrl = writeViewportFixture(sb.dir, "simple", {
      vw: 1280,
      vh: 800,
      nodes: [{ id: "b1", tag: "button", label: "Confirm", x: 100, y: 100, w: 120, h: 40 }],
    });

    const missingRes = runNnBrowser([
      "run", "--db-path", sb.dbPath, "--model-path", sb.modelPath,
      "--goal", JSON.stringify({
        profileId: "",
        url: fixtureUrl,
        sourceFamily: "test:profile_missing",
        conditions: [{ id: "c1", kind: "click_target", expectedValue: "Confirm" }],
      }),
    ]);
    assert.equal(missingRes.status, 4);
    assert.equal(JSON.parse(missingRes.stdout.trim()).errorCode, "MISSING_ISOLATED_PROFILE");

    for (const forbidden of ["Default", "default", "Profile 1"]) {
      const defRes = runNnBrowser([
        "run", "--db-path", sb.dbPath, "--model-path", sb.modelPath,
        "--goal", JSON.stringify({
          profileId: forbidden,
          url: fixtureUrl,
          sourceFamily: "test:profile_default",
          conditions: [{ id: "c1", kind: "click_target", expectedValue: "Confirm" }],
        }),
      ]);
      assert.equal(defRes.status, 4);
      assert.equal(JSON.parse(defRes.stdout.trim()).errorCode, "FORBIDDEN_DEFAULT_PROFILE");
    }
  } finally {
    sb.cleanup();
  }
});

test("2. pure viewport zero-leakage: off-screen target (y > vh) is invisible until WHEEL_SCROLL exposes it", () => {
  const sb = makeSandbox("offscreen-scroll");
  try {
    const fixtureUrl = writeViewportFixture(sb.dir, "offscreen", {
      vw: 1280,
      vh: 800,
      nodes: [
        { id: "hero", tag: "div", surfaceKind: "content", label: "Welcome", x: 60, y: 60, w: 400, h: 60 },
        {
          id: "below-fold-btn", tag: "button", role: "button", surfaceKind: "control",
          label: "Activate License", x: 160, y: 1260, w: 200, h: 44,
          onClickEffect: { addTexts: ["License Activated"] },
        },
      ],
    });

    const res = runNnBrowser([
      "run", "--run-id", "run-offscreen-1", "--db-path", sb.dbPath, "--model-path", sb.modelPath,
      "--goal", JSON.stringify({
        profileId: "iso-scroll-worker",
        url: fixtureUrl,
        sourceFamily: "train:offscreen_scroll",
        conditions: [
          { id: "c_click", kind: "click_target", expectedValue: "Activate License" },
          { id: "c_done", kind: "reach_text", expectedValue: "License Activated" },
        ],
      }),
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const trace = JSON.parse(res.stdout.trim());
    assert.equal(trace.status, "Achieved");

    const sqliteCheck = spawnSync("sqlite3", [
      sb.dbPath,
      "SELECT COUNT(*) FROM viewport_elements WHERE frame_id = (SELECT MIN(frame_id) FROM viewport_frames WHERE run_id = 'run-offscreen-1') AND visible_label = 'Activate License';",
    ], { encoding: "utf8" });
    assert.equal(sqliteCheck.stdout.trim(), "0");
    assert.equal(trace.steps[0].op, "WHEEL_SCROLL");
    assert.ok(trace.steps[0].scrollDelta > 200);
    assert.equal(trace.steps.at(-1).op, "STOP_ACHIEVED");
    const replay = runNnBrowser(["trace", "--run-id", trace.runId, "--db-path", sb.dbPath]);
    assert.equal(replay.status, 0);
    assert.deepEqual(JSON.parse(replay.stdout), trace);
    assert.equal(trace.frames.length, trace.framesCount);
    const frames = new Map(trace.frames.map(f => [f.frameId, f]));
    const rows = spawnSync("sqlite3", ["-json", sb.dbPath,
      "SELECT receipt_id AS receiptId, before_frame_id AS beforeFrameId, after_frame_id AS afterFrameId FROM receipts WHERE run_id='run-offscreen-1' ORDER BY step_idx"],
      {encoding:"utf8"});
    assert.equal(rows.status, 0, rows.stderr);
    assert.deepEqual(trace.steps.slice(0, -1).map(({receiptId,beforeFrameId,afterFrameId}) =>
      ({receiptId,beforeFrameId,afterFrameId})), JSON.parse(rows.stdout));
    for (const [i, step] of trace.steps.entries()) {
      const before = frames.get(step.beforeFrameId);
      assert.equal(before.stepIdx, step.stepIdx);
      if (i === trace.steps.length - 1) {
        assert.equal(step.receiptId, null);
        assert.equal(step.afterFrameId, null);
      } else {
        assert.equal(step.afterFrameId, trace.steps[i + 1].beforeFrameId);
        assert.ok(Math.abs(frames.get(step.afterFrameId).scrollY - before.scrollY - step.scrollDelta) < 0.01);
      }
    }
    const other = runNnBrowser(["run", "--run-id", "other-run", "--db-path", sb.dbPath,
      "--model-path", sb.modelPath, "--goal", JSON.stringify({
        profileId:"iso-scroll-worker", url:fixtureUrl,
        conditions:[{id:"click", kind:"click_target", expectedValue:"Activate License"}],
      })]);
    assert.equal(other.status, 0, other.stderr || other.stdout);
    const foreignFrame = JSON.parse(other.stdout).steps[0].afterFrameId;
    assert.ok(foreignFrame > 0);
    for (const id of [-1, foreignFrame, trace.steps[0].beforeFrameId]) {
      const changed = spawnSync("sqlite3", [sb.dbPath,
        "UPDATE receipts SET after_frame_id=" + id + " WHERE run_id='run-offscreen-1' AND step_idx=0"]);
      assert.equal(changed.status, 0);
      const replay = runNnBrowser(["trace", "--run-id", trace.runId, "--db-path", sb.dbPath]);
      assert.equal(replay.status, 0);
      const step = JSON.parse(replay.stdout).steps[0];
      assert.equal(step.afterFrameId, null);
      assert.equal(step.receiptId, trace.steps[0].receiptId);
      assert.equal(step.scrollDelta, null);
    }
    // A receipt from the same step with a different observation is not evidence.
    const mismatch = spawnSync("sqlite3", [sb.dbPath,
      "UPDATE receipts SET before_frame_id=-1 WHERE run_id='run-offscreen-1' AND step_idx=0"]);
    assert.equal(mismatch.status, 0);
    const broken = runNnBrowser(["trace", "--run-id", trace.runId, "--db-path", sb.dbPath]);
    const first = JSON.parse(broken.stdout).steps[0];
    assert.equal(first.actuationStatus, "unknown");
    assert.equal(first.receiptId, null);
    assert.equal(first.afterFrameId, null);
    assert.equal(first.scrollDelta, null);
  } finally {
    sb.cleanup();
  }
});

test("3. modal occlusion + focus-gated KEY_TYPE_TEXT: dismisses modal, clicks input for focus, types, and submits", () => {
  const sb = makeSandbox("modal-focus-type");
  try {
    const fixtureUrl = writeViewportFixture(sb.dir, "modal-form", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "search-input", tag: "input", role: "textbox", inputType: "text", surfaceKind: "input",
          slotName: "query", label: "Search query", value: "", x: 180, y: 200, w: 280, h: 42, z: 1,
        },
        {
          id: "submit-btn", tag: "button", role: "button", surfaceKind: "control",
          label: "Run Query", x: 480, y: 200, w: 140, h: 42, z: 1,
          onClickEffect: { addTexts: ["Query Executed Successfully"] },
        },
        {
          id: "modal-backdrop", tag: "dialog", isModalBackdrop: true, inModal: true, fixed: true,
          label: "", x: 0, y: 0, w: 1280, h: 800, z: 50,
        },
        {
          id: "modal-dismiss", tag: "button", role: "button", surfaceKind: "dismiss", inModal: true, fixed: true,
          label: "Close Promo", x: 780, y: 160, w: 130, h: 40, z: 60,
          onClickEffect: { closeModal: true },
        },
      ],
    });

    const res = runNnBrowser([
      "run", "--run-id", "run-modal-1", "--db-path", sb.dbPath, "--model-path", sb.modelPath,
      "--goal", JSON.stringify({
        profileId: "iso-modal-worker",
        url: fixtureUrl,
        sourceFamily: "train:modal_form_flow",
        conditions: [
          { id: "f1", kind: "fill_slot", slotName: "query", expectedValue: "table driven" },
          { id: "c1", kind: "click_target", expectedValue: "Run Query" },
          { id: "r1", kind: "reach_text", expectedValue: "Query Executed Successfully" },
        ],
      }),
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const trace = JSON.parse(res.stdout.trim());
    assert.equal(trace.status, "Achieved");
    assert.equal(trace.steps[0].popupDelta, -1);
    assert.equal(trace.steps[1].focusAcquired, true);
    assert.equal(trace.steps[2].op, "KEY_TYPE_TEXT");
    assert.equal(trace.steps[2].echoMatched, true);
    assert.equal(trace.steps[3].op, "MOUSE_CLICK_AT");
    assert.equal(trace.steps[4].op, "STOP_ACHIEVED");
  } finally {
    sb.cleanup();
  }
});

test("4. same-label cross-card binding: selects confirmed container card and never clicks excluded or unresolved cards", () => {
  const sb = makeSandbox("cross-card");
  try {
    const actionLogPath = join(sb.dir, "card-actions.jsonl");
    const fixtureUrl = writeViewportFixture(sb.dir, "cards", {
      vw: 1280,
      vh: 800,
      actionLogPath,
      nodes: [
        {
          id: "btn-basic", tag: "button", role: "button", surfaceKind: "control", label: "Select Plan",
          containerId: "basic", containerText: "Starter Tier - 5GB", x: 100, y: 260, w: 160, h: 42,
          onClickEffect: { addTexts: ["WRONG_BASIC"] },
        },
        {
          id: "btn-soldout", tag: "button", role: "button", surfaceKind: "control", label: "Select Plan",
          containerId: "pro-soldout", containerText: "Pro Tier - Sold Out", x: 420, y: 260, w: 160, h: 42,
          onClickEffect: { addTexts: ["WRONG_EXCLUDED"] },
        },
        {
          id: "btn-pro-active", tag: "button", role: "button", surfaceKind: "control", label: "Select Plan",
          containerId: "pro-available", containerText: "Pro Tier - In Stock Annual", x: 740, y: 260, w: 160, h: 42,
          onClickEffect: { addTexts: ["Confirmed Pro Tier Selected"] },
        },
      ],
    });

    const res = runNnBrowser([
      "run", "--run-id", "run-cards-1", "--db-path", sb.dbPath, "--model-path", sb.modelPath,
      "--goal", JSON.stringify({
        profileId: "iso-card-worker",
        url: fixtureUrl,
        sourceFamily: "verif:cross_card_binding",
        splitBucket: "verification",
        containerFilter: { mustInclude: ["Pro Tier"], mustExclude: ["Sold Out"] },
        conditions: [
          { id: "c1", kind: "click_target", expectedValue: "Select Plan" },
          { id: "r1", kind: "reach_text", expectedValue: "Confirmed Pro Tier Selected" },
        ],
      }),
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const clicks = readFileSync(actionLogPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(clicks.length, 1);
    assert.equal(clicks[0].nodeId, "btn-pro-active");
    assert.equal(clicks[0].containerId, "pro-available");
  } finally {
    sb.cleanup();
  }
});

test("5. same-coordinate SPA DOM replacement between OBSERVE and ACTUATE triggers TARGET_STALE_AT_ACTUATION and recovers cleanly", () => {
  const sb = makeSandbox("stale-target");
  try {
    const actionLogPath = join(sb.dir, "stale-actions.jsonl");
    const fixtureUrl = writeViewportFixture(sb.dir, "spa-replace", {
      vw: 1280,
      vh: 800,
      actionLogPath,
      replaceBeforeFirstClickIds: ["book-slot-btn"],
      nodes: [
        {
          id: "book-slot-btn", tag: "button", role: "button", surfaceKind: "control",
          label: "Reserve Seat", x: 220, y: 240, w: 180, h: 44,
          onClickEffect: { addTexts: ["Seat Reserved"] },
        },
      ],
    });

    const res = runNnBrowser([
      "run", "--run-id", "run-stale-1", "--db-path", sb.dbPath, "--model-path", sb.modelPath,
      "--goal", JSON.stringify({
        profileId: "iso-stale-worker",
        url: fixtureUrl,
        sourceFamily: "dev:spa_stale_recovery",
        splitBucket: "dev",
        conditions: [
          { id: "c1", kind: "click_target", expectedValue: "Reserve Seat" },
          { id: "r1", kind: "reach_text", expectedValue: "Seat Reserved" },
        ],
      }),
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const trace = JSON.parse(res.stdout.trim());
    assert.equal(trace.status, "Achieved");
    assert.equal(trace.refusalCount, 1);
    assert.equal(trace.steps[0].actuationStatus, "refused_stale");
    assert.ok(trace.steps[0].receiptId > 0);
    assert.equal(trace.steps[0].afterFrameId, trace.steps[1].beforeFrameId);
    assert.equal(trace.steps[0].refusalCode, "TARGET_STALE_AT_ACTUATION");
    assert.equal(trace.steps[1].op, "MOUSE_CLICK_AT");
    assert.equal(trace.steps[1].actuationStatus, "executed");

    const clicks = readFileSync(actionLogPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(clicks.length, 1);
    assert.equal(clicks[0].nodeId, "book-slot-btn-replaced");
  } finally {
    sb.cleanup();
  }
});

test("6. 50-item multi-screen collection via EXTRACT_VIEWPORT_BATCH + WHEEL_SCROLL finishes in <= 15 steps", () => {
  const sb = makeSandbox("batch-50");
  try {
    const itemNodes = [];
    for (let i = 1; i <= 50; i += 1) {
      itemNodes.push({
        id: `item-row-${i}`, tag: "article", role: "article", surfaceKind: "item",
        itemKey: `sku-${String(i).padStart(3, "0")}`, label: `Product Item #${i}`,
        itemFields: { rank: i, sku: `sku-${String(i).padStart(3, "0")}` },
        x: 80, y: 40 + (i - 1) * 64, w: 720, h: 52,
      });
    }
    const fixtureUrl = writeViewportFixture(sb.dir, "items-50", { vw: 1280, vh: 800, nodes: itemNodes });

    const res = runNnBrowser([
      "run", "--run-id", "run-batch-50", "--db-path", sb.dbPath, "--model-path", sb.modelPath,
      "--goal", JSON.stringify({
        profileId: "iso-batch-worker",
        url: fixtureUrl,
        sourceFamily: "verif:multi_screen_batch_50",
        splitBucket: "verification",
        conditions: [{ id: "collect_all", kind: "extract_items", targetCount: 50 }],
      }),
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const trace = JSON.parse(res.stdout.trim());
    assert.equal(trace.status, "Achieved");
    assert.equal(trace.extractedItemsCount, 50);
    assert.ok(trace.stepCount <= 15, `expected <= 15 steps, got ${trace.stepCount}`);

    const traceCmd = runNnBrowser(["trace", "--run-id", "run-batch-50", "--db-path", sb.dbPath]);
    assert.equal(traceCmd.status, 0);
    assert.equal(JSON.parse(traceCmd.stdout.trim()).extractedItemsCount, 50);
  } finally {
    sb.cleanup();
  }
});

test("one run collects 200 distinct foreground items and exports only witnessed fields on replay", () => {
  const sb = makeSandbox("batch-200");
  try {
    const nodes = Array.from({length: 201}, (_, i) => {
      const rank = i === 100 ? 100 : i < 100 ? i + 1 : i;
      return {id: "card-" + i, tag: "article", surfaceKind: "item", itemKey: i === 100 ? "post-100" : " post-" + rank + " ",
        label: "文章 " + rank, itemFields: {rank, title: "文章 " + rank},
        x: 30, y: 20 + i * 64, w: 630, h: 52};
    });
    const url = writeViewportFixture(sb.dir, "batch", {vw: 720, vh: 712, nodes});
    const paths = ["--db-path", sb.dbPath, "--model-path", sb.modelPath];
    const goal = {profileId:"iso-batch", url, sourceFamily:"fixture:known-feed",
      maxSteps:200, conditions:[{id:"results", kind:"extract_items", targetCount:200}]};
    const run = runNnBrowser(["run", ...paths, "--goal", JSON.stringify(goal)]);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const report = JSON.parse(run.stdout);
    assert.equal(report.extractedItemsCount, 200);
    assert.equal(report.refusalCount, 0);
    assert.equal(report.observationComplete, true);
    assert.ok(!("items" in report));
    const trace = ["trace", ...paths, "--run-id", report.runId];
    assert.deepEqual(JSON.parse(runNnBrowser(trace).stdout), report);
    const replay = () => {
      const result = runNnBrowser([...trace, "--items"]);
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    const {items, ...plain} = replay();
    assert.deepEqual(plain, report);
    assert.equal(items.length, 200);
    assert.equal(new Set(items.map(i => i.itemKey)).size, 200);
    for (const [i, item] of items.entries()) {
      assert.equal(item.itemKey, "post-" + (i + 1));
      assert.equal(item.evidenceStatus, "observed");
      assert.deepEqual(JSON.parse(item.fieldsJson), {rank:i + 1, title:"文章 " + (i + 1)});
      const step = report.steps.find(s => s.stepIdx === item.stepIdx);
      assert.equal(step.op, "EXTRACT_VIEWPORT_BATCH");
      assert.equal(step.receiptId, item.receiptId);
      assert.equal(step.afterFrameId, item.frameId);
    }
    const corrupt = spawnSync("sqlite3", [sb.dbPath,
      "UPDATE extracted_items SET fields_json='{}' WHERE item_key='post-1';" +
      "DELETE FROM receipts WHERE receipt_id=" + items.at(-1).receiptId]);
    assert.equal(corrupt.status, 0);
    const changed = replay();
    for (const item of [changed.items[0], changed.items.at(-1)]) {
      assert.equal(item.evidenceStatus, "unknown");
      assert.equal(item.fieldsJson, null);
    }
    assert.equal(changed.items[1].evidenceStatus, "observed");
  } finally { sb.cleanup(); }
});

test("Chrome is released if the native controller pipe closes without CLOSE", {
  skip: !process.env.NN_TEST_PLAYWRIGHT && "requires Playwright and Chrome",
}, () => {
  const sb = makeSandbox("chrome-eof");
  try {
    const probe=join(sb.dir,"observe-close.cjs");
    writeFileSync(probe,`
      const {chromium}=require(process.env.NN_BROWSER_PLAYWRIGHT);
      const launch=chromium.launch.bind(chromium);
      chromium.launch=async (...args)=>{
        const browser=await launch(...args);
        browser.once("disconnected",()=>require("node:fs").writeFileSync(__dirname+"/closed","yes"));
        return browser;
      };
    `);
    const open={cmd:"OPEN",profileId:"iso-eof",url:"about:blank",goal:{conditions:[]}};
    const child=spawnSync(process.execPath,["--require",probe,DRIVER_PATH],{
      env:{...process.env,HOME:sb.dir,NN_BROWSER_PLAYWRIGHT:process.env.NN_TEST_PLAYWRIGHT},
      input:JSON.stringify(open)+"\n",encoding:"utf8",timeout:30000,
    });
    assert.equal(child.status,0,child.stderr);
    assert.equal(JSON.parse(child.stdout).mode,"chrome");
    assert.equal(readFileSync(join(sb.dir,"closed"),"utf8"),"yes");
  } finally {sb.cleanup();}
});

for (const backend of ["Chrome","Ego"]) test(backend+" submits one search and replays 200 unique ordinary result links", {
  skip: backend==="Ego" ? !process.env.NN_TEST_EGO_PROFILE && "requires a dedicated Ego profile" :
    !process.env.NN_TEST_PLAYWRIGHT && "requires Playwright and Chrome",
}, async () => {
  const sb = makeSandbox("search-links");
  const server=createServer((req,res)=>{
    res.writeHead(200,{"Content-Type":"text/html;charset=utf-8"});
    res.end(readFileSync(join(sb.dir,"search.html")));
  });
  try {
    await new Promise((done,reject)=>server.once("error",reject).listen(0,"127.0.0.1",done));
    const origin="http://127.0.0.1:"+server.address().port;
    writeFileSync(join(sb.dir,"search.html"), `<!doctype html><meta charset="utf-8">
      <style>a{display:block;height:34px}input,button{height:40px}</style>
      <form><input name="q"><button disabled>Search</button></form>
      <main><a href="/post/before">Previous</a><a href="/post/old?from=list">Old</a></main>
      <script>
        const input=document.querySelector("input"), button=document.querySelector("button");
        input.oninput=()=>button.disabled=input.value!=="spring";
        document.forms[0].onsubmit=event=>{
          event.preventDefault();
          if(input.value!=="spring") return;
          const scenario=location.pathname;
          history.pushState({}, "", "/search?q="+(scenario==="/wrong"?"winter":encodeURIComponent(input.value)));
          const main=document.querySelector("main");
          main.append(main.firstElementChild.cloneNode(true));
          main.insertAdjacentHTML("beforeend",'<a href="/post/old">Old</a>');
          main.insertAdjacentHTML("beforeend",'<a href="https://other.test/post/x">Outside</a><a href="/help">Help</a>'+
            '<a href="/post/1#copy">spring 1</a><a href="/post/hidden" hidden style="display:none">Hidden</a>');
          if(scenario==="/risk") main.insertAdjacentHTML("afterbegin","<p>访问异常</p>");
          for(let i=1;i<=(scenario==="/wrong"?2:200);i++){
            const a=document.createElement("a");
            a.href="/post/"+i;
            a.textContent=input.value+" "+i;
            main.append(a);
          }
        };
      </script>`);
    const paths=["--db-path",sb.dbPath,"--model-path",sb.modelPath];
    const goal={profileId:"iso-search",url:origin+"/",maxSteps:200,
      searchResults:{slotName:"q",submitId:"submit",queryParam:"q",path:"/search",itemPathPrefix:"/post/"},
      conditions:[{id:"query",kind:"fill_slot",slotName:"q",expectedValue:"spring"},
        {id:"submit",kind:"click_target",expectedValue:"Search"},
        {id:"items",kind:"extract_items",targetCount:200}]};
    const backendEnv=backend==="Ego" ? {NN_BROWSER_BACKEND:"ego-browser",
      NN_BROWSER_EGO_PROFILES:JSON.stringify({"iso-search":process.env.NN_TEST_EGO_PROFILE})} :
      {NN_BROWSER_BACKEND:"http-viewport",HOME:sb.dir,NN_BROWSER_PLAYWRIGHT:process.env.NN_TEST_PLAYWRIGHT};
    const execute=(url,name="search")=>new Promise((done,reject)=>execFile(NN_BROWSER_BIN,
      ["run","--db-path",name==="search"?sb.dbPath:join(sb.dir,name+".db"),"--model-path",sb.modelPath,
        "--driver-path",DRIVER_PATH,"--goal",JSON.stringify({...goal,url,profileId:"iso-"+name})],
      {timeout:backend==="Ego"?240000:60000,env:{...process.env,...backendEnv}},
      (error,stdout,stderr)=>error && error.code!==3 ? reject(error) : done({status:error?.code??0,stdout,stderr})));
    const run=await execute(goal.url);
    const report=JSON.parse(run.stdout);
    assert.equal(run.status,0,JSON.stringify([report.stopReason,report.errorCode,report.message,
      report.extractedItemsCount,report.steps?.slice(0,8).map(s=>s.op)]));
    assert.equal(report.refusalCount,0);
    assert.equal(report.observationComplete,true);
    const replay=runNnBrowser(["trace",...paths,"--run-id",report.runId,"--items"]);
    const {items,steps}=JSON.parse(replay.stdout);
    const typed=steps.find(s=>s.op==="KEY_TYPE_TEXT" && s.echoMatched);
    const submit=steps.find(s=>s.op==="MOUSE_CLICK_AT" && s.stepIdx>typed.stepIdx);
    assert.equal(items.length,200);
    assert.equal(new Set(items.map(i=>i.itemKey)).size,200);
    for(const [index,item] of items.entries()){
      const key=origin+"/post/"+(index+1);
      assert.equal(item.itemKey,key);
      assert.equal(item.evidenceStatus,"observed");
      assert.deepEqual(JSON.parse(item.fieldsJson),{key,label:"spring "+(index+1),query:"spring"});
      const step=steps.find(s=>s.stepIdx===item.stepIdx);
      assert.ok(step.stepIdx>submit.stepIdx);
      assert.equal(step.op,"EXTRACT_VIEWPORT_BATCH");
      assert.equal(step.receiptId,item.receiptId);
      assert.equal(step.afterFrameId,item.frameId);
    }
    if(backend==="Ego") return;
    const wrong=JSON.parse((await execute(origin+"/wrong","wrong")).stdout);
    assert.equal(wrong.status,"Unachievable");
    assert.equal(wrong.extractedItemsCount,0);
    const risk=JSON.parse((await execute(origin+"/risk","risk")).stdout);
    assert.equal(risk.status,"PausedHuman");
    assert.equal(risk.stopReason,"RISK_CONTROL_DETECTED");
    assert.equal(risk.extractedItemsCount,0);
  } finally {
    await new Promise(done=>server.close(done));
    sb.cleanup();
  }
});

test("unwitnessed extraction fields cannot satisfy the item goal", () => {
  const sb = makeSandbox("missing-witness");
  try {
    const driver = join(sb.dir, "mismatch.mjs");
    writeFileSync(driver, `
      const write = process.stdout.write.bind(process.stdout);
      process.stdout.write = line => {
        const out = JSON.parse(line);
        if (out.extractedItems?.length) out.extractedItems[0].fieldsJson = '{"different":true}';
        return write(JSON.stringify(out) + "\\n");
      };
      await import(${JSON.stringify(pathToFileURL(DRIVER_PATH).href)});
    `);
    const url = writeViewportFixture(sb.dir, "mismatch", {vw:720,vh:400,nodes:[
      {id:"item",tag:"article",surfaceKind:"item",itemKey:"one",label:"One",x:10,y:20,w:300,h:70},
    ]});
    const goal = {profileId:"iso-fields",url,conditions:[{id:"feed",kind:"extract_items",targetCount:1}]};
    const r = runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,
      "--driver-path",driver,"--goal",JSON.stringify(goal)]);
    assert.equal(r.status, 3, r.stderr);
    const report = JSON.parse(r.stdout);
    assert.equal(report.stopReason, "OBSERVATION_INCOMPLETE");
    assert.deepEqual(report.observationFailure,{phase:"EXTRACTION",errorCode:"UNWITNESSED_ITEM"});
    assert.equal(report.extractedItemsCount, 0);
  } finally { sb.cleanup(); }
});

function installOfflineSearchSdk(sb) {
    // SDK double in a fresh Chrome process. Every network request is intercepted locally.
    writeFileSync(join(sb.dir,"ego-browser"),`#!/usr/bin/env node
      const {chromium}=require(process.env.NN_TEST_PLAYWRIGHT);
      globalThis.profiles=async()=>[{id:"Default",isDefault:true},{id:"test",name:"nn-browser",isDefault:false}];
      globalThis.taskSpace=async(name,{profileId})=>{
        if(profileId!==process.env.EXPECT_PROFILE) throw new Error("WRONG_TASK_SPACE_PROFILE");
        const browser=await chromium.launch({channel:"chrome",headless:true});
        const page=await browser.newPage({serviceWorkers:"block"});
        const evaluate=page.evaluate.bind(page);
        let frames=0;
        page.evaluate=async(fn,arg)=>{
          const value=await evaluate(fn,arg);
          if(process.env.LATE_POST && value.elements && ++frames===2)
            await evaluate(html=>document.body.insertAdjacentHTML("afterbegin",html),process.env.LATE_POST);
          return value;
        };
        await page.route("**/*",r=>{
          const url=new URL(r.request().url());
          const pageNumber=url.searchParams.get("page") || url.searchParams.get("p") ||
            (["offset","start","first"].some(key=>url.searchParams.has(key)) ? "2" : null);
          return r.fulfill({contentType:"text/html",body:pageNumber ?
            (pageNumber==="2" && (url.searchParams.get("q")||url.searchParams.get("search"))==="spring" ? process.env.SECOND : "unexpected") :
            process.env.FIXTURE});
        });
        return {page:()=>page,finish:()=>browser.close()};
      };
      eval("(async()=>{"+process.argv[4]+"})()");
    `,{mode:0o700});
}

test("web search loads more only on a witnessed button and requires new keys before another click", {
  skip: !process.env.NN_TEST_PLAYWRIGHT && "requires Playwright and Chrome",
}, () => {
  const sb=makeSandbox("load-more");
  try {
    installOfflineSearchSdk(sb);
    const item=n=>`<article><h2><a data-testid="result-title-a" href="https://example.org/${n}">Result ${n}</a></h2></article>`;
    const button='<button id="more-results" style="text-transform:capitalize">More results</button>';
    for(const [mode,status,clicks,count] of [
      ["append","Achieved",2,3],["duplicate","Unachievable",1,1],["risk","PausedHuman",1,1],
      ["disabled","Unachievable",0,1],["ambiguous","Unachievable",0,1],
      ["spoof","Unachievable",0,1],["form","Unachievable",0,1],
      ["wrong-label","Unachievable",0,1],["off","Unachievable",0,1],["hover-risk","PausedHuman",0,1],
    ]){
      const goal={profileId:"iso-search",goalKind:"web_search",url:"https://duckduckgo.com/?q=spring",
        loadMore:mode!=="off",maxSteps:24,conditions:[{id:"items",kind:"extract_items",targetCount:3}]};
      const control={
        disabled:button.replace("<button","<button disabled"),ambiguous:button+button,
        "wrong-label":button.replace("More results","Buy now"),form:"<form>"+button+"</form>",
        spoof:'<button id="more-results" aria-label="More Results">Buy now</button>',
      }[mode]??button;
      const body=`<!doctype html><main>${item(1)}</main>${control}<script>
        const mode=${JSON.stringify(mode)},btn=document.querySelector("button");
        const risk=()=>document.body.insertAdjacentHTML("afterbegin","<p>Verify you are human</p>");
        if(mode==="hover-risk") btn.onmouseenter=risk;
        let n=1;
        btn.onclick=()=>setTimeout(()=>{
          if(mode==="risk") risk();
          const id=mode==="duplicate"?1:++n;
          document.querySelector("main").insertAdjacentHTML("beforeend",${JSON.stringify(item(1))}+
            ${JSON.stringify(item("NUM"))}.replaceAll("NUM",id));
        },90);
      </script>`;
      const p=runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,
        "--driver-path",DRIVER_PATH,"--goal",JSON.stringify(goal)],{HOME:sb.dir,PATH:sb.dir+":"+process.env.PATH,
        NN_BROWSER_BACKEND:"ego-browser",NN_BROWSER_EGO_PROFILES:'{"iso-search":"nn-browser"}',
        EXPECT_PROFILE:"test",FIXTURE:body});
      const report=JSON.parse(p.stdout);
      assert.equal(report.status,status,mode+" "+p.stdout.slice(0,260));
      const trace=JSON.parse(runNnBrowser(["trace","--db-path",sb.dbPath,"--run-id",report.runId,"--items"]).stdout);
      const actions=trace.steps.filter(s=>s.op==="MOUSE_CLICK_AT" && s.actuationStatus==="executed");
      assert.equal(actions.length,clicks,mode);
      assert.equal(trace.items.length,count,mode);
      assert.ok(trace.items.every(i=>i.evidenceStatus==="observed"));
      assert.deepEqual(trace.items.map(i=>i.itemKey),Array.from({length:count},(_,i)=>"https://example.org/"+(i+1)));
      if(mode==="append"){
        assert.deepEqual(trace.items.map(i=>JSON.parse(i.fieldsJson).batch),[1,2,3]);
        assert.ok(actions.every((s,i)=>s.receiptId && s.afterFrameId && trace.items[i].stepIdx<s.stepIdx && s.stepIdx<trace.items[i+1].stepIdx));
      }
    }
  } finally {sb.cleanup();}
});

test("paged web search follows witnessed same-query cursors and stops at risk", {
  skip: !process.env.NN_TEST_PLAYWRIGHT && "requires Playwright and Chrome",
}, () => {
  const sb=makeSandbox("web-pages");
  try {
    installOfflineSearchSdk(sb);
    const github="https://github.com/search?q=spring&type=repositories";
    const repo='<div data-testid="results-list"><h3><a href="/user/first">First</a></h3></div>';
    const next=href=>'<a rel="next" href="'+href+'">Next</a>';
    for(const [url,body,links,expected,status="Achieved"] of [
      [github,repo,next(github+"&p=2"),github+"&p=2"],
      [github,repo,next(github+"&p=2"),github+"&p=2","PausedHuman"],
      [github,repo,["&p=3","&p=2&p=2","&p=2&extra=1"].map(p=>next(github+p)).join("")+
        next("/search?q=other&type=repositories&p=2")+next("/search?q=spring&type=issues&p=2")+
        next("https://example.org/search?q=spring&type=repositories&p=2"),null,"Unachievable"],
      ["https://en.wikipedia.org/w/index.php?search=spring&fulltext=1",
        '<div class="mw-search-results"><div class="mw-search-result-heading"><a href="/wiki/First">First</a></div></div>',
        next("/w/index.php?title=Special:Search&limit=20&offset=20&profile=default&search=spring"),
        "https://en.wikipedia.org/w/index.php?title=Special:Search&limit=20&offset=20&profile=default&search=spring"],
      ["https://www.google.com/search?q=spring",'<div id="search"><a href="https://example.org/first"><h3>First</h3></a></div>',
        '<a id="pnnext" href="/search?q=spring&start=10&ved=private-marker">Next</a>',"https://www.google.com/search?q=spring&start=10"],
      ["https://www.bing.com/search?q=spring",'<ol id="b_results"><li class="b_algo"><h2><a href="https://example.org/first">First</a></h2></li></ol>',
        '<a class="b_widePag" href="/search?q=spring&first=7">2</a><a class="sb_pagN" href="/search?q=spring&FPIG=private-marker&first=7">Next</a>',"https://www.bing.com/search?q=spring&first=7"],
      ["https://www.bing.com/search?q=spring",'<ol id="b_results"><li class="b_algo"><h2><a href="https://example.org/first">First</a></h2></li></ol>',
        '<a class="b_widePag" href="/search?q=spring&first=7">2</a><a class="sb_pagN" href="/search?q=spring&first=2">Next</a>',null,"Unachievable"],
    ]){
      const goal={profileId:"iso-search",goalKind:"web_search",url,followNextPage:true,
        conditions:[{id:"items",kind:"extract_items",targetCount:2}]};
      const run=runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,
        "--driver-path",DRIVER_PATH,"--goal",JSON.stringify(goal)],{HOME:sb.dir,PATH:sb.dir+":"+process.env.PATH,
        NN_BROWSER_BACKEND:"ego-browser",NN_BROWSER_EGO_PROFILES:'{"iso-search":"nn-browser"}',EXPECT_PROFILE:"test",
        FIXTURE:body+links,SECOND:(status==="PausedHuman"?"<p>Verify you are human</p>":"")+
          (url.includes("wikipedia")?'<script>history.replaceState({},"",location.href+"&ns0=1")</script>':"")+
          body.replaceAll("first","second").replaceAll("First","Second")});
      const report=JSON.parse(run.stdout);
      assert.equal(report.status,status,run.stdout.slice(0,260));
      const trace=JSON.parse(runNnBrowser(["trace","--db-path",sb.dbPath,"--run-id",report.runId,"--items"]).stdout);
      assert.deepEqual(trace.items.map(i=>JSON.parse(i.fieldsJson).page),status==="Achieved"?[1,2]:[1]);
      const arrived=url.includes("wikipedia")?expected+"&ns0=1":expected;
      assert.deepEqual((trace.navigation??[]).map(n=>[n.source,n.href,n.arrived]),expected?[[url,expected,arrived]]:[]);
      assert.ok(!JSON.stringify(trace).includes("private-marker"));
    }
  } finally {sb.cleanup();}
});

test("offline web search matches organic title links and rejects other routes", {
  skip: !process.env.NN_TEST_PLAYWRIGHT && "requires Playwright and Chrome",
}, () => {
  const sb=makeSandbox("web-search");
  try {
    installOfflineSearchSdk(sb);
    const run=(url,body,profileId="iso-search",condition={},options={})=>{
      const goal={profileId,url,goalKind:"web_search",conditions:[{id:"results",kind:"extract_items",targetCount:1,...condition}],...options};
      const p=runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,
        "--driver-path",DRIVER_PATH,"--goal",JSON.stringify(goal)],{HOME:sb.dir,PATH:sb.dir+":"+process.env.PATH,
        NN_BROWSER_BACKEND:"ego-browser",NN_BROWSER_EGO_PROFILES:'{"iso-search":"nn-browser","media-default":"Default"}',
        EXPECT_PROFILE:"test",FIXTURE:'<!doctype html><meta charset="utf-8"><p data-item-key="bad">untrusted</p>'+body});
      return JSON.parse(p.stdout);
    };
    const url="https://example.org/doc?id=2";
    const link='<a href="'+url+'#x">Spring<span hidden>Secret</span></a>';
    const google="https://www.google.com/search?q=spring";
    const html='<div id="search"><div id="tads"><a href="https://ads.test"><h3>Ad</h3></a></div><a href="/goto?url='+encodeURIComponent(url)+'&extra=discard"><h3>Spring</h3></a></div>';
    for(const [engine,request,body,key] of [
      ["google",google,html,url],
      ["google",google,'<div id="search"><a href="/goto?url=javascript:alert(1)"><h3>Invalid</h3></a><a href="/goto?url=opaque123&gsessionid=discard"><h3>Spr<em>ing</em></h3></a></div>',"https://www.google.com/goto?url=opaque123"],
      ["bing","https://www.bing.com/search?q=spring",'<ol id="b_results"><li class="b_ad"><h2>Ad</h2></li><li class="b_algo"><h2>'+link+'</h2></li></ol>',url],
      ["baidu","https://www.baidu.com/s?wd=spring",'<div id="content_left"><div class="result c-container"><h3><a href="/link?url=abc">Spring</a></h3></div></div>',"https://www.baidu.com/link?url=abc"],
      ["duckduckgo","https://duckduckgo.com/?q=spring",'<script>history.replaceState({}, "", "?q=spring&ia=web")</script><article data-testid="result"><h2><a data-testid="result-title-a" href="'+url+'">Spring</a></h2></article>',url],
      ["github","https://github.com/search?q=spring&type=repositories",'<main><div data-testid="results-list"><h3><a href="/owner/repo">Spring</a></h3></div></main>',"https://github.com/owner/repo"],
      ["wikipedia","https://en.wikipedia.org/w/index.php?search=spring&fulltext=1",'<script>history.replaceState({}, "", "?search=spring&fulltext=1&ns0=1")</script><ul class="mw-search-results"><li class="mw-search-result"><div class="mw-search-result-heading"><a href="/wiki/Spring">Spring</a></div></li></ul>',"https://en.wikipedia.org/wiki/Spring"],
    ]){
      const report=run(request,body);
      assert.equal(report.status,"Achieved",engine+" "+report.stopReason);
      const {items}=JSON.parse(runNnBrowser(["trace","--db-path",sb.dbPath,"--run-id",report.runId,"--items"]).stdout);
      assert.deepEqual(items.map(i=>JSON.parse(i.fieldsJson)),[{key,label:"Spring",query:"spring",engine,
        snippet:null,snippetStatus:"not_present_in_card",
        linkKind:key.includes("opaque123") || engine==="baidu"?"redirect":"direct"}]);
      assert.equal(items[0].evidenceStatus,"observed");
    }
    for(const request of [google+"&q=other",google.replace(".com/",".com.example.org/"),google+"&extra=1"])
      assert.equal(run(request,html).message,"INVALID_WEB_SEARCH");
    assert.equal(run(google,html,"media-default").message,"INVALID_WEB_SEARCH");
    assert.equal(run(google,html,"iso-search",{required:false}).message,"INVALID_WEB_SEARCH");
    assert.equal(run(google,html,"iso-search",{},{loadMore:true}).message,"INVALID_WEB_SEARCH");
    assert.equal(run("https://duckduckgo.com/?q=spring",html,"iso-search",{},
      {loadMore:true,followNextPage:true}).errorCode,"INVALID_GOAL_SPEC");
    assert.equal(run(google,'<p>Verify you are human</p>'+html).status,"PausedHuman");
    for(const body of ['<script>history.replaceState({},"","/sorry/index")</script>',
      '<script>history.replaceState({},"","/verify")</script><p>Verify you are human</p>']){
      const risk=run(google,body+html);
      assert.equal(risk.status,"PausedHuman");
      assert.equal(risk.extractedItemsCount,0);
    }
    const spaced=run(google,'<div id="search"><a href="'+url+'"><h3><em>Two</em> <em>words</em></h3></a></div>');
    const trace=JSON.parse(runNnBrowser(["trace","--db-path",sb.dbPath,"--run-id",spaced.runId,"--items"]).stdout);
    assert.equal(JSON.parse(trace.items[0].fieldsJson).label,"Two words");
    assert.equal(JSON.parse(trace.items[0].fieldsJson).matchTier,undefined);

    // Loose fallback triggers when strict selector finds 0 items, and enforces relevance floor.
    const looseHit=run(google,'<main><a href="https://spring.io/guides"><h3>Spring Guide</h3></a></main>');
    assert.equal(looseHit.status,"Achieved");
    const looseTrace=JSON.parse(runNnBrowser(["trace","--db-path",sb.dbPath,"--run-id",looseHit.runId,"--items"]).stdout);
    const looseFields=JSON.parse(looseTrace.items[0].fieldsJson);
    assert.equal(looseFields.matchTier,"loose");
    assert.ok(looseFields.relevance>=0.25);

    const looseRejected=run(google,'<main><a href="https://unrelated.example/privacy"><h3>Privacy Policy</h3></a></main>');
    assert.equal(looseRejected.status,"Unachievable");
    assert.equal(looseRejected.extractedItemsCount,0);
    assert.equal(run(google,'<script>history.replaceState({},"","?q=winter")</script>'+html).extractedItemsCount,0);
  } finally {sb.cleanup();}
});

test("offline media search binds visible text to the same card and drops tracking parameters", {
  skip: !process.env.NN_TEST_PLAYWRIGHT && "requires Playwright and Chrome",
}, () => {
  const sb=makeSandbox("media-cards");
  try {
    installOfflineSearchSdk(sb);
    const note="0123456789abcdef01234567";
    const xhs="https://www.xiaohongshu.com/search_result?keyword=spring";
    const weibo="https://s.weibo.com/weibo?q=spring";
    const cards=`<section class="note-item"><a class="cover" href="/search_result/${note}?tracking=discard">Cover</a>
      <span class="title">Spring note<span hidden>Secret</span></span></section>
      <section class="note-item"><a class="cover" href="/search_result/aaaaaaaaaaaaaaaaaaaaaaaa">Other</a></section>`;
    const feed=`<div id="pl_feedlist_index"><div action-type="feed_list_item" mid="123">
      <p class="txt" node-type="feed_list_content">Spring post<span hidden>Secret</span></p>
      <div class="from"><a href="https://weibo.com/1234567890/Abc123456?from=discard">Time</a></div>
      <div class="card-comment"><div class="from"><a href="https://weibo.com/1234567890/Quoted123">Quote</a></div></div>
      </div></div>`;
    for(const [url,body,key,label] of [
      [weibo,feed,"https://weibo.com/1234567890/Abc123456","Spring post"],
      [xhs,`<script>history.replaceState({}, "", "/search_result/?keyword=spring");
        setTimeout(()=>{history.replaceState({}, "", "/search_result?keyword=spring&type=51");
          document.body.insertAdjacentHTML("beforeend",${JSON.stringify(cards)});
          const card=document.querySelector("section");
          card.hidden=true;
          requestAnimationFrame(()=>requestAnimationFrame(()=>card.hidden=false));
        },150)</script>`,
        "https://www.xiaohongshu.com/search_result/"+note,"Spring note"],
      [xhs,"<p>访问异常</p>"+cards,null,null],
      [xhs,`<script>setTimeout(()=>document.body.insertAdjacentHTML("beforeend","<p>访问异常</p>"),150);
        setTimeout(()=>document.body.innerHTML=${JSON.stringify(cards)},700)</script>`,null,null],
    ]){
      const goal={profileId:"media-default",url,conditions:[{id:"results",kind:"extract_items",targetCount:1}]};
      const run=runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,
        "--driver-path",DRIVER_PATH,"--goal",JSON.stringify(goal)],{HOME:sb.dir,PATH:sb.dir+":"+process.env.PATH,
        NN_BROWSER_BACKEND:"ego-browser",NN_BROWSER_EGO_PROFILES:'{"media-default":"Default"}',
        EXPECT_PROFILE:"Default",FIXTURE:'<!doctype html><meta charset="utf-8"><body><p data-item-key="bad">untrusted</p>'+body});
      const report=JSON.parse(run.stdout);
      if(!key){
        assert.equal(report.status,"PausedHuman");
        assert.equal(report.extractedItemsCount,0);
        continue;
      }
      assert.equal(report.status,"Achieved",report.stopReason);
      const replay=runNnBrowser(["trace","--db-path",sb.dbPath,"--run-id",report.runId,"--items"]);
      const {items}=JSON.parse(replay.stdout);
      assert.deepEqual(items.map(i=>JSON.parse(i.fieldsJson)),[{key,label,query:"spring"}]);
      assert.equal(items[0].evidenceStatus,"observed");
    }
    const next=href=>`<div class="m-page2"><div class="page-list"><a class="next" href="${href}">Next</a></div></div>`;
    const second=feed.replace("Abc123456","Def123456").replace("Spring post","Second post");
    const valid=next("/weibo?q=spring&page=2");
    const invalid=next("/weibo?q=winter&page=2")+next("/weibo?q=spring&page=3")+
      next("https://example.invalid/weibo?q=spring&page=2")+next("/weibo?q=spring&page=2&extra=1");
    for(const [enabled,links,pageTwo,status,late] of [
      [true,valid,"<p>访问异常</p>"+second,"Achieved",second],
      [true,valid,second,"Achieved"],[false,valid,second,"Unachievable"],
      [true,invalid,second,"Unachievable"],[true,valid,"<p>访问异常</p>"+second,"PausedHuman"],
    ]){
      const goal={profileId:"media-default",url:weibo,followNextPage:enabled,maxSteps:480,
        conditions:[{id:"results",kind:"extract_items",targetCount:2}]};
      const run=runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,
        "--driver-path",DRIVER_PATH,"--goal",JSON.stringify(goal)],{HOME:sb.dir,PATH:sb.dir+":"+process.env.PATH,
        NN_BROWSER_BACKEND:"ego-browser",NN_BROWSER_EGO_PROFILES:'{"media-default":"Default"}',
        EXPECT_PROFILE:"Default",FIXTURE:'<!doctype html><meta charset="utf-8">'+feed+links,
        SECOND:'<!doctype html><meta charset="utf-8">'+pageTwo,LATE_POST:late});
      const report=JSON.parse(run.stdout);
      assert.equal(report.status,status,report.stopReason);
      const trace=JSON.parse(runNnBrowser(["trace","--db-path",sb.dbPath,"--run-id",report.runId,"--items"]).stdout);
      assert.equal(trace.maxSteps,enabled?480:200);
      const nav=trace.steps.filter(s=>s.op==="BROWSER_NAV_OP");
      assert.equal(nav.length,status==="Unachievable"?0:1);
      assert.equal(trace.items.length,status==="Achieved"?2:1);
      assert.ok(trace.items.every(i=>i.evidenceStatus==="observed"));
      if(late){
        assert.equal(nav[0].actuationStatus,"refused_stale");
        assert.deepEqual(trace.items.map(i=>JSON.parse(i.fieldsJson).page),[1,1]);
      } else if(status==="Achieved"){
        assert.deepEqual(trace.items.map(i=>JSON.parse(i.fieldsJson).page),[1,2]);
        assert.deepEqual(trace.navigation,[{receiptId:nav[0].receiptId,source:weibo,
          href:weibo+"&page=2",arrived:weibo+"&page=2",targetElemKey:nav[0].targetElemKey}]);
      }
    }
  } finally {sb.cleanup();}
});

test("offline Chrome distinguishes painted notices from covered noninteractive text", {
  skip: !process.env.NN_TEST_PLAYWRIGHT && "set NN_TEST_PLAYWRIGHT to an absolute Playwright module path",
}, () => {
  const sb = makeSandbox("risk-chrome");
  try {
    const page = join(sb.dir, "notice.html");
    const url = origin + "/notice.html";
    const preload = join(sb.dir, "local-page.cjs");
    writeFileSync(preload, `
      const {chromium} = require(process.env.NN_TEST_PLAYWRIGHT);
      globalThis.taskSpace = async () => {
        const browser = await chromium.launch({channel:"chrome",headless:true});
        const page = await browser.newPage({offline:true});
        await page.route(${JSON.stringify(url)}, route => route.fulfill({path:${JSON.stringify(page)}}));
        return {page,finish:()=>browser.close()};
      };
    `);
    const split = "<span>访问</span><b>异常</b>";
    for (const [covered, prompt] of [
      [false,"访问异常"], [true,"访问异常"], [false,split],
      [false,'<span style="visibility:hidden">说明</span>' + split],
    ]) {
      writeFileSync(page, '<meta charset="utf-8"><h1>搜索结果</h1>' +
        '<div style="position:absolute;top:150px;pointer-events:none">' + prompt + '</div>' +
        (covered ? '<div style="position:fixed;inset:100px 0 0;background:white"></div>' : ''));
      const goal = {profileId:"iso-risk-chrome",url,
        conditions:[{id:"ready",kind:"reach_text",expectedValue:"搜索结果"}]};
      const result = runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,
        "--goal",JSON.stringify(goal)], {NODE_OPTIONS:'--require="' + preload + '"'});
      assert.equal(result.status, covered ? 0 : 3, result.stderr);
      assert.equal(JSON.parse(result.stdout).stopReason, covered ? "GOAL_ACHIEVED" : "RISK_CONTROL_DETECTED");
    }
    for (const [style, visible] of [["",true],["display:none",false],["top:3000px",false],["top:150px",false]]) {
      writeFileSync(page, '<p style="position:absolute;' + style + '">Opened</p>' +
        '<div style="position:fixed;inset:100px 0 0;background:white"></div>');
      const goal = {profileId:"iso-plain-text",url,maxSteps:1,
        conditions:[{id:"proof",kind:"reach_text",expectedValue:"Opened"}]};
      const result = runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,
        "--goal",JSON.stringify(goal)], {NODE_OPTIONS:'--require="' + preload + '"'});
      assert.equal(result.status, visible ? 0 : 3, result.stderr);
      assert.equal(JSON.parse(result.stdout).goalLedger[0].status, visible ? "satisfied" : "pending");
    }
  } finally { sb.cleanup(); }
});

test("risk takes precedence over success and stops a partly collected run", () => {
  const sb = makeSandbox("risk");
  try {
    const paths = ["--db-path", sb.dbPath, "--model-path", sb.modelPath];
    const run = (label, feed = false) => {
      const url = writeViewportFixture(sb.dir, "risk", {vw: 720, vh: 400, nodes: [
        {id:"first", tag:"article", surfaceKind:"item", itemKey:"first", label:"搜索结果", x:10,y:20,w:300,h:70},
        {id:"notice", tag:"div", label, x:10,y:feed ? 430 : 150,w:340,h:60},
      ]});
      const goal = {profileId:"iso-risk", url, conditions:[feed ?
        {id:"more",kind:"extract_items",targetCount:2} :
        {id:"ready",kind:"reach_text",expectedValue:"搜索结果"}]};
      const result = runNnBrowser(["run", ...paths, "--goal", JSON.stringify(goal)]);
      return JSON.parse(result.stdout);
    };
    for (const label of ["请拖动滑块完成拼图", "访问频次过高，请稍后再试", "请完成安全验证", "访问异常", "验证码"]) {
      const r = run(label);
      assert.equal(r.status, "PausedHuman", label);
      assert.equal(r.stopReason, "RISK_CONTROL_DETECTED");
      assert.deepEqual(r.steps.map(s => s.op), ["PAUSE_NEEDS_HUMAN"]);
      assert.equal(r.observationComplete, false);
    }
    assert.equal(run("新闻报道：如何防范访问异常").status, "Achieved");
    const r = run("操作过于频繁", true);
    assert.equal(r.status, "PausedHuman");
    assert.equal(r.extractedItemsCount, 1);
    assert.deepEqual(r.steps.map(s => s.op), ["EXTRACT_VIEWPORT_BATCH","WHEEL_SCROLL","PAUSE_NEEDS_HUMAN"]);
  } finally { sb.cleanup(); }
});

test("7. payment barrier triggers PAUSE_NEEDS_HUMAN without clicking payment button", () => {
  const sb = makeSandbox("payment-pause");
  try {
    const actionLogPath = join(sb.dir, "pay-actions.jsonl");
    writeFileSync(actionLogPath, "", "utf8");
    const fixtureUrl = writeViewportFixture(sb.dir, "checkout-pay", {
      vw: 1280,
      vh: 800,
      actionLogPath,
      nodes: [
        {
          id: "pay-btn", tag: "button", role: "button", surfaceKind: "payment",
          label: "Pay Now $99", x: 300, y: 340, w: 200, h: 48,
        },
      ],
    });

    const res = runNnBrowser([
      "run", "--run-id", "run-pay-1", "--db-path", sb.dbPath, "--model-path", sb.modelPath,
      "--goal", JSON.stringify({
        profileId: "iso-pay-worker",
        url: fixtureUrl,
        stopBeforePay: true,
        sourceFamily: "train:payment_barrier",
        conditions: [{ id: "r1", kind: "reach_text", expectedValue: "Receipt Paid" }],
      }),
    ]);
    assert.equal(res.status, 3);
    const trace = JSON.parse(res.stdout.trim());
    assert.equal(trace.status, "PausedHuman");
    assert.equal(trace.steps[0].op, "PAUSE_NEEDS_HUMAN");
    assert.equal(readFileSync(actionLogPath, "utf8").trim(), "");
  } finally {
    sb.cleanup();
  }
});

test("8. feature collision verifier & 5-condition flywheel gate: holds on empty verification, rejects collision, promotes valid gain via CAS", () => {
  const sbHold = makeSandbox("flywheel-hold");
  try {
    const fixtureUrl = writeViewportFixture(sbHold.dir, "train-only", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "b1", tag: "button", role: "button", surfaceKind: "control",
          label: "Apply", x: 120, y: 160, w: 140, h: 40,
          onClickEffect: { addTexts: ["Applied"] },
        },
      ],
    });
    const runRes = runNnBrowser([
      "run", "--db-path", sbHold.dbPath, "--model-path", sbHold.modelPath,
      "--goal", JSON.stringify({
        profileId: "iso-flywheel-train",
        url: fixtureUrl,
        sourceFamily: "train:only_family",
        splitBucket: "train",
        conditions: [
          { id: "c1", kind: "click_target", expectedValue: "Apply" },
          { id: "r1", kind: "reach_text", expectedValue: "Applied" },
        ],
      }),
    ]);
    assert.equal(runRes.status, 0);
    spawnSync("sqlite3", [sbHold.dbPath, "DELETE FROM decision_steps WHERE is_anchor = 1;"]);

    const holdTick = runNnBrowser([
      "flywheel", "tick", "--db-path", sbHold.dbPath, "--model-path", sbHold.modelPath, "--no-seed",
    ]);
    assert.equal(holdTick.status, 0, holdTick.stderr);
    const holdReport = JSON.parse(holdTick.stdout.trim());
    assert.equal(holdReport.outcome, "HeldInsufficientEvidence");
    assert.equal(holdReport.verificationGroups, 0);
  } finally {
    sbHold.cleanup();
  }

  const sbPromote = makeSandbox("flywheel-promote");
  try {
    const vfOk = runNnBrowser([
      "verify-features", "--db-path", sbPromote.dbPath, "--model-path", sbPromote.modelPath,
    ]);
    assert.equal(vfOk.status, 0);
    assert.equal(JSON.parse(vfOk.stdout.trim()).collisionCount, 0);

    rmSync(sbPromote.modelPath, { force: true });
    const seedFlags=["--db-path",sbPromote.dbPath,"--model-path",sbPromote.modelPath];
    const seed=JSON.parse(runNnBrowser(["flywheel","tick",...seedFlags,"--promote-local"]).stdout);
    assert.equal(seed.outcome,"HeldInsufficientEvidence");
    const url=writeViewportFixture(sbPromote.dir,"competitive",{nodes:[
      {tag:"button",label:"View",x:70,y:80,w:160,h:42,onClickEffect:{addTexts:["Viewed"]}},
      {tag:"button",label:"Expand",x:70,y:180,w:160,h:42,onClickEffect:{addTexts:["Expanded"]}}
    ]});
    const probe=runNnBrowser(["run","--db-path",sbPromote.dbPath,"--model-path",BOOTSTRAP_MODEL,
      "--goal",JSON.stringify({url,profileId:"iso-test",sourceFamily:"verif:dual-controls",conditions:[
        {id:"view",kind:"click_target",expectedValue:"View"},
        {id:"expand",kind:"click_target",expectedValue:"Expand"}]})]);
    assert.equal(probe.status,0,probe.stdout);
    assert.ok(JSON.parse(probe.stdout).steps.some(s=>s.legalCount>1 && s.goalProgress));
    const hold=JSON.parse(runNnBrowser(["flywheel","tick",...seedFlags,"--promote-local"]).stdout);
    assert.equal(hold.outcome,"RetainedConflict");
    assert.match(hold.reason,/RETAINED_NO_VERIFICATION_GAIN/);
    assert.ok(hold.candVerifAcc>hold.priorVerifAcc);
    assert.equal(hold.competitiveVerificationGroups,1);
    const scrollUrl=writeViewportFixture(sbPromote.dir,"scroll-or-click",{nodes:[
      {tag:"button",label:"Details",x:70,y:80,w:160,h:42,onClickEffect:{addTexts:["Viewed"]}},
      {tag:"p",label:"Footer",x:70,y:1380,w:160,h:42}
    ]});
    const scrollProbe=runNnBrowser(["run","--db-path",sbPromote.dbPath,"--model-path",BOOTSTRAP_MODEL,
      "--goal",JSON.stringify({url:scrollUrl,profileId:"iso-test",sourceFamily:"verif:scroll-or-click",
        conditions:[{id:"view",kind:"click_target",expectedValue:"Details"}]})]);
    assert.equal(scrollProbe.status,0,scrollProbe.stdout);
    assert.ok(JSON.parse(scrollProbe.stdout).steps.some(s=>s.legalCount>1 && s.goalProgress));
    const pkg = join(sbPromote.dir,"policy.package.json");
    const prior = readFileSync(sbPromote.modelPath);
    mkdirSync(pkg);
    const blocked = runNnBrowser(["flywheel","tick",...seedFlags,"--promote-local"]);
    assert.equal(blocked.status,1,blocked.stdout);
    assert.match(blocked.stderr,/package.json/);
    assert.deepEqual(readFileSync(sbPromote.modelPath),prior);
    rmSync(pkg,{recursive:true});
    const adoptTick = runNnBrowser([
      "flywheel", "tick", "--db-path", sbPromote.dbPath, "--model-path", sbPromote.modelPath, "--promote-local",
    ]);
    assert.equal(adoptTick.status, 0, adoptTick.stderr);
    const adoptReport = JSON.parse(adoptTick.stdout.trim());
    assert.equal(adoptReport.outcome, "Adopted",adoptTick.stdout);
    assert.equal(adoptReport.reloadParityOk, true);
    assert.equal(adoptReport.casOk, true);
    assert.ok(adoptReport.candVerifAcc > adoptReport.priorVerifAcc);
    assert.notEqual(adoptReport.priorDigest, adoptReport.candidateDigest);
    const local = join(sbPromote.dir,"models/nn-browser-policy");
    mkdirSync(dirname(local));
    copyFileSync(sbPromote.modelPath,local+".nnbin");
    copyFileSync(pkg,local+".package.json");
    const status = () => runNnBrowser(["flywheel","status"],{NN_NODE_HOME:sbPromote.dir,NN_BROWSER_HOME:sbPromote.dir});
    const loaded = JSON.parse(status().stdout);
    assert.equal(loaded.modelSource,"local_flywheel");
    assert.equal(loaded.modelDigest.slice(0,24),adoptReport.candidateDigest);
    const changed = readFileSync(local+".nnbin");
    changed[changed.length-8] ^= 1;
    writeFileSync(local+".nnbin",changed);
    assert.equal(status().status,1);

    spawnSync("sqlite3", [
      sbPromote.dbPath,
      `INSERT INTO decision_steps (
        run_id, step_idx, frame_id, source_family, split_bucket, is_anchor,
        bound_model_digest, chosen_idx, chosen_op, chosen_elem_key,
        candidates_json, gold_idx, label_status, label_reason
      )
      SELECT run_id, 99, frame_id, 'train:injected_collision', 'train', 0,
             bound_model_digest, CASE WHEN gold_idx = 0 THEN 1 ELSE 0 END, 'STOP_UNACHIEVABLE', '',
             candidates_json, CASE WHEN gold_idx = 0 THEN 1 ELSE 0 END, 'labeled', 'injected_conflict'
      FROM decision_steps WHERE is_anchor = 1 LIMIT 1;`,
    ]);

    const vfFail = runNnBrowser([
      "verify-features", "--db-path", sbPromote.dbPath, "--model-path", sbPromote.modelPath, "--no-seed",
    ]);
    assert.equal(vfFail.status, 2);

    const rejectTick = runNnBrowser([
      "flywheel", "tick", "--db-path", sbPromote.dbPath, "--model-path", sbPromote.modelPath, "--promote-local",
    ]);
    assert.equal(rejectTick.status, 0);
    const rejectReport = JSON.parse(rejectTick.stdout.trim());
    assert.equal(rejectReport.outcome, "RetainedConflict");
    assert.ok(rejectReport.collisionCount >= 1);

    const conflictsRes = runNnBrowser(["flywheel", "conflicts", "--db-path", sbPromote.dbPath]);
    assert.ok(JSON.parse(conflictsRes.stdout.trim()).conflicts.length >= 1);
  } finally {
    sbPromote.cleanup();
  }
});

test("empty foreground requests new evidence and never labels absence",()=>{
  const sb=makeSandbox("empty");
  try {
    const driver=join(sb.dir,"driver.mjs");
    writeFileSync(driver,`
      import {createInterface} from "node:readline";
      for await(const line of createInterface({input:process.stdin})){
        const {cmd,watchMs}=JSON.parse(line);
        const frame={vw:900,vh:924,docEpoch:1,frameRev:watchMs?2:1,elements:[],
          visibleTexts:watchMs && process.env.APPEARS==="1"?["Ready"]:[]};
        console.log(JSON.stringify({ok:true,frame}));
        if(cmd==="CLOSE") break;
      }`);
    for(const appears of ["0","1"]){
      const goal={profileId:"iso-test",url:"https://example.invalid/",maxSteps:3,
        conditions:[{id:"ready",kind:"reach_text",expectedValue:"Ready",required:true}]};
      const result=runNnBrowser(["run","--driver-path",driver,"--model-path",sb.modelPath,
        "--db-path",sb.dbPath,"--goal",JSON.stringify(goal)],{APPEARS:appears});
      const run=JSON.parse(result.stdout);
      const trace=JSON.parse(runNnBrowser(["trace","--db-path",sb.dbPath,"--run-id",run.runId]).stdout);
      if(appears==="0"){
        assert.equal(trace.observationFailure?.errorCode,"EMPTY_VIEWPORT");
        assert.equal(trace.observationComplete,false);
        assert.deepEqual(trace.steps,[]);
      }else assert.equal(trace.status,"Achieved");
      assert.equal(trace.frames[0].elementCount,0);
    }
  }finally{sb.cleanup()}
});

test("a requested modal is evidence, cancel cannot replace the named click",()=>{
  const sb=makeSandbox("modal-proof");
  try{
    for(const kind of ["observe","unrelated","click","duplicate"]){
      const url=writeViewportFixture(sb.dir,kind,{vw:900,vh:600,
        visibleTexts:kind==="unrelated"?["Review details"]:[],
        nodes:[
          {id:"modal",tag:"dialog",isModalBackdrop:true,inModal:true,x:0,y:0,w:900,h:600,z:50},
          {id:"preview",tag:"button",role:"button",surfaceKind:"control",inModal:true,
            label:kind==="unrelated"?"Other":"Review details",x:100,y:120,w:160,h:40,z:60,
            onClickEffect:{closeModal:true,addTexts:["Preview opened"]}},
          {id:"cancel",tag:"button",role:"button",surfaceKind:"dismiss",inModal:true,
            label:kind==="duplicate"?"Review details":kind==="click"?"Cancel Review details":"Cancel",x:400,y:120,w:160,h:40,z:60}
        ]});
      const goal={url,profileId:"iso-test",conditions:[{id:"target",required:true,
        kind:["click","duplicate"].includes(kind)?"click_target":"reach_text",expectedValue:"Review details"}]};
      const run=runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,"--goal",JSON.stringify(goal)]);
      const trace=JSON.parse(run.stdout);
      assert.equal(trace.status,["unrelated","duplicate"].includes(kind)?"Unachievable":"Achieved",run.stdout);
      if(kind==="click") assert.equal(trace.steps[0].targetElemKey,"el-2");
      else assert.equal(trace.steps.length,1);
    }
  }finally{sb.cleanup()}
});

test("physical changes without progress and old self-labels cannot train or promote",()=>{
  const sb=makeSandbox("supervision");
  try {
    const url=writeViewportFixture(sb.dir,"promo",{nodes:[
      {tag:"dialog",isModalBackdrop:true,inModal:true,x:0,y:0,w:900,h:600,z:50},
      {tag:"button",surfaceKind:"dismiss",inModal:true,label:"Cancel",x:80,y:80,w:160,h:42,z:60},
      {tag:"button",label:"Other",x:80,y:180,w:160,h:42,z:1}
    ]});
    const flags=["--db-path",sb.dbPath,"--model-path",sb.modelPath];
    const run=runNnBrowser(["run",...flags,"--goal",JSON.stringify({profileId:"iso-test",url,
      conditions:[{id:"open",kind:"click_target",expectedValue:"Open preview"}]})]);
    const trace=JSON.parse(run.stdout);
    assert.equal(trace.steps[0].popupDelta,-1);
    assert.equal(trace.steps[0].labelStatus,"incomplete");
    assert.equal(trace.steps[0].goalProgress,false);
    assert.equal(trace.steps.at(-1).labelStatus,"incomplete");
    const sql=query=>{
      const p=spawnSync("sqlite3",[sb.dbPath,query],{encoding:"utf8"});
      assert.equal(p.status,0,p.stderr);
      return p.stdout.trim();
    };
    sql("UPDATE decision_steps SET gold_idx=chosen_idx,label_status='labeled',label_reason='causal_delta_confirmed' WHERE is_anchor=0");
    const tick=JSON.parse(runNnBrowser(["flywheel","tick",...flags,"--promote-local"]).stdout);
    assert.equal(tick.outcome,"HeldInsufficientEvidence");
    assert.equal(tick.competitiveVerificationGroups,0);
    assert.equal(sql("SELECT COUNT(*) FROM cycle_members WHERE is_anchor=0"),"0");
    assert.ok(Number(sql("SELECT COUNT(*) FROM cycle_members"))>0);
    assert.equal(sql("SELECT COUNT(*) FROM decision_steps WHERE label_reason='causal_delta_confirmed'"),"2");
  }finally{sb.cleanup()}
});

test("only visible text can witness a requested dialog",{skip:!process.env.NN_TEST_PLAYWRIGHT},()=>{
  const sb=makeSandbox("visible-dialog");
  try{
    for(const visible of [false,true]){
      const path=join(sb.dir,"dialog.html");
      writeFileSync(path,`<dialog open><button aria-label="Review details">?</button>${visible?"<p>Review details</p>":""}</dialog>`);
      const result=runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,"--goal",
        JSON.stringify({url:fixtureUrl(path),profileId:"iso-test",conditions:[
          {id:"notice",kind:"reach_text",expectedValue:"Review details"}]})],
        {NN_BROWSER_PLAYWRIGHT:process.env.NN_TEST_PLAYWRIGHT});
      const trace=JSON.parse(result.stdout);
      assert.equal(trace.status,visible?"Achieved":"Unachievable",result.stdout);
      assert.equal(trace.steps.length,1);
    }
  }finally{sb.cleanup()}
});

test("each modal condition needs painted text and duplicate actions block Enter",{
  skip:!process.env.NN_TEST_PLAYWRIGHT
},()=>{
  const sb=makeSandbox("dialog-proof");
  try{
    const cases=[
      ['<p style="white-space:pre;overflow:hidden;line-height:22px;height:22px">Notice\nApproved</p>',["Approved"]],
      ['<p>Notice</p><button aria-label="Approved">?</button>',["Notice","Approved"]],
      ['<form><input autofocus><button>Cancel</button><button>Confirm</button><button>Confirm</button></form>',[]]
    ];
    for(const [markup,texts] of cases){
      const path=join(sb.dir,"dialog.html");
      writeFileSync(path,`<dialog open>${markup}</dialog>`);
      const conditions=texts.length?texts.map((expectedValue,i)=>({id:"text"+i,kind:"reach_text",expectedValue})):
        [{id:"target",kind:"click_target",expectedValue:"Confirm"}];
      const result=runNnBrowser(["run","--db-path",sb.dbPath,"--model-path",sb.modelPath,
        "--goal",JSON.stringify({url:fixtureUrl(path),profileId:"iso-test",submitOnEnter:true,conditions})],
        {NN_BROWSER_PLAYWRIGHT:process.env.NN_TEST_PLAYWRIGHT});
      const trace=JSON.parse(result.stdout);
      assert.equal(trace.status,"Unachievable",result.stdout);
      assert.equal(trace.goalLedger.at(-1).status,"pending");
      assert.deepEqual(trace.steps.map(s=>s.op),["STOP_UNACHIEVABLE"]);
    }
  }finally{sb.cleanup()}
});

test("browser ranking rejects non-finite scores even with a valid policy header", () => {
  const sb = makeSandbox("rank-overflow");
  try {
    const bytes = readFileSync(sb.modelPath);
    for (const offset of [1,65,129]) bytes.writeDoubleLE(Number.MAX_VALUE, bytes.length-offset*8);
    writeFileSync(sb.modelPath, bytes);
    const result = runNnBrowser(["behavior-report","--model-path",sb.modelPath]);
    assert.equal(result.status,2);
    assert.match(result.stderr,/NON_FINITE_MODEL_SCORE/);
  } finally { sb.cleanup(); }
});

test("browser supervision binds the chosen candidate to the witnessed element", () => {
  const sb = makeSandbox("bind-supervision");
  try {
    const url = writeViewportFixture(sb.dir,"target",{vw:720,vh:400,nodes:[
      {id:"button",tag:"button",role:"button",surfaceKind:"control",label:"Read",x:30,y:50,w:150,h:44,
        onClickEffect:{addTexts:["Opened"]}},
    ]});
    const paths = ["--db-path",sb.dbPath,"--model-path",sb.modelPath];
    const result = runNnBrowser(["run",...paths,"--goal",JSON.stringify({profileId:"iso-bind",url,
      conditions:[{id:"click",kind:"click_target",expectedValue:"Read"},
        {id:"proof",kind:"reach_text",expectedValue:"Opened"}]})]);
    assert.equal(result.status,0,result.stderr || result.stdout);
    const sql = query => {
      const r = spawnSync("sqlite3",[sb.dbPath,query],{encoding:"utf8"});
      assert.equal(r.status,0,r.stderr);
      return r.stdout.trim();
    };
    const selected = "is_anchor=0 AND chosen_op='MOUSE_CLICK_AT'";
    const status = "SELECT label_status FROM decision_steps WHERE " + selected;
    assert.equal(sql(status),"labeled");
    sql("UPDATE decision_steps SET candidates_json=" +
      "json_set(candidates_json,'$['||chosen_idx||'].elem','different-element') WHERE " + selected);
    const tick = runNnBrowser(["flywheel","tick",...paths]);
    assert.equal(tick.status,0,tick.stderr || tick.stdout);
    assert.equal(sql("SELECT COUNT(*) FROM cycle_members JOIN decision_steps USING(decision_id) WHERE decision_steps.is_anchor=0 AND chosen_op='MOUSE_CLICK_AT'"),"0");
    sql("UPDATE decision_steps SET label_status='unlabeled',gold_idx=-1 WHERE " + selected);
    const label = runNnBrowser(["flywheel","label",...paths]);
    assert.equal(label.status,0,label.stderr);
    assert.equal(sql(status),"incomplete");
    assert.equal(sql("SELECT gold_idx FROM decision_steps WHERE "+selected),"-1");
  } finally { sb.cleanup(); }
});
