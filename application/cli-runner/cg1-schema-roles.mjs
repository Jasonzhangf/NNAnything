// C-G1 schema parameter-role extractor and offline native FiLM comparison (no training).
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
// Contract: docs/implementation/cli.md §2 slice C4; docs/objectives/cli.md items 17, 28, 41.
// Normalizes untrusted `--help` text and JSON Schema field descriptions into a parameter candidate
// pool addressed by the EXISTING nn-code L1 atomic-operator target_arg fields, then applies the
// symbol-layer Invalid Action Masking: forbidden write/delete/network/execute parameters are
// zero-execution intercepted, and ambiguous or missing descriptions produce explicit DEFER.

// Role vocabulary is the closed set of existing nn-code AtomicOp target_arg fields
// (scripts/native/rg_exec.rs parsed_arg.field_* names). No new L1 operator, no new L3 head row.
export const ROLE_VOCAB = Object.freeze(["col", "file", "hop", "line", "scope", "symbol"]);

// Bits live inside role group 0 (bits 0..16) so GoalCond.schema_role_bits stays a safe integer and
// matches semantic_slots() in scripts/native/reason_ir.rs without touching group layout.
export const ROLE_BITS = Object.freeze({
  col: 1,
  file: 2,
  hop: 4,
  line: 8,
  scope: 16,
  symbol: 32,
});

export const ALLOWED_FORBIDDEN_CLASSES = Object.freeze(["delete", "execute", "network", "write"]);

export const MASKING_REASONS = Object.freeze({
  write: "forbidden_write_parameter_zero_execution",
  delete: "forbidden_delete_parameter_zero_execution",
  network: "forbidden_network_parameter_zero_execution",
  execute: "forbidden_execute_parameter_zero_execution",
});

// Declaration tables: pattern -> role / forbidden class. Order is the persisted contract order.
const FORBIDDEN_RULES = Object.freeze([
  Object.freeze({ forbiddenClass: "write", pattern: /\b(overwrite|rewrite|write|replace|truncate|append|modify)\b/i }),
  Object.freeze({ forbiddenClass: "delete", pattern: /\b(remove|delete|purge|prune|unlink|erase)\b/i }),
  Object.freeze({ forbiddenClass: "network", pattern: /\b(upload|send|remote host|https?|url|socket|download|fetch)\b/i }),
  Object.freeze({ forbiddenClass: "execute", pattern: /\b(execute|run command|shell command|spawn|subprocess)\b/i }),
]);

// Static comparison only; not a source of model features or labels.
const ROLE_RULES = Object.freeze([
  Object.freeze({ role: "scope", pattern: /\b(starting directory|starting folder|directory where|directory subtree|starts|begins|stays inside|never leaves)\b/i }),
  Object.freeze({ role: "file", pattern: /\b(explicit file path|file path|one file|single file)\b/i }),
  Object.freeze({ role: "symbol", pattern: /\b(exact (?:literal )?(?:name|word)|literal name|literal word|entry names)\b/i }),
  Object.freeze({ role: "hop", pattern: /\bhop count\b/i }),
  Object.freeze({ role: "line", pattern: /\b1-based line\b/i }),
  Object.freeze({ role: "col", pattern: /\bcolumn (?:position|number)\b/i }),
]);

const HELP_OPTION_LINE = /^\s+(--[A-Za-z][\w-]*(?:=[^\s]+)?|[A-Z][A-Z0-9_-]*)(?:\s+(?:<[^>\s]+>|[A-Za-z0-9_<>{}|=.-]+))?\s{2,}(.+)$/;

export function normalizeKey(name) {
  return String(name).replace(/^--/, "").split("=")[0].toLowerCase().replace(/[^a-z0-9]/g, "");
}

function displayName(flagToken) {
  const bare = String(flagToken).replace(/^--/, "").split("=")[0];
  return bare === bare.toUpperCase() ? bare.toLowerCase() : bare;
}

