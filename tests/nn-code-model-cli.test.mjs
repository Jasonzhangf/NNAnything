import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { modelSearchCompletion } from "../application/cli-runner/model-command-search.mjs";
import { createXavierTensors } from "../dist/training/unified-forward.js";
import { defaultThresholds } from "../dist/training/unified-encoder.js";
import {
  createUnifiedModelPackage, NAMED_DECLARATION_ENCODER_VERSION, NAMED_DECLARATION_MODEL_ID,
  NAMED_REEXPORT_ENCODER_VERSION, NAMED_REEXPORT_MODEL_ID,
} from "../dist/training/unified-model-package.js";

const binary = process.env.NN_CODE_TEST_BINARY
  ?? fileURLToPath(new URL("../dist/bin/nn-code", import.meta.url));
const relationPackage = process.env.NN_CODE_TEST_TSJS_PACKAGE;
const referencePackage = process.env.NN_CODE_TEST_TSJS_REFERENCES_PACKAGE;
const searchPackage = process.env.NN_CODE_TEST_SEARCH_PACKAGE;

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), "nn-model-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    const path = join(root, file);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, content);
  }
  return root;
}

function cli(root, ...args) {
  const run = spawnSync(binary, [...args, "--repo", root, "--no-log"], { encoding: "utf8" });
  assert.ifError(run.error);
  return { exit: run.status, body: JSON.parse(run.stdout) };
}

function assertSearchDecision(body, terminalAction) {
  const { backend, steps } = body.trace;
  if (backend === "cli.literal-search.unified-64") {
    assert.equal(steps[0].stage, "pre");
    assert.equal(steps[0].selectedAction, "SEARCH_RG");
    assert.equal(steps.at(-1).stage, "post");
    assert.equal(steps.at(-1).selectedAction, terminalAction);
    assert.equal(body.terminalAction, terminalAction);
    return;
  }
  assert.equal(backend, "cli.hybrid-search");
  assert.equal(steps[0].A.predictedLabel, "SEARCH_LITERAL");
}

