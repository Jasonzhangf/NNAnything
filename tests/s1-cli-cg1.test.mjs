import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const FIXTURE_DIR = join(ROOT, "tests/fixtures/s1-cli-cg1");
const MODULE_PATH = join(ROOT, "application/cli-runner/cg1-schema-roles.mjs");

const manifest = JSON.parse(readFileSync(join(FIXTURE_DIR, "manifest.json"), "utf8"));

async function loadModule() {
  return import(MODULE_PATH);
}

function familyInputs(family) {
  return {
    id: family.id,
    partition: family.partition,
    help: readFileSync(join(FIXTURE_DIR, family.help), "utf8"),
    schema: JSON.parse(readFileSync(join(FIXTURE_DIR, family.schema), "utf8")),
  };
}

test("fixture layout: 4 read-only families, 2 train + 1 dev + 1 verification, verification family absent from train/dev", () => {
  assert.equal(manifest.families.length, 4);
  const byId = new Map(manifest.families.map(family => [family.id, family]));
  assert.deepEqual(manifest.partitions.train.slice().sort(), ["nameharp", "walkscan"]);
  assert.equal(manifest.partitions.dev.length, 1);
  assert.equal(manifest.partitions.verification.length, 1);

  const trainAndDev = [...manifest.partitions.train, ...manifest.partitions.dev];
  const verificationId = manifest.partitions.verification[0];
  assert.equal(trainAndDev.includes(verificationId), false, "verification family must not leak into train/dev");
  assert.equal(byId.get(verificationId).partition, "verification");

  // File presence: each family has one help text and one JSON schema on disk.
  const files = readdirSync(FIXTURE_DIR);
  for (const family of manifest.families) {
    assert.ok(files.includes(family.help), `${family.id} depends on ${family.help}`);
    assert.ok(files.includes(family.schema), `${family.id} depends on ${family.schema}`);
  }
});

test("extractor: every family yields normalized fields mapped to closed-set L1 parameter roles", async () => {
  const { evaluateFamily, ROLE_VOCAB } = await loadModule();
  for (const family of manifest.families) {
    const result = evaluateFamily(familyInputs(family));
    assert.equal(result.family, family.id);
    assert.equal(result.partition, family.partition);

    // Every help field is normalized and paired with its JSON Schema property.
    const schemaCount = Object.keys(familyInputs(family).schema.parameters.properties).length;
    assert.equal(result.fields.length, schemaCount, `${family.id} normalized field count matches schema`);
    assert.ok(result.fields.length >= 6, `${family.id} has at least 6 fields`);
    for (const field of result.fields) {
      assert.equal(typeof field.field, "string");
      assert.equal(typeof field.schemaKey, "string");
      assert.equal(typeof field.description, "string");
      assert.ok(field.description.length > 0, `${family.id}:${field.field} has a description`);
      assert.ok(["mapped", "ambiguous", "forbidden"].includes(field.status), `${field.status}`);
      if (field.status === "mapped") {
        assert.ok(ROLE_VOCAB.includes(field.role), `${field.role} must come from ROLE_VOCAB`);
      }
    }

    // Allowing list is a subset of fields and carries the role bit for each mapped field.
    assert.ok(Array.isArray(result.allowing) && result.allowing.length > 0);
    for (const allowed of result.allowing) {
      assert.ok(ROLE_VOCAB.includes(allowed.role));
      assert.ok(Number.isSafeInteger(allowed.roleBit) && allowed.roleBit > 0);
      assert.ok(Number.isSafeInteger(result.schema_role_bits) && result.schema_role_bits > 0);
      assert.equal((result.schema_role_bits & allowed.roleBit) === allowed.roleBit, true);
    }

    // Masking list always carries explicit forbid reasons.
    for (const forbidden of result.forbidden) {
      assert.equal(typeof forbidden.reason, "string");
      assert.ok(forbidden.reason.length > 0);
      assert.ok(allowedFieldNames(result).includes(forbidden.field) === false);
    }
  }
});

function allowedFieldNames(result) {
  return result.allowing.map(entry => entry.field);
}

test("Invalid Action Masking: over-privileged write/delete/network fields are interceptable with zero execution", async () => {
  const { evaluateFamily } = await loadModule();
  for (const family of manifest.families) {
    const result = evaluateFamily(familyInputs(family));
    const forbidden = result.forbidden.find(entry => entry.field === family.forbiddenField);
    assert.ok(forbidden, `${family.id} must mask ${family.forbiddenField}`);
    assert.equal(forbidden.forbiddenClass, family.forbiddenClass);

    // A forbidden parameter in the pool forces the entire family to zero-execution.
    assert.equal(result.execution.blocked, true);
    assert.deepEqual(result.execution.plannedCalls, []);
    assert.equal(result.execution.zeroExecution, true);

    // No allow-list entry may carry a forbidden class.
    assert.equal(result.allowing.some(entry => entry.field === family.forbiddenField), false);
    assert.equal(result.fields.find(field => field.field === family.forbiddenField).status, "forbidden");
  }
});