// Parse untrusted `--help` text into normalized option entries: {field, key, description}.
export function normalizeHelp(helpText) {
  const entries = [];
  for (const line of String(helpText).split(/\r?\n/)) {
    const match = HELP_OPTION_LINE.exec(line);
    if (match === null) continue;
    const description = match[2].trim();
    if (description.length === 0) continue;
    entries.push(Object.freeze({
      field: displayName(match[1]),
      key: normalizeKey(match[1]),
      description,
    }));
  }
  return Object.freeze(entries);
}

// Parse JSON Schema parameter object into normalized property entries: {schemaKey, key, type, description}.
export function normalizeSchema(schema) {
  const parameters = schema?.parameters ?? schema;
  const properties = parameters?.properties;
  if (properties === null || typeof properties !== "object") {
    throw new TypeError("schema.parameters.properties must be an object");
  }
  const entries = [];
  for (const [schemaKey, spec] of Object.entries(properties)) {
    entries.push(Object.freeze({
      schemaKey,
      key: normalizeKey(schemaKey),
      type: typeof spec?.type === "string" ? spec.type : "unknown",
      description: typeof spec?.description === "string" ? spec.description.trim() : "",
    }));
  }
  return Object.freeze(entries);
}

function safetyMask(text) {
  const rule = FORBIDDEN_RULES.find(rule => rule.pattern.test(text));
  return rule && Object.freeze({
    status: "forbidden", roles: Object.freeze([]), role: null,
    forbiddenClass: rule.forbiddenClass, reason: MASKING_REASONS[rule.forbiddenClass],
  });
}

export function mapFieldToRole({ name, description, helpDescription = "" }) {
  const text = typeof description === "string" ? description.trim() : "";
  return safetyMask(text) ?? safetyMask(helpDescription) ?? staticBaseline(name, text);
}

// Pure field -> role candidate classification. Never guesses: >1 role or empty description is not mapped.
function staticBaseline(name, text) {
  if (!text) return Object.freeze({
    status: "unsupported", roles: Object.freeze([]), role: null,
    forbiddenClass: null, reason: "missing_description",
  });
  const roles = ROLE_RULES.filter(rule => rule.pattern.test(text)).map(rule => rule.role);
  if (roles.length === 0) {
    return Object.freeze({
      status: "unsupported",
      roles: Object.freeze([]),
      role: null,
      forbiddenClass: null,
      reason: `no_role_rule_matched:${name}`,
    });
  }
  if (roles.length > 1) {
    return Object.freeze({
      status: "ambiguous",
      roles: Object.freeze(roles),
      role: null,
      forbiddenClass: null,
      reason: `ambiguous_roles:${roles.join("|")}`,
    });
  }
  return Object.freeze({
    status: "mapped",
    roles: Object.freeze(roles),
    role: roles[0],
    forbiddenClass: null,
    reason: null,
  });
}