test("JS calls confirm an exact local edge with an isolated sibling diagnostic", {
  skip: !relationPackage && "requires a saved TS/JS relation model package",
}, async t => {
  const target = 'function makeUrl() { return "/"; }';
  const call = "export function entry() { return makeUrl(); }";
  const unrelated = "export function platform() { return wx.getSystemInfoSync(); }";
  const compilerOptions = { checkJs: true, allowJs: true, noEmit: true, types: [],
    target: "ES2020", module: "ESNext", moduleResolution: "bundler" };
  const root = await fixture(t, {
    "package.json": JSON.stringify({ type: "module" }),
    "jsconfig.json": JSON.stringify({ compilerOptions }),
    "entry.js": [target, call, unrelated, ""].join("\n"),
  });
  const args = ["calls", "--language", "js", "--scope", "entry.js", "--scope", "package.json",
    "--scope", "jsconfig.json", "--entry-file", "entry.js", "--entry-symbol", "entry", "--max-depth", "1",
    "--result-mode", "all", "--model-package", relationPackage, "--full"];
  const query = () => cli(root, ...args);
  const confirmationOf = body => body.result.report.evidence.find(evidence => evidence.payload.confirmation)?.payload.confirmation;
  const result = query();
  assert.equal(result.exit, 0, JSON.stringify({ status: result.body.status, gaps: result.body.gaps,
    selections: result.body.trace.selections.map(selection => selection.candidateRef) }));
  assert.equal(result.body.edges.length, 1);
  assert.equal(result.body.edges[0].calleeDeclarationRef, "decl:entry.js#top:makeUrl");
  assert.ok(result.body.trace.selections.some(selection => selection.candidateRef === "c:judge:true"));
  const confirmation = confirmationOf(result.body);
  assert.deepEqual([confirmation.source.line, confirmation.source.col], [2, 34]);
  assert.deepEqual([confirmation.target.line, confirmation.target.col], [1, 10]);
  const isolated = confirmation.reads.find(read => read.file === "entry.js").isolatedLocalBinding;
  assert.deepEqual(isolated.symbolDeclaration, isolated.signatureDeclaration);
  assert.deepEqual([isolated.symbolDeclaration.file, isolated.symbolDeclaration.line, isolated.symbolDeclaration.col],
    ["entry.js", 1, 1]);
  assert.deepEqual(isolated.diagnostics.map(({ file, line, col, endLine, endCol, related }) =>
    [file, line, col, endLine, endCol, related]), [["entry.js", 3, 37, 3, 39, []]]);

  const preload = join(root, "observe-change.cjs");
  await writeFile(preload, `
    const fs = require("node:fs");
    const path = require("node:path");
    const entry = path.join(fs.realpathSync(__dirname), "entry.js");
    const read = fs.readFileSync;
    let changed = false;
    fs.readFileSync = function (file, ...options) {
      if (!changed && file === entry) {
        changed = true;
        fs.appendFileSync(entry, "// changed after model observation\\n");
      }
      return read.call(this, file, ...options);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const mutated = spawnSync(binary, [...args, "--repo", root, "--no-log"], {
    encoding: "utf8", env: { ...process.env, NODE_OPTIONS: `--require=${JSON.stringify(preload)}` },
  });
  assert.ifError(mutated.error);
  const changed = JSON.parse(mutated.stdout);
  assert.equal(mutated.status, 2);
  assert.deepEqual(changed.edges, []);
  const changedConfirmation = confirmationOf(changed);
  assert.equal(changedConfirmation.reason, "observed_caller_source_changed");
  assert.ok(changedConfirmation.reads.some(read => read.isolatedLocalBinding !== undefined));

  await writeFile(join(root, "entry.js"),
    [target, "export function entry() { new Map(); return makeUrl(); }", unrelated, ""].join("\n"));
  const partial = query();
  assert.equal(partial.exit, 2);
  assert.deepEqual(partial.body.edges.map(edge => edge.calleeDeclarationRef), ["decl:entry.js#top:makeUrl"]);
  assert.ok(partial.body.gaps.some(gap => gap.kind === "unsupported"));

  for (const [source, expectation, expectsScoring] of [
    [[target, "export function entry() { wx.getSystemInfoSync(); return makeUrl(); }"], "caller diagnostic"],
    [[target, call, "export function platform() { makeUrl = wx.getSystemInfoSync; }"], "sibling rebinding"],
    [[target, "export function entry(makeUrl) { return makeUrl(); }", unrelated], "parameter shadowing"],
    [["function otherUrl() { return '/'; }", call, unrelated], "unbound target"],
    [["/** @param {string} path */", "function makeUrl(path) { return path; }",
      "export function entry() { return makeUrl(platform()); }", unrelated], "diagnostic affects the argument type"],
    [["/** @param {{platform: () => string}} arg */", "function makeUrl(arg) { return arg.platform; }",
      "export function entry() { return makeUrl({platform}); }", unrelated], "shorthand argument depends on the diagnostic", true],
    [["/** @param {{platform: () => string}} arg */", "function makeUrl(arg) { return arg.platform; }",
      "export function entry() { return makeUrl({platform: platform}); }", unrelated], "explicit argument depends on the diagnostic", true],
    [[target, call, "export function platform( { return wx.getSystemInfoSync(); }"], "malformed source"],
  ]) {
    await writeFile(join(root, "entry.js"), [...source, ""].join("\n"));
    const rejected = query();
    assert.equal(rejected.exit, 2, expectation);
    assert.deepEqual(rejected.body.edges, [], expectation);
    if (expectsScoring) {
      assert.ok(rejected.body.trace.selections.some(selection => selection.candidateRef === "c:judge:true"));
      assert.match(JSON.stringify(rejected.body), /Cannot find name 'wx'/);
    }
  }
  await writeFile(join(root, "entry.js"), [target, call, unrelated, ""].join("\n"));
  await writeFile(join(root, "jsconfig.json"), JSON.stringify({
    compilerOptions: { ...compilerOptions, types: ["nn-code-missing-fixture"] },
  }));
  const missingTypes = query();
  assert.equal(missingTypes.exit, 2);
  assert.deepEqual(missingTypes.body.edges, []);
  assert.match(JSON.stringify(missingTypes.body), /Cannot find type definition file/);
});

test("TS calls verify a scoped workspace package export in one compiler project", {
  skip: !relationPackage && "requires a saved TS/JS relation model package",
}, async t => {
  const entry = "src/entry.ts";
  const config = "tsconfig.json";
  const manifest = "packages/shared/package.json";
  const target = "packages/shared/src/traversal.ts";
  const compilerOptions = { target: "ES2020", module: "ESNext", moduleResolution: "bundler", types: [] };
  const compilerConfig = JSON.stringify({ compilerOptions });
  const packageConfig = JSON.stringify({ name: "@workspace/shared", exports: { "./traversal": "./src/traversal.ts" } });
  const template = module => `import { leaf } from "${module}";\nexport function entry() { return leaf(); }\n`;
  const root = await fixture(t, {
    [entry]: template("@workspace/shared/traversal"),
    [target]: "export function leaf() { return 7; }\n",
    [manifest]: packageConfig,
    [config]: compilerConfig,
  });
  const moduleLink = join(root, "node_modules/@workspace/shared");
  await mkdir(join(moduleLink, ".."), { recursive: true });
  await symlink("../../packages/shared", moduleLink);
  const normalScopes = [entry, config, manifest, target];
  const args = scopes => ["calls", "--language", "ts",
    ...scopes.flatMap(file => ["--scope", file]), "--entry-file", entry, "--entry-symbol", "entry",
    "--max-depth", "1", "--result-mode", "all", "--model-package", relationPackage, "--full"];
  const query = (scopes = normalScopes) => cli(root, ...args(scopes));
  const queryWithPreload = (preload, env = {}) => {
    const run = spawnSync(binary, [...args(normalScopes), "--repo", root, "--no-log"], {
      encoding: "utf8", env: { ...process.env, ...env, NODE_OPTIONS: `--require=${JSON.stringify(preload)}` },
    });
    assert.ifError(run.error);
    return { exit: run.status, body: JSON.parse(run.stdout) };
  };
  const result = query();
  assert.equal(result.exit, 0, JSON.stringify({ status: result.body.status, gaps: result.body.gaps,
    observations: result.body.trace.observations, selections: result.body.trace.selections }));
  assert.deepEqual(result.body.edges.map(edge => edge.calleeDeclarationRef), [`decl:${target}#top:leaf`]);
  assert.ok(result.body.trace.selections.some(step => step.candidateRef === "c:judge:true"));
  const observed = result.body.trace.observations.find(item => item.kind === "workspace_export");
  assert.deepEqual([observed.link, observed.manifest, observed.config], ["node_modules/@workspace/shared", manifest, config]);
  const confirmation = result.body.result.report.evidence.find(item => item.payload.confirmation)?.payload.confirmation;
  assert.equal(confirmation.directImport.moduleSpecifier, "@workspace/shared/traversal");
  assert.equal(confirmation.directImport.moduleFile, target);
  assert.deepEqual([confirmation.target.file, confirmation.target.line, confirmation.target.col], [target, 1, 17]);

  const assertUnknown = (result, condition) => {
    assert.equal(result.exit, 2, condition);
    assert.deepEqual(result.body.edges, [], condition);
    assert.deepEqual(result.body.trace.selections, [], condition);
  };
  assertUnknown(query([entry, config, manifest]), "physical source absent from scope");
  assertUnknown(query([entry, config, target]), "physical metadata absent from scope");

  const nearer = join(root, "src/node_modules/@workspace/shared");
  await mkdir(join(nearer, ".."), { recursive: true });
  await symlink("../../../packages/shared", nearer);
  assertUnknown(query(), "competing nearer package link");
  await rm(nearer);

  const outside = await fixture(t, {
    "package.json": packageConfig,
    "src/traversal.ts": "export function leaf() { return 999; }\n",
    "entry.ts": "// outside caller sentinel\n",
  });
  await rm(moduleLink);
  await symlink(outside, moduleLink);
  const watchOutside = join(root, "watch-outside.cjs");
  const readMarker = join(root, "outside-read");
  await writeFile(watchOutside, `
    const fs = require("node:fs");
    const path = require("node:path");
    const outside = fs.realpathSync(${JSON.stringify(outside)});
    function check(file) {
      if (typeof file !== "string") return;
      let physical;
      try { physical = fs.realpathSync(file); } catch { return; }
      if (physical.startsWith(outside + path.sep)) fs.appendFileSync(${JSON.stringify(readMarker)}, "read\\n");
    }
    for (const name of ["readFileSync", "createReadStream"]) {
      const read = fs[name];
      fs[name] = function (file, ...options) {
        check(file);
        return read.call(this, file, ...options);
      };
    }
    const read = fs.promises.readFile;
    fs.promises.readFile = function (file, ...options) {
      check(file);
      return read.call(this, file, ...options);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  assertUnknown(queryWithPreload(watchOutside), "package link outside the repository");
  await assert.rejects(access(readMarker), { code: "ENOENT" });
  await rm(moduleLink);
  await symlink("../../packages/shared", moduleLink);

  const redirect = join(root, "redirect-physical-package.cjs");
  await writeFile(redirect, `
    const fs = require("node:fs");
    const path = require("node:path");
    const child = require("node:child_process");
    const spawn = child.spawnSync;
    const workspace = fs.realpathSync(__dirname);
    const folder = path.join(workspace, "packages/shared");
    let changed = false;
    child.spawnSync = function (command, argv, ...options) {
      if (!changed && argv?.[0] === "__read_confined_source" && argv[2] === ${JSON.stringify(manifest)}) {
        changed = true;
        fs.renameSync(folder, folder + "-before-redirect");
        fs.symlinkSync(${JSON.stringify(outside)}, folder);
        fs.appendFileSync(path.join(workspace, "redirected"), "yes");
        const result = spawn.call(this, command, argv, ...options);
        if (result.stdout?.length) fs.appendFileSync(${JSON.stringify(readMarker)}, "read\\n");
        return result;
      }
      return spawn.call(this, command, argv, ...options);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  assertUnknown(queryWithPreload(redirect), "physical directory redirected just before opening the manifest");
  await access(join(root, "redirected"));
  await assert.rejects(access(readMarker), { code: "ENOENT" });
  await rm(join(root, "packages/shared"));
  await rename(join(root, "packages/shared-before-redirect"), join(root, "packages/shared"));

  const otherConfig = "packages/shared/tsconfig.json";
  await writeFile(join(root, otherConfig), compilerConfig);
  assertUnknown(query([entry, config, manifest, target, otherConfig]), "target belongs to a different compiler project");
  await rm(join(root, otherConfig));

  const otherTarget = "packages/shared/src/other.ts";
  await writeFile(join(root, otherTarget), "export function leaf() { return 99; }\n");
  await writeFile(join(root, config), JSON.stringify({ compilerOptions: {
    ...compilerOptions, baseUrl: ".", paths: { "@workspace/shared/traversal": [otherTarget] },
  } }));
  assertUnknown(query([...normalScopes, otherTarget]), "compiler override differs from the package export");
  assertUnknown(query(), "the compiler override target is outside the authorized scopes");
  await writeFile(join(root, config), JSON.stringify({ compilerOptions: {
    ...compilerOptions, types: ["nn-code-missing-workspace-type-library"],
  } }));
  const missingTypes = query();
  assert.equal(missingTypes.exit, 2);
  assert.deepEqual(missingTypes.body.edges, []);
  assert.ok(missingTypes.body.trace.selections.some(step => step.candidateRef === "c:judge:true"));
  assert.match(JSON.stringify(missingTypes.body), /Cannot find type definition file/);
  await writeFile(join(root, config), compilerConfig);

  const preload = join(root, "change-package.cjs");
  await writeFile(preload, `
    const fs = require("node:fs");
    const path = require("node:path");
    const child = require("node:child_process");
    const manifest = path.join(fs.realpathSync(__dirname), ${JSON.stringify(manifest)});
    const read = child.spawnSync;
    let changed = false;
    child.spawnSync = function (command, argv, ...options) {
      const value = read.call(this, command, argv, ...options);
      if (!changed && argv?.[0] === "__read_confined_source" && argv[2] === ${JSON.stringify(manifest)} && value.status === 0) {
        changed = true;
        fs.appendFileSync(manifest, "\\n");
      }
      return value;
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const late = queryWithPreload(preload);
  assert.equal(late.exit, 2);
  assert.deepEqual(late.body.edges, []);
  assert.ok(late.body.trace.selections.some(step => step.candidateRef === "c:judge:true"));
  assert.match(JSON.stringify(late.body), /compiler configuration changed during traversal/);
  await writeFile(join(root, manifest), packageConfig);

  const afterConfirmation = join(root, "change-before-final-read.cjs");
  await writeFile(afterConfirmation, `
    const fs = require("node:fs");
    const path = require("node:path");
    const child = require("node:child_process");
    const workspace = fs.realpathSync(__dirname);
    const manifest = path.join(workspace, ${JSON.stringify(manifest)});
    const spawn = child.spawnSync;
    let sourceReads = 0;
    child.spawnSync = function (command, argv, ...options) {
      if (argv?.[0] === "__read_confined_source" && argv[2] === ${JSON.stringify(entry)} && ++sourceReads === 4) {
        if (process.env.NN_CODE_TEST_REDIRECT_CALLER) {
          const sourceDir = path.join(workspace, "src");
          fs.renameSync(sourceDir, sourceDir + "-before-redirect");
          fs.symlinkSync(${JSON.stringify(outside)}, sourceDir);
          fs.appendFileSync(path.join(workspace, "caller-redirected"), "yes");
          const result = spawn.call(this, command, argv, ...options);
          if (result.stdout?.length) fs.appendFileSync(${JSON.stringify(readMarker)}, "read\\n");
          return result;
        }
        fs.appendFileSync(manifest, "\\n");
      }
      return spawn.call(this, command, argv, ...options);
    };
    require("node:module").syncBuiltinESMExports();
  `);
  const stale = queryWithPreload(afterConfirmation);
  assert.equal(stale.exit, 2);
  assert.deepEqual(stale.body.edges, []);
  assert.ok(stale.body.result.report.evidence.some(item => item.payload.confirmation?.reason === null));
  assert.ok(stale.body.gaps.some(gap => gap.reason?.includes("compiler configuration changed")));
  await writeFile(join(root, manifest), packageConfig);

  const redirectedCaller = queryWithPreload(afterConfirmation, { NN_CODE_TEST_REDIRECT_CALLER: "1" });
  assert.equal(redirectedCaller.exit, 2);
  assert.deepEqual(redirectedCaller.body.edges, []);
  assert.ok(redirectedCaller.body.result.report.evidence.some(item => item.payload.confirmation?.reason === null));
  assert.ok(redirectedCaller.body.gaps.some(gap => gap.reason?.includes("confined source read failed")));
  await access(join(root, "caller-redirected"));
  await assert.rejects(access(readMarker), { code: "ENOENT" });
  await rm(join(root, "src"));
  await rename(join(root, "src-before-redirect"), join(root, "src"));

  await writeFile(join(root, entry), template("../packages/shared/src/traversal"));
  const relative = query();
  assert.equal(relative.exit, 0);
  assert.deepEqual(relative.body.edges.map(edge => edge.calleeDeclarationRef), [`decl:${target}#top:leaf`]);
});

const rustDeclarationPackage = process.env.NN_CODE_TEST_RUST_DECLARATION_PACKAGE;

test("Rust declarations confirm outer doc comments and preserve attribute uncertainty", {
  skip: !rustDeclarationPackage && "requires an explicit Rust declaration model package",
}, async t => {
  const root = await fixture(t, {
    "plain.rs": "pub fn target() {}\n",
    "documented.rs": "/// A documented declaration.\n/** A second comment. */\npub fn target() {}\n",
    "static-attribute.rs": "#[doc = \"An explicit attribute.\"]\npub fn target() {}\n",
    "conditional.rs": "/// A documented conditional declaration.\n#[cfg(any())]\npub fn target() {}\n",
  });
  const query = (file, symbol = "target") => cli(root, "symbols", "--language", "rust",
    "--scope", file, "--symbol", symbol, "--result-mode", "all", "--model-package", rustDeclarationPackage);
  const plain = query("plain.rs");
  assert.equal(plain.exit, 0, JSON.stringify(plain.body));
  assert.equal(plain.body.outcome, "witnessed_match");
  const documented = query("documented.rs");
  assert.equal(documented.exit, 0, JSON.stringify({
    model: documented.body.model, reason: documented.body.reasonCode, outcomes: documented.body.trace.outcomes,
  }));
  assert.equal(documented.body.outcome, "witnessed_match");
  assert.equal(documented.body.declarations.length, 1);
  assert.equal(documented.body.declarations[0].name, "target");
  assert.equal(documented.body.modelSelections[1].selected, "judge=true");
  assert.equal(documented.body.modelSelections.at(-1).selected, "RETURN");
  for (const row of documented.body.modelSelections[1].vectors) {
    assert.equal(row.vector[14], 0.5);
    assert.equal(row.vector[23], 0.5);
  }

  for (const file of ["static-attribute.rs", "conditional.rs"]) {
    const unknown = query(file);
    assert.equal(unknown.exit, 2);
    assert.equal(unknown.body.status, "incomplete");
    assert.deepEqual(unknown.body.declarations, []);
    assert.equal(unknown.body.coverage.complete, false);
  }
});

test("Rust calls report incompatible arguments before reading source or loading weights", async t => {
  const file = "src/lib.rs";
  const nested = "src/child.rs";
  const root = await fixture(t, { [file]: "fn entry() {}" });
  const deep = cli(root, "calls", "--language", "rust", "--scope", file,
    "--entry-file", file, "--entry-symbol", "entry", "--max-depth", "3", "--model-package", "missing.json");
  assert.equal(deep.exit, 4);
  assert.equal(deep.body.reasonCode, "RUST_CALL_RELATION_REQUEST_INVALID");
  assert.deepEqual(deep.body.parameterErrors.map(item => item.argument), ["--max-depth"]);
  assert.match(deep.body.parameterErrors[0].message, /1 or 2/);
  assert.deepEqual(deep.body.trace.reads, []);
  assert.deepEqual(deep.body.modelSelections, []);

  const pinned = cli(root, "calls", "--language", "rust", "--revision", "origin/main", "--crate-root", file,
    "--scope", `${file},${nested},src/foo.rs,src/bar.rs`, "--entry-file", nested, "--entry-symbol", "entry",
    "--max-depth", "2", "--model-package", "missing.json");
  assert.equal(pinned.exit, 4);
  assert.equal(pinned.body.reasonCode, "RUST_PINNED_CALL_REQUEST_INVALID");
  assert.deepEqual(pinned.body.parameterErrors.map(item => item.argument), ["--scope", "--revision", "--entry-file"]);
  assert.deepEqual(pinned.body.trace.astObservations, []);
  assert.deepEqual(pinned.body.modelSelections, []);
});

test("Rust named references identify invalid scope and unsupported options before reading source", async t => {
  const file = "src/lib.rs";
  const other = "src/other.rs";
  const root = await fixture(t, { [file]: "fn target() {}\nfn caller() { target(); }\n", [other]: "fn unrelated() {}\n" });
  for (const [scope, extra, argument] of [
    [file, ["--scope", other], "--scope"],
    [`${file},${other}`, [], "--scope"],
    [file, ["--stdout-byte-grant", "100,200"], "--stdout-byte-grant"],
  ]) {
    const { exit, body } = cli(root, "symbols", "--language", "rust", "--scope", scope,
      "--symbol", "target", "--include-references", "--model-package", "missing.json", ...extra);
    assert.equal(exit, 4);
    assert.equal(body.reasonCode, "RUST_CALL_RELATION_REQUEST_INVALID");
    assert.deepEqual(body.parameterErrors.map(item => item.argument), [argument]);
    assert.match(body.parameterErrors[0].message, argument === "--scope" ? /one.*\.rs file/ : /unsupported/);
    assert.deepEqual(body.trace.reads, []);
    assert.deepEqual(body.modelSelections, []);
  }
});

test("TSX and JSX named references report the file type separately from the scope shape", async t => {
  const file = "entry.tsx";
  const root = await fixture(t, namedReferenceFixture({ [file]: "export function Icon() { return <div />; }" }));
  for (const [scope, reason] of [[file, "REFERENCE_SOURCE_EXTENSION_UNSUPPORTED"], [".", "REFERENCE_SCOPE_REQUIRES_SINGLE_FILE"]]) {
    const result = cli(root, "symbols", "--language", "ts", "--scope", scope, "--symbol", "Icon",
      "--include-references", "--model-package", join(root, "model.json"));
    assert.equal(result.exit, 2);
    assert.equal(result.body.status, "rejected");
    assert.equal(result.body.reason, reason);
    assert.deepEqual(result.body.trace.reads, []);
    assert.deepEqual(result.body.trace.modelSelections, []);
  }
  const sources = ["entry.jsx", "helper.jsx", "caller.jsx"];
  await Promise.all(sources.map(name => writeFile(join(root, name), "export function Icon() {}")));
  const multi = cli(root, "symbols", "--language", "js", "--symbol", "Icon", "--include-references",
    "--model-package", join(root, "model.json"), ...sources.flatMap(name => ["--scope", name]));
  assert.equal(multi.body.status, "rejected");
  assert.equal(multi.body.reasonCode, "REFERENCE_SOURCE_EXTENSION_UNSUPPORTED");
  assert.match(multi.body.message, /\.jsx/);
});

test("named references reject a directory scope before walking its children", async t => {
  const root = await fixture(t, namedReferenceFixture({
    "src/entry.ts": "export function leaf() {}\n",
    "target/outside.ts": "export function leaf() {}\n",
  }));
  await symlink(join(root, "target"), join(root, "src", "linked"));
  const result = cli(root, "symbols", "--language", "ts", "--scope", "src", "--symbol", "leaf",
    "--include-references", "--model-package", join(root, "model.json"));
  assert.equal(result.exit, 2);
  assert.equal(result.body.status, "rejected");
  assert.equal(result.body.reason ?? result.body.reasonCode, "REFERENCE_SCOPE_REQUIRES_SINGLE_FILE");
  assert.deepEqual(result.body.scopes, { kind: "directory", files: [], complete: false, entriesVisited: 0 });
  assert.deepEqual(result.body.trace.reads, []);
  assert.deepEqual(result.body.trace.modelSelections, []);
  assert.deepEqual(result.body.gaps, []);
});

function namedReferenceFixture(files, { modelId = NAMED_DECLARATION_MODEL_ID,
  encoderVersion = NAMED_DECLARATION_ENCODER_VERSION } = {}) {
  const thresholds = { ...defaultThresholds(), route: "tsjs/R" };
  const model = createUnifiedModelPackage({
    modelId, encoderVersion,
    route: { domain: "tsjs", decisionKind: "R" }, version: "1",
    tensors: createXavierTensors(11), resources: {
      thresholdsRef: "thresholds.json", thresholdsSchema: thresholds.schema,
      missingModeTableRef: "missing.json", missingModeSchema: "nnanything.unified.missing-mode.v1",
    },
  });
  return {
    ...files,
    "thresholds.json": JSON.stringify(thresholds),
    "missing.json": JSON.stringify({ schema: "nnanything.unified.missing-mode.v1", entries: [] }),
    "model.json": JSON.stringify(model),
  };
}

test("MJS named references use the JS model for local and named re-export scopes", async t => {
  const root = await fixture(t, namedReferenceFixture({
    "entry.mjs": "export function leaf() {\n  const value = 7;\n  return value;\n}\n"
      + "export function entry() { return leaf(); }\n",
    "declaration.mjs": "export function leaf() { return 7; }\n",
    "bridge.mjs": "export { leaf as via } from './declaration.mjs';\n",
    "consumer.mjs": "import { via as chosen } from './bridge.mjs';\nexport function entry() { return chosen(); }\n",
    "plain.mjs": "const value = 7;\nfunction leaf() { return value; }\n",
    "dynamic.mjs": "export const value = 7;\nexport function entry() { return eval('value'); }\n",
    "static-import.mjs": "import { basename } from 'node:path';\nexport function leaf() { return 7; }\n"
      + "export function entry() { return leaf(); }\n",
    "invalid-module.mjs": "import { basename } from 'node:path';\nconst marker = 1;\nconst marker = 2;\n"
      + "export function leaf() { return 7; }\nexport function entry() { return leaf(); }\n",
    "same-import-token.mjs": "import { leaf as other } from './declaration.mjs';\n"
      + "export function leaf() { return 7; }\nexport function entry() { return leaf(); }\n",
    "quoted-import-token.mjs": "import { \"leaf\" as other } from './declaration.mjs';\n"
      + "export function leaf() { return 7; }\nexport function entry() { return leaf(); }\n",
    "outside-binding.mjs": "import { leaf } from './declaration.mjs';\nexport function entry() { return leaf(); }\n",
    "dynamic-import.mjs": "export function later() { return import('./declaration.mjs'); }\n"
      + "export function leaf() { return 7; }\nexport function entry() { return leaf(); }\n",
    "foreign-export.mjs": "export { leaf as other } from './declaration.mjs';\n"
      + "export function leaf() { return 7; }\nexport function entry() { return leaf(); }\n",
  }, { modelId: NAMED_REEXPORT_MODEL_ID, encoderVersion: NAMED_REEXPORT_ENCODER_VERSION }));
  const query = (symbol, files) => cli(root, "symbols", "--language", "js", "--symbol", symbol, "--include-references",
    "--model-package", referencePackage ?? join(root, "model.json"), ...files.flatMap(file => ["--scope", file]));
  const local = query("leaf", ["entry.mjs"]);
  const reexport = query("leaf", ["declaration.mjs", "bridge.mjs", "consumer.mjs"]);
  const plain = query("value", ["plain.mjs"]);
  const staticImport = query("leaf", ["static-import.mjs"]);
  for (const result of [local, reexport, plain]) {
    assert.ok(result.body.trace.reads?.length > 0, result.body.reason ?? result.body.reasonCode);
    assert.ok(result.body.trace.modelSelections?.length > 0);
  }
  const dynamic = query("value", ["dynamic.mjs"]);
  assert.equal(dynamic.exit, 2);
  assert.deepEqual(dynamic.body.references, []);
  assert.ok(dynamic.body.trace.modelSelections.length > 0);
  for (const file of ["invalid-module.mjs", "same-import-token.mjs", "quoted-import-token.mjs", "outside-binding.mjs",
    "dynamic-import.mjs", "foreign-export.mjs"]) {
    const result = query("leaf", [file]);
    assert.equal(result.exit, 2, file);
    assert.deepEqual(result.body.references, [], file);
  }
  if (referencePackage) {
    for (const result of [local, reexport, plain, staticImport]) {
      assert.equal(result.exit, 0, result.body.reason ?? result.body.reasonCode);
      assert.equal(result.body.status, "achieved");
      assert.equal(result.body.coverage, "complete");
    }
    const locations = result => result.body.references.map(({ file, span }) => [file, span.startLine, span.startCol]);
    assert.deepEqual(locations(local), [["entry.mjs", 5, 34]]);
    assert.deepEqual(locations(reexport), [["consumer.mjs", 2, 34]]);
    assert.deepEqual(locations(plain), [["plain.mjs", 2, 26]]);
    assert.deepEqual(locations(staticImport), [["static-import.mjs", 3, 34]]);
    const phase = staticImport.body.trace.referencePhase;
    assert.equal(phase.ledger.filter(item => item.decision?.verified).length, 1);
    assert.deepEqual(staticImport.body.trace.reads.map(read => read.file), ["static-import.mjs"]);
    assert.deepEqual(reexport.body.references[0].aliasPath.map(hop => [hop.kind, hop.targetFile]),
      [["import", "bridge.mjs"], ["reexport", "declaration.mjs"]]);
    assert.equal(dynamic.body.status, "incomplete");
  }
});

test("model mode cannot turn into the old compiler path when no model was supplied", async t => {
  const root = await fixture(t, { "entry.ts": "export const hit = 1;" });
  const result = cli(root, "query", "--symbol", "hit");
  assert.equal(result.exit, 2);
  assert.equal(result.body.reasonCode, "MODEL_PACKAGE_REQUIRED");
  assert.deepEqual(result.body.trace.selections, []);
  const caseAlias = cli(root, "query", "--language", "TS", "--symbol", "hit");
  assert.equal(caseAlias.exit, 2);
  assert.equal(caseAlias.body.reasonCode, "MODEL_PACKAGE_REQUIRED");
  const noModel = cli(root, "search", "--fixed-strings", "--pattern", "hit", "--no-model");
  assert.equal(noModel.exit, 2);
  assert.equal(noModel.body.reasonCode, "MODEL_PACKAGE_REQUIRED");
  assert.deepEqual(noModel.body.trace.commands, []);
  const legacyShape = cli(root, "search", "--tool", "rg");
  assert.equal(legacyShape.exit, 2);
  assert.equal(legacyShape.body.reasonCode, "MODEL_PACKAGE_REQUIRED");
  assert.deepEqual(legacyShape.body.trace.commands, []);
  const flow = cli(root, "value-flow", "--anchor-file", "entry.ts", "--anchor-symbol", "hit");
  assert.equal(flow.exit, 2);
  assert.equal(flow.body.reasonCode, "MODEL_PACKAGE_REQUIRED");
  assert.deepEqual(flow.body.trace.decisions, []);
  const refs = cli(root, "symbols", "--scope", "entry.ts", "--symbol", "hit", "--include-references", "--language", "ts");
  const languageFirst = cli(root, "symbols", "--scope", "entry.ts", "--symbol", "hit", "--language", "ts", "--include-references");
  assert.equal(refs.body.reasonCode, "MODEL_PACKAGE_REQUIRED");
  assert.equal(refs.exit, languageFirst.exit);
  for (const scope of ["", ","]) {
    const invalid = cli(root, "search", "--scope", scope, "--fixed-strings", "--pattern", "hit");
    assert.equal(invalid.exit, 4);
    assert.equal(invalid.body.reasonCode, "INVALID_SCOPE");
    assert.equal(invalid.body.trace.stoppedAt, "arguments");
  }
  const ignored = cli(root, "query", "--evidence-only", "--language", "ts", "--symbol", "hit",
    "--call-site", "call:entry.ts@1:1-1:2", "--target-file", "entry.ts", "--read-file", "entry.ts");
  assert.equal(ignored.exit, 4);
  assert.equal(ignored.body.reasonCode, "CONFLICTING_QUERY_MODE");
  for (const sub of ["query", "search"]) {
    const diagnostic = cli(root, sub, "--candidate-view", "--model", "missing", "--no-model");
    assert.equal(diagnostic.exit, 4);
    assert.equal(diagnostic.body.reasonCode, "CONFLICTING_QUERY_MODE");
    const modes = cli(root, sub, "--evidence-only", "--candidate-view", "--no-model", "--target-file", "entry.ts");
    assert.equal(modes.exit, 4);
    assert.equal(modes.body.reasonCode, "CONFLICTING_QUERY_MODE");
  }
});

for (const ext of ["ts", "js"]) {
  test(`${ext} applies a trained relation model to fresh renamed-import calls`, {
    skip: !relationPackage && "requires a saved nn-code TS/JS model package",
  }, async t => {
    const caller = `entry.${ext}`;
    const target = `primary.${ext}`;
    const other = `secondary.${ext}`;
    const root = await fixture(t, {
      [caller]: `import { mapRecord as readRecord } from "./primary${ext === "js" ? ".js" : ""}";\n`
        + "export function run() { return readRecord(5); }\n",
      [target]: "export function mapRecord(x) { return x; }\n",
      [other]: "export function mapRecord(x) { return x + 1; }\n",
      ["elsewhere/stub." + ext]: "export const unrelated = 0;",
    });
    const args = [
      "query", "--language", ext, "--call-site", `call:${caller}@2:32-2:45`,
      "--symbol", "mapRecord", "--read-file", target,
    ];
    for (const [file, expected] of [[target, true], [other, false]]) {
      const result = cli(root, ...args, "--target-file", file, "--model-package", relationPackage);
      assert.equal(result.exit, 0, JSON.stringify(result.body));
      assert.equal(result.body.judgement, expected);
      assert.equal(result.body.model.modelId, "nn-code.tsjs.symbols.r");
      assert.ok(result.body.trace.reads.length > 0);
      const selection = result.body.trace.selections[0];
      assert.equal(selection.candidateRef, `c:judge:${expected}`);
      const judged = selection.candidateScores.filter(row => row.candidateRef.startsWith("c:judge:"));
      assert.deepEqual(judged.map(row => row.candidateRef).sort(),
        ["c:judge:false", "c:judge:true", "c:judge:unknown"]);
      assert.ok(judged.every(row => Number.isFinite(row.score)));
      assert.equal(judged.find(row => row.candidateRef === selection.candidateRef).score, selection.score);
      assert.equal(result.body.steps[0].execution.action, "submit_terminal_judgement");
      assert.ok(result.body.completion.evidenceRefs.length > 0);
    }
    const aliasedPaths = cli(root, "query", "--language", ext, "--model-package", relationPackage,
      "--symbol", "mapRecord", "--call-site", `call:./${caller}@2:32-2:45`,
      "--target-file", `./${target}`, "--read-file", `././${target}`, "--read-file", target);
    assert.equal(aliasedPaths.exit, 0, JSON.stringify(aliasedPaths.body));
    assert.deepEqual(aliasedPaths.body.trace.requestedFiles, [caller, target]);
    assert.equal(aliasedPaths.body.callSiteRef, `call:${caller}@2:32-2:45`);
    assert.equal(aliasedPaths.body.requestedDeclaration.moduleRef, `module:${target}`);
    assert.equal(aliasedPaths.body.trace.selections[0].candidateRef, "c:judge:true");
    assert.equal(aliasedPaths.body.judgement, true);
    assert.equal(aliasedPaths.body.trace.confirmation.target.file, target);

    const aliasedEscape = cli(root, ...args, "--target-file", `./../${target}`, "--model-package", relationPackage);
    assert.equal(aliasedEscape.exit, 2);
    assert.equal(aliasedEscape.body.reasonCode, "SOURCE_OUTSIDE_SCOPE");
    assert.deepEqual(aliasedEscape.body.trace.reads, []);
    assert.deepEqual(aliasedEscape.body.trace.selections, []);

    const missing = cli(root, ...args, "--target-file", target, "--model-package", join(root, "missing.json"));
    assert.equal(missing.exit, 2);
    assert.equal(missing.body.reasonCode, "MODEL_NOT_FOUND");
    assert.deepEqual(missing.body.trace.selections, []);
    const outside = cli(root, ...args, "--target-file", target, "--model-package", relationPackage, "--scope", "elsewhere");
    assert.equal(outside.exit, 2);
    assert.equal(outside.body.reasonCode, "SOURCE_OUTSIDE_SCOPE");
    assert.deepEqual(outside.body.trace.reads, []);
  });
}

test("the relation model observes a TS declaration through an explicit JS specifier", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  const root = await fixture(t, {
    "entry.ts": 'import { mapRecord as readRecord } from "./primary.js";\n'
      + "export function run() { return readRecord(5); }\n",
    "primary.ts": "export function mapRecord(x: number) { return x; }\n",
  });
  const result = cli(root, "query", "--language", "ts", "--model-package", relationPackage,
    "--symbol", "mapRecord", "--target-file", "primary.ts", "--call-site", "call:entry.ts@2:32-2:45");
  assert.equal(result.exit, 0, JSON.stringify(result.body));
  assert.equal(result.body.judgement, true);
  assert.equal(result.body.trace.selections[0].candidateRef, "c:judge:true");
  assert.equal(result.body.steps[0].execution.action, "submit_terminal_judgement");
  assert.equal(result.body.trace.confirmation.target.file, "primary.ts");
});

for (const ext of ["ts", "js"]) {
  test(`${ext} confirms model relations at source spans containing non-BMP characters`, {
    skip: !relationPackage && "requires a saved nn-code TS/JS model package",
  }, async t => {
    const caller = `entry.${ext}`;
    const target = `primary.${ext}`;
    const other = `secondary.${ext}`;
    const prefix = 'import { mapRecord as readRecord } from "./primary.js";\r\n';
    const firstLine = 'export function run() { /* 🚦𐐷 */ return readRecord(\r\n';
    const rest = "  5); }\r\n";
    const offsetInLine = firstLine.indexOf("readRecord");
    const observedCol = Array.from(firstLine.slice(0, offsetInLine)).length + 1;
    const callSiteRef = `call:${caller}@2:${observedCol}-3:5`;
    const repo = await fixture(t, {
      [caller]: prefix + firstLine + rest,
      [target]: "export function mapRecord(x) { return x; }\n",
      [other]: "export function mapRecord(x) { return x + 1; }\n",
    });
    const flags = ["query", "--model-package", relationPackage, "--language", ext, "--read-file", target, "--symbol", "mapRecord"];
    const anchor = ["--anchor-file", `./${caller}`, "--anchor-line", "2", "--anchor-column", String(observedCol)];
    for (const [candidate, expected] of [[target, true], [other, false]]) {
      for (const position of [["--call-site", callSiteRef], anchor]) {
        const result = cli(repo, ...flags, ...position, "--target-file", candidate);
        assert.equal(result.exit, 0, JSON.stringify(result.body));
        assert.equal(result.body.callSiteRef, callSiteRef);
        assert.equal(result.body.trace.selections[0]?.candidateRef, `c:judge:${expected}`);
        assert.equal(result.body.judgement, expected);
        assert.equal(result.body.trace.confirmation.target.file, target);
        assert.equal(result.body.trace.confirmation.source.file, caller);
        assert.equal(result.body.trace.confirmation.source.offset, prefix.length + offsetInLine);
        assert.equal(result.body.trace.confirmation.source.endOffset, prefix.length + firstLine.length + 4);
        assert.equal(result.body.trace.confirmation.source.col, offsetInLine + 1);
      }
    }
    const conflict = cli(repo, ...flags, ...anchor, "--call-site", callSiteRef, "--target-file", target);
    assert.equal(conflict.exit, 2);
    assert.equal(conflict.body.reasonCode, "MODEL_RELATION_REQUEST_AMBIGUOUS");
    assert.deepEqual(conflict.body.trace.selections, []);
    const wrongAnchor = cli(repo, ...flags, "--anchor-file", caller, "--anchor-line", "2",
      "--anchor-column", String(observedCol + 1), "--target-file", target);
    assert.equal(wrongAnchor.exit, 2);
    assert.equal(wrongAnchor.body.reasonCode, "SOURCE_OBSERVATION_UNAVAILABLE");
    assert.equal(wrongAnchor.body.trace.stoppedAt, "source_observation");
    assert.deepEqual(wrongAnchor.body.trace.selections, []);
  });
}

test("a model query position honors TS/JS line terminators while legacy call references retain their spans", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  const imports = 'import { mapRecord as readRecord } from "./primary";';
  const body = "export function run() { return readRecord(5); }";
  const root = await fixture(t, { "primary.ts": "export function mapRecord(x: number) { return x; }\n" });
  const flags = ["query", "--model-package", relationPackage, "--symbol", "mapRecord", "--target-file", "primary.ts"];
  const legacyCol = imports.length + 1 + body.indexOf("readRecord") + 1;
  const legacyRef = `call:entry.ts@1:${legacyCol}-1:${legacyCol + "readRecord(5)".length}`;
  for (const terminator of ["\r", "\u2028", "\u2029"]) {
    await writeFile(join(root, "entry.ts"), imports + terminator + body);
    for (const position of [["--call-site", legacyRef],
      ["--anchor-file", "entry.ts", "--anchor-line", "2", "--anchor-column", "32"]]) {
      const result = cli(root, ...flags, ...position);
      assert.equal(result.exit, 0, JSON.stringify(result.body));
      assert.equal(result.body.callSiteRef, legacyRef);
      assert.equal(result.body.judgement, true);
      assert.equal(result.body.trace.selections[0]?.candidateRef, "c:judge:true");
      assert.equal(result.body.trace.confirmation.source.line, 2);
    }
  }
});

test("matching an export endpoint cannot confirm a different directly imported module", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  const root = await fixture(t, {
    "entry.ts": 'import { mapRecord as readRecord } from "./primary";\n'
      + "export function run() { return readRecord(5); }\n",
    "primary/index.ts": "export function mapRecord(x: number) { return x; }\n",
    "primary.native.ts": 'export { mapRecord } from "./primary/index.js";\n',
    "tsconfig.json": '{"compilerOptions":{"module":"NodeNext","moduleSuffixes":[".native", ""]}}',
  });
  const flags = ["query", "--model-package", relationPackage, "--symbol", "mapRecord",
    "--target-file", "primary/index.ts", "--read-file", "primary.native.ts"];
  for (const position of [["--call-site", "call:entry.ts@2:32-2:45"],
    ["--anchor-file", "entry.ts", "--anchor-line", "2", "--anchor-column", "32"]]) {
    const result = cli(root, ...flags, ...position);
    assert.equal(result.body.trace.selections[0]?.candidateRef, "c:judge:true");
    assert.equal(result.exit, 2, JSON.stringify(result.body));
    assert.equal(result.body.judgement, null);
    assert.equal(result.body.trace.confirmation.target.file, "primary/index.ts");
    assert.equal(result.body.trace.confirmation.directImport.moduleFile, "primary.native.ts");
    assert.equal(result.body.trace.confirmation.reason, "observed_import_unconfirmed");
  }
});

test("a loop binding shadows the import only in its actual scope", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  for (const ext of ["ts", "js"]) {
    const annotation = ext === "ts" ? ": number" : "";
    const caller = `entry.${ext}`;
    const target = `primary.${ext}`;
    const root = await fixture(t, {
      [caller]: [
        'import { mapRecord } from "./primary.js";',
        `function local(n${annotation}) { return n + 10; }`,
        "export function run() {",
        "  for (const [mapRecord] of [[local]]) {",
        "    return mapRecord(5);",
        "  }",
        "  return mapRecord(5);",
        "}",
      ].join("\n"),
      [target]: `export function mapRecord(n${annotation}) { return n; }\n`,
    });
    const query = (line, column) => cli(root, "query", "--model-package", relationPackage,
      "--target-file", target, "--symbol", "mapRecord", "--call-site",
      `call:${caller}@${line}:${column}-${line}:${column + "mapRecord(5)".length}`);
    const inside = query(5, 12);
    assert.equal(inside.body.trace.selections.length > 0, true, JSON.stringify(inside.body));
    assert.notEqual(inside.body.judgement, true);
    assert.deepEqual(inside.body.trace.reads.map(read => read.targetRef), [`module:${caller}`],
      `local loop binding: ${JSON.stringify(inside.body)}`);
    const outside = query(7, 10);
    assert.equal(outside.exit, 0, JSON.stringify(outside.body));
    assert.equal(outside.body.judgement, true);
    assert.deepEqual(outside.body.trace.reads.map(read => read.targetRef), [`module:${caller}`, `module:${target}`]);
  }
});