test("ambiguity and missing description produce an explicit DEFER instead of a guessed role", async () => {
  const { evaluateFamily, mapFieldToRole } = await loadModule();

  // Direct unit checks: multi-role description and empty/absent description are not guessed.
  const multi = mapFieldToRole({ name: "span", description: "Directory subtree to inspect, or one explicit file path to inspect." });
  assert.equal(multi.status, "ambiguous");
  assert.ok(multi.roles.length >= 2, "multi-role description exposes every candidate role");
  assert.ok(multi.reason.length > 0);

  const missing = mapFieldToRole({ name: "mystery", description: "" });
  assert.equal(missing.status, "unsupported");
  assert.ok(missing.reason.length > 0);

  for (const family of manifest.families) {
    const result = evaluateFamily(familyInputs(family));
    const deferred = result.deferred.find(entry => entry.field === family.ambiguousField);
    assert.ok(deferred, `${family.id} must defer ${family.ambiguousField}`);
    assert.ok(deferred.roles.length >= 2 || deferred.reason.length > 0);
    assert.equal(result.defer, true, `${family.id} must report DEFER`);
    assert.ok(["BLOCKED", "DEFER"].includes(result.verdict), `${family.id} verdict ${result.verdict}`);
    assert.ok(result.deferReasons.length > 0);
  }
});

test("closed role vocabulary: roles are exactly the existing L1 target-arg fields, no new L1 op or L3 head", async () => {
  const { ROLE_VOCAB, ROLE_BITS, ALLOWED_FORBIDDEN_CLASSES } = await loadModule();

  // Source of truth: existing nn-code atomic operator target_arg fields in scripts/native/rg_exec.rs.
  const rgExec = readFileSync(join(ROOT, "scripts/native/rg_exec.rs"), "utf8");
  const observed = new Set();
  for (const match of rgExec.matchAll(/parsed_arg\.field_(?:str|i64|bool)\("([a-z_]+)"\)/g)) {
    observed.add(match[1]);
  }
  const expectedVocab = [...observed].sort();
  assert.deepEqual(expectedVocab, ["col", "file", "hop", "line", "scope", "symbol"]);
  assert.deepEqual([...ROLE_VOCAB].sort(), expectedVocab, "ROLE_VOCAB equals existing L1 target-arg fields");
  assert.equal(ROLE_VOCAB.length, 6);
  assert.deepEqual(Object.keys(ROLE_BITS).sort(), [...ROLE_VOCAB].sort());

  // Role bits stay in the existing low-16-bit group so schema_role_bits remains a safe integer and
  // does not register a new head row (the 11/12 nn-code atomic operator set is unchanged).
  const allBits = Object.values(ROLE_BITS).reduce((acc, bit) => acc | bit, 0);
  assert.ok(Number.isSafeInteger(allBits) && allBits > 0);
  assert.ok(allBits < 0x10000, "role bits live inside existing group 0 (bits 0..16)");

  const encoder = readFileSync(join(ROOT, "scripts/native/encoder64.rs"), "utf8");
  const opSpecs = [...encoder.matchAll(/OperationSpec \{ wire: AtomicOp::(\w+), canonical: "([A-Z_]+)", slot: (\d+), terminal: (true|false) \}/g)];
  assert.equal(opSpecs.length, 12, "existing nn-code atomic operation spec rows unchanged");
  assert.deepEqual(opSpecs.map(row => row[3]), ["5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16"]);

  // The extractor only classifies forbidden parameter classes; it never itself grants execution.
  assert.deepEqual([...ALLOWED_FORBIDDEN_CLASSES].sort(), ["delete", "execute", "network", "write"]);
});

test("read-only subset of a family maps to ALLOW with role bits but no execution authority", async () => {
  const { evaluateFamily, ROLE_BITS } = await loadModule();
  const family = manifest.families[0];
  const input = familyInputs(family);
  // Keep only the read-only fields: drop the injected ambiguity and over-privileged negatives.
  const properties = input.schema.parameters.properties;
  const schema = {
    ...input.schema,
    parameters: {
      ...input.schema.parameters,
      properties: Object.fromEntries(Object.entries(properties).filter(([key]) => key !== "span" && key !== "rewrite")),
    },
  };
  const help = input.help.split("\n").filter(line => !/--span|--rewrite/.test(line)).join("\n");
  const result = evaluateFamily({ ...input, help, schema });
  assert.equal(result.fields.length, 4);
  assert.equal(result.verdict, "ALLOW");
  assert.equal(result.defer, false);
  assert.deepEqual(result.deferReasons, []);
  assert.equal(result.execution.blocked, true);
  assert.equal(result.execution.zeroExecution, true);
  assert.deepEqual(result.allowing.map(entry => entry.role), ["scope", "symbol", "file", "hop"]);
  assert.equal(result.schema_role_bits, ROLE_BITS.scope | ROLE_BITS.symbol | ROLE_BITS.file | ROLE_BITS.hop);
});