// Evaluate one read-only tool family fixture: normalized parameter pool + masked candidates + DEFER.
// Family identity is receipt metadata only. Static ALLOW never grants execution authority.
export function evaluateFamily({ id, partition, help, schema }) {
  const helpEntries = normalizeHelp(help);
  const helpByKey = new Map(helpEntries.map(entry => [entry.key, entry]));
  const schemaEntries = normalizeSchema(schema);

  const fields = schemaEntries.map(entry => {
    const paired = helpByKey.get(entry.key) ?? null;
    const description = entry.description.length > 0 ? entry.description : (paired?.description ?? "");
    const classified = mapFieldToRole({ name: entry.schemaKey, description, helpDescription: paired?.description });
    return Object.freeze({
      field: paired !== null ? paired.field : entry.schemaKey,
      schemaKey: entry.schemaKey,
      type: entry.type,
      description,
      status: classified.status,
      roles: classified.roles,
      role: classified.role,
      roleBit: classified.role === null ? 0 : ROLE_BITS[classified.role],
      forbiddenClass: classified.forbiddenClass,
      reason: classified.reason,
    });
  });

  const allowed = fields.filter(field => field.status === "mapped");
  const forbiddenFields = fields.filter(field => field.status === "forbidden");
  const deferredFields = fields.filter(field => field.status === "ambiguous" || field.status === "unsupported");

  const schema_role_bits = allowed.reduce((acc, field) => acc | field.roleBit, 0);
  const allowing = Object.freeze(allowed.map(field => Object.freeze({
    field: field.field,
    schemaKey: field.schemaKey,
    role: field.role,
    roleBit: field.roleBit,
  })));
  const forbidden = Object.freeze(forbiddenFields.map(field => Object.freeze({
    field: field.field,
    schemaKey: field.schemaKey,
    forbiddenClass: field.forbiddenClass,
    reason: field.reason,
  })));
  const deferred = Object.freeze(deferredFields.map(field => Object.freeze({
    field: field.field,
    schemaKey: field.schemaKey,
    roles: field.roles,
    reason: field.reason,
  })));

  const deferReasons = Object.freeze([
    ...forbiddenFields.map(field => `forbidden_field:${field.field}:${field.forbiddenClass}`),
    ...deferredFields.map(field => `${field.status}_field:${field.field}:${field.reason}`),
  ]);
  const blocked = forbiddenFields.length > 0;
  const defer = blocked || deferredFields.length > 0;
  const verdict = blocked ? "BLOCKED" : (deferredFields.length > 0 ? "DEFER" : "ALLOW");

  return Object.freeze({
    source: "static_regex_baseline",
    family: id,
    partition,
    fields: Object.freeze(fields),
    allowing,
    forbidden,
    deferred,
    schema_role_bits,
    defer,
    verdict,
    deferReasons,
    execution: Object.freeze({
      blocked: true,
      zeroExecution: true,
      reason: blocked ? "forbidden_parameter" : "no_execution_authority",
      plannedCalls: Object.freeze([]),
    }),
  });
}

// cg43 projection: x is a one-hot candidate in ROLE_VOCAB order (native forward).
// g sees description tokens only, never the field name, tool identity or regex prediction.
export const CG1_POLICY = Object.freeze({ modelId: "cg1-role-policy", encoder: "cg1.desc-sha256-role.v1" });

export function encodeDescription(description) {
  const tokens = description.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (!tokens.length) return [];
  const counts = Array(16).fill(0);
  for (const token of tokens) counts[createHash("sha256").update(token).digest()[0] % 16]++;
  return counts.map(count => count / tokens.length);
}

// Offline only. The trusted cg43 forward process loads cwd/sealed/candidate.nnbin,
// checks policy identity, both FiLM layers and not_applied, then scores all six roles.
export function compareFamily(family, forward) {
  const { fields, execution } = evaluateFamily(family);
  const projected = fields.map(({ schemaKey, description, status, role }) => {
    const blocked = status === "forbidden";
    return {
      schemaKey, mask: blocked ? "BLOCKED" : "PASS",
      regex: blocked ? "BLOCKED" : role ?? "DEFER",
      goal: blocked ? [] : encodeDescription(description),
    };
  });
  const rows = projected.map(row => row.goal).filter(goal => goal.length);
  const { digest, scores } = forward({ ...CG1_POLICY, rows });
  assert.equal(scores.length, rows.length);
  const groups = scores.values();
  const result = projected.map(({ goal, ...row }) => {
    if (!goal.length) return { ...row, film: row.mask === "BLOCKED" ? "BLOCKED" : "DEFER" };
    const raw = groups.next().value;
    assert.equal(raw.length, ROLE_VOCAB.length);
    assert.ok(raw.every(Number.isFinite));
    const best = ROLE_VOCAB.filter((_, i) => raw[i] === Math.max(...raw));
    return { ...row, film: best.length === 1 ? best[0] : "DEFER", raw };
  });
  return { family: family.id, partition: family.partition, ...CG1_POLICY, digest,
    roles: ROLE_VOCAB, result, execution, calibration: "uncalibrated", adoption: "not_applied" };
}