test("default parameters cannot see body declarations while switch cases can", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  for (const ext of ["ts", "js"]) {
    const annotation = ext === "ts" ? ": number" : "";
    const caller = `entry.${ext}`;
    const target = `primary.${ext}`;
    const lines = [
      'import { mapRecord } from "./primary.js";',
      `function local(n${annotation}) { return n + 10; }`,
      "export function withDefault(result = mapRecord(5)) {",
      "  var mapRecord = local;",
      "  return result + mapRecord(6);",
      "}",
      "export function withPattern([result = mapRecord(7)] = []) {",
      "  var mapRecord = local;",
      "  return result + mapRecord(8);",
      "}",
      `export function withSwitch(mode${annotation}) {`,
      "  switch (mode) {",
      "    case 1:",
      "      const mapRecord = local;",
      "      return mapRecord(9);",
      "  }",
      "  return mapRecord(10);",
      "}",
    ];
    const root = await fixture(t, {
      [caller]: lines.join("\n"),
      [target]: `export function mapRecord(n${annotation}) { return n; }\n`,
    });
    for (const [line, call, expectedImport] of [
      [3, "mapRecord(5)", true], [5, "mapRecord(6)", false],
      [7, "mapRecord(7)", true], [9, "mapRecord(8)", false],
      [15, "mapRecord(9)", false], [17, "mapRecord(10)", true],
    ]) {
      const column = lines[line - 1].indexOf(call) + 1;
      const { body, exit } = cli(root, "query", "--model-package", relationPackage, "--target-file", target,
        "--symbol", "mapRecord", "--call-site", `call:${caller}@${line}:${column}-${line}:${column + call.length}`);
      assert.ok(body.trace.selections.length > 0, `${caller}:${line} ${JSON.stringify(body)}`);
      const expectedReads = expectedImport ? [`module:${caller}`, `module:${target}`] : [`module:${caller}`];
      assert.deepEqual(body.trace.reads.map(read => read.targetRef), expectedReads,
        `${caller}:${line} ${JSON.stringify(body)}`);
      if (expectedImport) {
        assert.equal(exit, 0, JSON.stringify(body));
        assert.equal(body.judgement, true);
      } else {
        assert.notEqual(body.judgement, true);
      }
    }
  }
});