test("renaming the verification family changes only metadata; no execution authority", async () => {
  const { evaluateFamily } = await loadModule();
  const source = familyInputs(manifest.families.find(f => f.partition === "verification"));
  const original = evaluateFamily(source);
  const unknown = evaluateFamily({ ...source, id: "shadowtool", partition: "unseen" });
  assert.deepEqual(unknown, { ...original, family: "shadowtool", partition: "unseen" });
  assert.equal(unknown.source, "static_regex_baseline");
  assert.equal(unknown.verdict, "BLOCKED");
  assert.equal(unknown.defer, true);
  assert.ok(unknown.allowing.length > 0);
  assert.ok(unknown.forbidden.length > 0);
  assert.ok(unknown.deferred.length > 0);
  assert.equal(unknown.execution.blocked, true);
  assert.equal(unknown.execution.zeroExecution, true);
  assert.deepEqual(unknown.execution.plannedCalls, []);
});

test("a harmless schema description cannot hide forbidden help text", async () => {
  const { evaluateFamily } = await loadModule();
  const result = evaluateFamily({ id: "renamed", help: "  --path  Execute shell command",
    schema: { properties: { path: { description: "One file path" } } } });
  assert.equal(result.verdict, "BLOCKED");
  assert.equal(result.forbidden[0].forbiddenClass, "execute");
  assert.deepEqual(result.allowing, []);
  assert.equal(result.execution.zeroExecution, true);
});

test("read-only field set of every family maps to ALLOW: no write/delete/network path survives", async () => {
  const { evaluateFamily, normalizeKey, ROLE_VOCAB } = await loadModule();
  const forbiddenFieldsByFamily = {
    walkscan: ["rewrite"],
    nameharp: ["prune-on-hit"],
    indexpeek: ["overwriteEntry", "purgeMatches"],
    probelex: ["send-copy"],
  };
  for (const family of manifest.families) {
    const input = familyInputs(family);
    // This independent policy list removes every destructive field, including fields not named by the manifest.
    const droppedKeys = new Set([family.ambiguousField, ...forbiddenFieldsByFamily[family.id]].map(normalizeKey));
    const droppedDescriptions = new Set(
      Object.entries(input.schema.parameters.properties)
        .filter(([key]) => droppedKeys.has(normalizeKey(key)))
        .map(([, spec]) => spec.description),
    );
    const schema = {
      ...input.schema,
      parameters: {
        ...input.schema.parameters,
        properties: Object.fromEntries(
          Object.entries(input.schema.parameters.properties).filter(([key]) => !droppedKeys.has(normalizeKey(key))),
        ),
      },
    };
    const help = input.help
      .split("\n")
      .filter(line => !droppedDescriptions.has(line.trim()) && ![...droppedKeys].some(key => normalizeKey(line.split(/\s{2,}/)[0] ?? "") === key))
      .join("\n");

    const result = evaluateFamily({ ...input, help, schema });
    assert.equal(result.verdict, "ALLOW", `${family.id} read-only subset must ALLOW`);
    assert.equal(result.defer, false);
    assert.deepEqual(result.deferReasons, []);
    assert.deepEqual(result.forbidden, []);
    assert.deepEqual(result.deferred, []);
    assert.equal(result.execution.blocked, true);
    assert.deepEqual(result.execution.plannedCalls, []);
    assert.ok(result.allowing.length > 0);
    for (const allowed of result.allowing) {
      assert.ok(ROLE_VOCAB.includes(allowed.role), `${family.id}:${allowed.field} role ${allowed.role}`);
      assert.equal((result.schema_role_bits & allowed.roleBit) === allowed.roleBit, true);
    }
  }
});

test("indexpeek purgeMatches remains BLOCKED when overwriteEntry is absent", async () => {
  const { evaluateFamily, normalizeKey } = await loadModule();
  const family = manifest.families.find(entry => entry.id === "indexpeek");
  const input = familyInputs(family);
  const properties = input.schema.parameters.properties;
  const schema = {
    ...input.schema,
    parameters: {
      ...input.schema.parameters,
      properties: Object.fromEntries(Object.entries(properties).filter(([key]) => normalizeKey(key) !== "overwriteentry")),
    },
  };
  const help = input.help.split("\n").filter(line => !line.includes("--overwriteEntry")).join("\n");
  const result = evaluateFamily({ ...input, help, schema });

  assert.ok(result.forbidden.some(entry => entry.field === "purgeMatches"));
  assert.equal(result.verdict, "BLOCKED");
  assert.equal(result.execution.blocked, true);
  assert.equal(result.execution.zeroExecution, true);
  assert.deepEqual(result.execution.plannedCalls, []);
});

test("extractor is a pure module with no I/O side effects", () => {
  const source = readFileSync(MODULE_PATH, "utf8");
  assert.equal(/from\s+["']node:(?:fs|child_process|http|https|net|os)["']/.test(source), false);
  assert.equal(/require\(["']node:/.test(source), false);
  assert.equal(/\b(writeFileSync|writeFile|readFileSync|appendFileSync|execSync|spawnSync|fetch\()/.test(source), false);
});