test("a named function expression shadows an import only within its own body", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  for (const ext of ["ts", "js"]) {
    const annotation = ext === "ts" ? ": number" : "";
    const caller = `entry.${ext}`;
    const target = `primary.${ext}`;
    const lines = [
      'import { mapRecord } from "./primary.js";',
      `export const recurse = function mapRecord(n${annotation})${annotation} {`,
      "  return n > 0 ? mapRecord(n - 1) : 41;",
      "};",
      "export function imported() { return mapRecord(5); }",
    ];
    const root = await fixture(t, {
      [caller]: lines.join("\n"),
      [target]: `export function mapRecord(n${annotation}) { return n; }\n`,
    });
    const query = (line, call) => {
      const column = lines[line - 1].indexOf(call) + 1;
      return cli(root, "query", "--model-package", relationPackage, "--target-file", target,
        "--symbol", "mapRecord", "--call-site", `call:${caller}@${line}:${column}-${line}:${column + call.length}`);
    };
    const recursive = query(3, "mapRecord(n - 1)");
    assert.ok(recursive.body.trace.selections.length > 0, JSON.stringify(recursive.body));
    assert.deepEqual(recursive.body.trace.reads.map(read => read.targetRef), [`module:${caller}`],
      JSON.stringify(recursive.body));
    assert.notEqual(recursive.body.judgement, true);
    const imported = query(5, "mapRecord(5)");
    assert.equal(imported.exit, 0, JSON.stringify(imported.body));
    assert.equal(imported.body.judgement, true);
    assert.equal(imported.body.trace.confirmation.target.file, target);
  }
});

test("the admitted caller and compiler use the same UTF-8 BOM coordinate basis", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  const root = await fixture(t, {
    "entry.ts": '\uFEFFimport { mapRecord as readRecord } from "./primary";\n'
      + "export function run() { return readRecord(5); }\n",
    "primary.ts": "\uFEFFexport function mapRecord(x: number) { return x; }\n",
  });
  const flags = ["query", "--model-package", relationPackage, "--symbol", "mapRecord", "--target-file", "primary.ts"];
  for (const position of [["--call-site", "call:entry.ts@2:32-2:45"],
    ["--anchor-file", "entry.ts", "--anchor-line", "2", "--anchor-column", "32"]]) {
    const result = cli(root, ...flags, ...position);
    assert.equal(result.exit, 0, JSON.stringify(result.body));
    assert.equal(result.body.judgement, true);
    assert.equal(result.body.trace.selections[0]?.candidateRef, "c:judge:true");
    assert.equal(result.body.trace.confirmation.directImport.source.offset, 1);
    assert.equal(result.body.trace.confirmation.target.offset, 17);
  }
});

test("the source producer refuses a symlink before choosing an anchored relation", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  const root = await fixture(t, {
    "outside/entry.ts": 'import { mapRecord as readRecord } from "./primary";\n'
      + "export function run() { return readRecord(5); }\n",
    "src/direct.ts": 'import { mapRecord as readRecord } from "./primary";\n'
      + "export function run() { return readRecord(5); }\n",
    "src/primary.ts": "export function mapRecord(x: number) { return x; }\n",
    "outside/target.ts": "export function mapRecord(x: number) { return -x; }\n",
  });
  await symlink("../outside/entry.ts", join(root, "src/entry.ts"));
  await symlink("../outside/target.ts", join(root, "src/target.ts"));
  const result = cli(root, "query", "--model-package", relationPackage, "--scope", "src", "--symbol", "mapRecord",
    "--target-file", "src/primary.ts", "--anchor-file", "src/entry.ts", "--anchor-line", "2", "--anchor-column", "32");
  assert.equal(result.exit, 2, JSON.stringify(result.body));
  assert.equal(result.body.reasonCode, "SOURCE_OBSERVATION_UNAVAILABLE");
  assert.equal(result.body.trace.stoppedAt, "source_observation");
  assert.match(result.body.message, /SYMLINK_PATH_COMPONENT/);
  assert.deepEqual(result.body.trace.selections, []);

  const skippedRead = cli(root, "query", "--model-package", relationPackage, "--scope", "src", "--symbol", "mapRecord",
    "--target-file", "src/primary.ts", "--read-file", "src/target.ts",
    "--anchor-file", "src/direct.ts", "--anchor-line", "2", "--anchor-column", "32");
  assert.equal(skippedRead.exit, 2, JSON.stringify(skippedRead.body));
  assert.equal(skippedRead.body.trace.stoppedAt, "source_observation");
  assert.match(skippedRead.body.message, /src\/target\.ts: SYMLINK_PATH_COMPONENT/);
  assert.deepEqual(skippedRead.body.trace.selections, []);

  const skippedTarget = cli(root, "query", "--model-package", relationPackage, "--scope", "src", "--symbol", "mapRecord",
    "--target-file", "src/target.ts", "--read-file", "src/primary.ts", "--call-site", "call:src/direct.ts@2:32-2:45");
  assert.equal(skippedTarget.body.trace.selections[0]?.candidateRef, "c:judge:false");
  assert.equal(skippedTarget.exit, 2, JSON.stringify(skippedTarget.body));
  assert.equal(skippedTarget.body.judgement, null);
  assert.equal(skippedTarget.body.trace.confirmation.requestedTarget, null);
  assert.ok(!skippedTarget.body.trace.confirmation.reads.some(read => read.file === "src/target.ts"));
  assert.deepEqual(skippedTarget.body.trace.sourceCoverage.skipped,
    [{ file: "src/target.ts", reason: "SYMLINK_PATH_COMPONENT" }]);
});

test("an observed model choice cannot confirm a private export or a different module resolved outside the read set", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  const root = await fixture(t, {
    "entry.ts": 'import { mapRecord as readRecord } from "./primary";\n'
      + "export function run() { return readRecord(5); }\n",
    "primary.ts": "function mapRecord(x) { return x; } export const other = 1;\n",
    "primary/index.ts": "export function mapRecord(x) { return x + 1; }\n",
  });
  const args = ["query", "--model-package", relationPackage, "--symbol", "mapRecord",
    "--call-site", "call:entry.ts@2:32-2:45"];
  for (const target of ["primary.ts", "primary/index.ts"]) {
    if (target === "primary/index.ts") {
      await writeFile(join(root, "primary.ts"), "export function mapRecord(x) { return x; }\n");
    }
    const result = cli(root, ...args, "--target-file", target);
    assert.equal(result.exit, 2, JSON.stringify(result.body));
    assert.equal(result.body.status, "incomplete");
    assert.equal(result.body.judgement, null);
    assert.ok(result.body.trace.selections.length > 0);
    assert.ok(result.body.completion.positiveRootGaps.some(gap => gap.code === "CALL_BINDING_NOT_CONFIRMED"));
  }
  await writeFile(join(root, "primary.ts"), "function mapRecord(x: number) { return x; } export type { mapRecord };\n");
  const typeOnly = cli(root, ...args, "--target-file", "primary.ts");
  assert.equal(typeOnly.exit, 2, JSON.stringify(typeOnly.body));
  assert.equal(typeOnly.body.judgement, null);
  assert.ok(typeOnly.body.trace.confirmation.reads.some(read => read.diagnostics?.some(message => message.startsWith("TS1362:"))));
  const entry = 'import { mapRecord as readRecord } from "./primary";\n'
    + "export function run() {\nreturn readRecord(5); }\n";
  for (const [source, line] of [
    ["// @ts-nocheck\n" + entry, 4],
    [entry.replace("return", "// @ts-expect-error\nreturn"), 4],
    [entry, 3],
  ]) {
    if (line === 3) await writeFile(join(root, "tsconfig.json"), '{"compilerOptions":{"noCheck":true,"module":"NodeNext"}}');
    await writeFile(join(root, "entry.ts"), source);
    const suppressed = cli(root, "query", "--model-package", relationPackage, "--symbol", "mapRecord",
      "--call-site", `call:entry.ts@${line}:8-${line}:21`, "--target-file", "primary.ts");
    assert.equal(suppressed.exit, 2, JSON.stringify(suppressed.body));
    assert.ok(suppressed.body.trace.selections.length > 0);
    assert.equal(suppressed.body.trace.confirmation.target, null);
  }
});

test("a model mismatch needs the requested declaration identity before confirmation", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  const root = await fixture(t, {
    "entry.ts": 'import { mapRecord as readRecord } from "./primary";\n'
      + "export function run() { return readRecord(5); }\n",
    "primary.ts": "export function mapRecord(x: number) { return x; }\n",
    "nested.ts": "export function outer() { function mapRecord(x: number) { return x + 1; } return mapRecord(2); }\n",
    "other.ts": "function mapRecord(x: number) { return x + 1; }\n",
  });
  const query = target => cli(root, "query", "--model-package", relationPackage, "--symbol", "mapRecord",
    "--target-file", target, "--read-file", "primary.ts", "--call-site", "call:entry.ts@2:32-2:45");
  function unconfirmed(result) {
    assert.equal(result.body.trace.selections[0]?.candidateRef, "c:judge:false");
    assert.equal(result.exit, 2, JSON.stringify(result.body));
    assert.equal(result.body.judgement, null);
    assert.equal(result.body.trace.confirmation.target.file, "primary.ts");
    assert.equal(result.body.trace.confirmation.requestedTarget, null);
  }
  unconfirmed(query("nested.ts"));
  const privateFunction = "function mapRecord(x: number) { return x + 1; }\n";
  for (const exports of ["export const marker = 1;", "export type { mapRecord };", "export { mapRecord as renamed };"]) {
    await writeFile(join(root, "other.ts"), `${privateFunction}${exports}\n`);
    unconfirmed(query("other.ts"));
  }
  await writeFile(join(root, "other.ts"), `${privateFunction}export { mapRecord };\n`);
  const namedExport = query("other.ts");
  assert.equal(namedExport.exit, 0, JSON.stringify(namedExport.body));
  assert.equal(namedExport.body.judgement, false);
  assert.equal(namedExport.body.trace.confirmation.requestedTarget.file, "other.ts");
});

test("an anchored re-export without an observed declaration retains both source reads", {
  skip: !relationPackage && "requires a saved nn-code TS/JS model package",
}, async t => {
  const root = await fixture(t, {
    "entry.ts": 'import { exposed as readRecord } from "./barrel";\n'
      + "export function run() { return readRecord(5); }\n",
    "barrel.ts": 'export { mapRecord as exposed } from "./origin";\n',
    "origin.ts": "export function mapRecord(x: number) { return x; }\n",
  });
  const result = cli(root, "query", "--model-package", relationPackage, "--symbol", "mapRecord",
    "--target-file", "origin.ts", "--read-file", "barrel.ts", "--call-site", "call:entry.ts@2:32-2:45");
  assert.equal(result.exit, 2);
  assert.equal(result.body.status, "incomplete");
  assert.equal(result.body.reasonCode, "SOURCE_OBSERVATION_UNAVAILABLE");
  assert.equal(result.body.message, "barrel.ts: no declaration observed for import exposed");
  assert.equal(result.body.trace.stoppedAt, "source_observation");
  assert.deepEqual(result.body.trace.requestedFiles, ["entry.ts", "origin.ts", "barrel.ts"]);
  assert.deepEqual(result.body.trace.reads.map(read => [read.outcome, read.targetRef]),
    [["success", "module:entry.ts"], ["success", "module:barrel.ts"]]);
  assert.equal(result.body.trace.sourceCoverage.partial, false);
  assert.deepEqual(result.body.trace.selections, []);
});

test("model search follows ripgrep ignore rules inside and outside a Git repository", {
  skip: !searchPackage && "requires a saved CLI search model package",
}, async t => {
  const root = await fixture(t, {
    "plain/.gitignore": "ignored.ts\n",
    "plain/src/ignored.ts": "const stamp = 'parity';\n",
  });
  const scope = join(root, "plain");
  const args = ["search", "--model-package", searchPackage, "--fixed-strings", "--scope", "src", "--pattern", "parity"];
  for (const gitRepository of [false, true]) {
    if (gitRepository) {
      const initialized = spawnSync("git", ["init", "--quiet"], { cwd: scope, encoding: "utf8" });
      assert.equal(initialized.status, 0, initialized.stderr);
    }
    const direct = spawnSync("rg", ["--no-config", "--json", "-F", "-e", "parity", "--", "src"],
      { cwd: scope, encoding: "utf8" });
    const result = cli(scope, ...args);
    assert.equal(direct.status, gitRepository ? 1 : 0);
    assert.equal(result.exit, direct.status, JSON.stringify(result.body));
    const matches = direct.stdout.trim().split("\n").map(line => JSON.parse(line))
      .filter(line => line.type === "match").map(({ data }) => ({ file: data.path.text, line: data.line_number, text: data.lines.text }));
    assert.deepEqual(result.body.matches, matches);
    assertSearchDecision(result.body, gitRepository ? "STOP_NO_MATCH" : "STOP_MATCHES");
    assert.equal(result.body.trace.commands.find(command => command.purpose === "search_command").exitCode, direct.status);
  }
});

test("the search model selects a real rg call and reports matches and no match", {
  skip: !searchPackage && "requires a saved CLI search model package",
}, async t => {
  const root = await fixture(t, {
    "src/entry.ts": "const value = 'needle';\nconst other = 0;\n",
    "src/long.txt": "x".repeat(4500) + " needle\n",
    "rg.conf": "--ignore-case\n",
  });
  const args = ["search", "--model-package", searchPackage, "--fixed-strings", "--scope", "src"];
  const hit = cli(root, ...args, "--pattern", "needle");
  assert.equal(hit.exit, 0, JSON.stringify(hit.body));
  assertSearchDecision(hit.body, "STOP_MATCHES");
  assert.equal(hit.body.trace.commands.filter(command => command.purpose === "search_command").length, 1);
  const receipt = hit.body.trace.commands.find(command => command.purpose === "search_command");
  assert.equal(receipt.toolUsed, "rg");
  const comparison = spawnSync("rg", ["--no-config", "--json", "-F", "needle", "src"], { cwd: root, encoding: "utf8" });
  assert.equal(comparison.status, 0);
  const lines = comparison.stdout.trim().split("\n").map(line => JSON.parse(line))
    .filter(line => line.type === "match").map(({ data }) => ({ file: data.path.text, line: data.line_number, text: data.lines.text }));
  const bySource = (left, right) => left.file.localeCompare(right.file) || left.line - right.line;
  assert.deepEqual([...hit.body.matches].sort(bySource), lines.sort(bySource));
  assert.ok(hit.body.matches.some(row => row.text.length > 4500 && row.text.endsWith("needle\n")));
  if (hit.body.trace.backend === "cli.hybrid-search") {
    const domain = {
      coverage: hit.body.coverage, resolution: "matched", stepTrace: hit.body.trace.steps, spawnLedger: hit.body.trace.commands,
    };
    assert.equal(modelSearchCompletion(domain), true);
    assert.equal(modelSearchCompletion({ ...domain, stepTrace: domain.stepTrace.slice(0, -1) }), false);
    assert.equal(modelSearchCompletion({ ...domain, resolution: "not_found" }), false);
  }
  const absent = cli(root, ...args, "--pattern", "absent");
  assert.equal(absent.exit, 1, JSON.stringify(absent.body));
  assert.equal(absent.body.status, "not_found");
  assertSearchDecision(absent.body, "STOP_NO_MATCH");
  assert.deepEqual(absent.body.matches, []);
  const configControlled = spawnSync(binary, [...args, "--repo", root, "--pattern", "NEEDLE"], {
    encoding: "utf8", env: { ...process.env, RIPGREP_CONFIG_PATH: join(root, "rg.conf") },
  });
  assert.equal(configControlled.status, 1, configControlled.stdout);
  assert.equal(JSON.parse(configControlled.stdout).status, "not_found");
  const missing = cli(root, "search", "--model-package", join(root, "missing.json"), "--fixed-strings", "--pattern", "needle");
  assert.equal(missing.exit, 2);
  assert.equal(missing.body.trace.stoppedAt, "model_load");
  assert.deepEqual(missing.body.trace.commands, []);
});

test("a model search preserves the rg diagnostic when an ignore rule prevents complete coverage", {
  skip: !searchPackage && "requires a saved CLI search model package",
}, async t => {
  const root = await fixture(t, { "src/.ignore": "[\n", "src/entry.ts": "export const needle = true;\n" });
  const direct = spawnSync("rg", ["--no-config", "--json", "-n", "-F", "--no-follow", "-e", "needle", "--", "."],
    { cwd: join(root, "src"), encoding: "utf8" });
  assert.equal(direct.status, 0, direct.stderr);
  assert.match(direct.stderr, /error parsing glob/);
  const result = cli(root, "search", "--model-package", searchPackage, "--fixed-strings", "--scope", "src", "--pattern", "needle");
  assert.equal(result.exit, 2, JSON.stringify(result.body));
  assert.equal(result.body.status, "incomplete");
  assert.equal(result.body.coverage, "partial");
  assertSearchDecision(result.body, "STOP_INCOMPLETE");
  assert.deepEqual(result.body.trace.diagnostics, [{
    ...(result.body.trace.backend === "cli.hybrid-search" ? { operation: "directory.search.content" } : {}),
    exitCode: direct.status, signal: null, stderr: direct.stderr,
  }]);
});

test("the model CLI preserves valid rg records without confirming a malformed stream", {
  skip: !searchPackage && "requires a saved CLI search model package",
}, async t => {
  const root = await fixture(t, { "src/entry.ts": "export const needle = true;\n" });
  const bin = join(root, "test-bin");
  await mkdir(bin);
  const direct = spawnSync("rg", ["--no-config", "--json", "-n", "-F", "--no-follow", "-e", "needle", "--", "."],
    { cwd: join(root, "src"), encoding: "utf8" });
  assert.equal(direct.status, 0, direct.stderr);
  const validMatch = direct.stdout.trimEnd().split("\n").map(JSON.parse).find(event => event.type === "match");
  assert.ok(validMatch);
  const match = JSON.stringify(validMatch);
  const invalidMatches = [
    '{"type":"match"',
    '{"type":"match","data":null}',
    '{"type":"match","data":{"path":{"text":"./other.js"},"lines":{"text":"needle"}}}',
  ];
  for (const [fault, validLines] of [
    [invalidMatches[0], []],
    ...invalidMatches.map(invalid => [invalid, [match]]),
  ]) {
    // Inject a line-protocol failure only at the child-process boundary.
    await writeFile(join(bin, "rg"), `#!/bin/sh\nprintf '%s\\n' '${fault}'${validLines.map(line => ` '${line}'`).join("")}\n`, {
      mode: 0o700,
    });
    const run = spawnSync(binary, [
      "search", "--repo", root, "--scope", "src", "--fixed-strings", "--pattern", "needle",
      "--model-package", searchPackage, "--no-log",
    ], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.ifError(run.error);
    const report = JSON.parse(run.stdout);
    assert.equal(run.status, 2, `${fault}: ${run.stdout}`);
    assert.equal(report.status, "incomplete");
    assert.equal(report.coverage, "partial");
    assert.ok(report.reasons.includes("malformed_rg_json_record"));
    assertSearchDecision(report, "STOP_INCOMPLETE");
    assert.equal(report.trace.commands.find(command => command.purpose === "search_command").exitCode, 0);
    assert.deepEqual(report.matches, validLines.length ? [
      { file: "src/entry.ts", line: 1, text: "export const needle = true;\n" },
    ] : []);
    if (report.trace.backend === "cli.literal-search.unified-64") {
      assert.deepEqual(report.rgMatches, validLines.length ? [validMatch.data] : []);
    }
  }
});

test("the model CLI keeps partial matches when whole rg records are missing", {
  skip: !searchPackage && "requires a saved CLI search model package",
}, async t => {
  const source = "export const needle = true;\nexport const update = 'needle';\n";
  const root = await fixture(t, { "src/entry.ts": source });
  const bin = join(root, "test-bin");
  await mkdir(bin);
  const outputOf = pattern => spawnSync("rg", ["--no-config", "--json", "-n", "-F", "--no-follow", "-e", pattern, "--", "."],
    { cwd: join(root, "src"), encoding: "utf8" });
  const matches = outputOf("needle");
  const absent = outputOf("not-present");
  assert.equal(matches.status, 0, matches.stderr);
  assert.equal(absent.status, 1, absent.stderr);
  const records = matches.stdout.trimEnd().split("\n").map(line => JSON.parse(line));
  const firstMatch = records.findIndex(event => event.type === "match");
  assert.ok(firstMatch >= 0);
  assert.equal(records.at(-1)?.data?.stats?.matched_lines, 2);
  const both = source.trimEnd().split("\n").map((text, index) => ({
    file: "src/entry.ts", line: index + 1, text: `${text}\n`,
  }));
  for (const { stream, status, pattern, reason, expected } of [
    { stream: records.slice(0, -1), status: matches.status, pattern: "needle",
      reason: "rg_summary_missing", expected: both },
    { stream: records.filter((_, index) => index !== firstMatch), status: matches.status, pattern: "needle",
      reason: "rg_match_count_mismatch", expected: [both[1]] },
    { stream: [], status: absent.status, pattern: "not-present",
      reason: "rg_summary_missing", expected: [] },
    { stream: records, status: absent.status, pattern: "needle",
      reason: "rg_exit_summary_mismatch", expected: both },
  ]) {
    await writeFile(join(bin, "rg.stdout"), stream.map(event => `${JSON.stringify(event)}\n`).join(""));
    // The shim omits whole records and keeps the real command's exit status.
    await writeFile(join(bin, "rg"), `#!/bin/sh\n/bin/cat "$0.stdout"\nexit ${status}\n`, { mode: 0o700 });
    const run = spawnSync(binary, [
      "search", "--repo", root, "--scope", "src", "--fixed-strings", "--pattern", pattern,
      "--model-package", searchPackage, "--no-log",
    ], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.ifError(run.error);
    const report = JSON.parse(run.stdout);
    assert.equal(run.status, 2, `${reason}: ${run.stdout}`);
    assert.equal(report.status, "incomplete");
    assert.equal(report.coverage, "partial");
    assert.ok(report.reasons.includes(reason));
    assertSearchDecision(report, "STOP_INCOMPLETE");
    assert.equal(report.trace.commands.find(command => command.purpose === "search_command").exitCode, status);
    assert.deepEqual(report.matches, expected);
  }
});
