// Pass 1: contract fields, role bits, attributes, goal slots, constructors.
export const CANDIDATE_IR_FIELDS = Object.freeze([
  "cand_id",
  "role_bits",
  "attr_vec",
  "missing_mask",
  "norm_box",
  "container_id",
  "legal_ops",
]);
export const GOAL_COND_FIELDS = Object.freeze(["goal_vec", "schema_role_bits"]);
export const GOAL_VEC_DIM = 16;
export const PARTITIONS = Object.freeze(["train", "dev", "verification"]);
export const CATEGORIES = Object.freeze([
  "form_same_geometry",
  "card_same_name_button",
  "search_self_binding",
]);

// Role bits stay below bit 48 so every mask is a safe JSON integer.
export const ROLE_BITS = Object.freeze({
  input: 1,
  password_input: 2,
  search_input: 4,
  button: 65536,
  link: 131072,
  control_unknown: 262144,
  result_item: 4294967296,
  status_indicator: 8589934592,
  card_container: 17179869184,
});

export const ROLE_GROUPS = Object.freeze([
  Object.freeze({ group: 0, bit_range: [0, 16], roles: Object.freeze(["input", "password_input", "search_input"]) }),
  Object.freeze({ group: 1, bit_range: [16, 32], roles: Object.freeze(["button", "link", "control_unknown"]) }),
  Object.freeze({ group: 2, bit_range: [32, 48], roles: Object.freeze(["result_item", "status_indicator", "card_container"]) }),
  Object.freeze({ group: 3, bit_range: [48, 64], roles: Object.freeze([]) }),
]);

export const ATTR_NAMES = Object.freeze([
  "focused",
  "value_present",
  "disabled",
  "label_associated",
  "text_visible",
  "anchor_active",
  "has_more",
  "collection_complete",
  "loading",
  "terminal_source",
  "result_new",
  "result_stale",
  "foreground_exposed",
  "keyboard_focusable",
]);

export const GOAL_SLOT_NAMES = Object.freeze([
  "fill_account",
  "fill_password",
  "submit_form",
  "click_card_button",
  "bind_search_input",
  "write_search_query",
  "confirm_new_results",
  "confirm_terminal",
  "observe_loading",
  "target_card_slot_0",
  "target_card_slot_1",
  "target_card_slot_2",
  "target_card_slot_3",
  "target_card_active_anchor",
  "require_explicit_end_evidence",
  "unknown_not_achieved",
]);

export const LEGAL_OPS = Object.freeze([
  "click",
  "type",
  "hover",
  "scroll",
  "wait",
  "extract",
  "navigate",
  "stop_achieved",
  "pause_needs_human",
  "stop_unachievable",
]);

const ROLE_BY_BIT = new Map(Object.entries(ROLE_BITS).map(([name, bits]) => [bits, name]));

export function roleName(bits) {
  const name = ROLE_BY_BIT.get(bits);
  if (!name) throw new Error(`unknown role_bits ${bits}`);
  return name;
}

function quantize(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`non-finite ${label}: ${value}`);
  }
  return Math.round(value * 1e4) / 1e4;
}

export function makeCandidate({ candId, role, container, box, attrs = {}, ops = [] }) {
  if (!Object.prototype.hasOwnProperty.call(ROLE_BITS, role)) {
    throw new Error(`unknown role ${role} for ${candId}`);
  }
  if (!Array.isArray(box) || box.length !== 4) {
    throw new Error(`norm_box must have 4 entries for ${candId}`);
  }
  const norm_box = box.map((value, axis) => quantize(value, `${candId} box axis ${axis}`));
  if (norm_box[0] < 0 || norm_box[0] > 1 || norm_box[1] < 0 || norm_box[1] > 1) {
    throw new Error(`box origin outside container for ${candId}: ${JSON.stringify(norm_box)}`);
  }
  if (norm_box[2] <= 0 || norm_box[2] > 1 || norm_box[3] <= 0 || norm_box[3] > 1) {
    throw new Error(`box extent invalid for ${candId}: ${JSON.stringify(norm_box)}`);
  }
  if (norm_box[0] + norm_box[2] > 1 || norm_box[1] + norm_box[3] > 1) {
    throw new Error(`box exceeds container for ${candId}: ${JSON.stringify(norm_box)}`);
  }
  for (const op of ops) {
    if (!LEGAL_OPS.includes(op)) throw new Error(`unknown legal op ${op} for ${candId}`);
  }
  for (const name of Object.keys(attrs)) {
    if (!ATTR_NAMES.includes(name)) throw new Error(`unknown attr ${name} for ${candId}`);
  }
  const attr_vec = [];
  const missing_mask = [];
  for (const name of ATTR_NAMES) {
    if (Object.prototype.hasOwnProperty.call(attrs, name)) {
      const value = attrs[name];
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`non-finite attr ${name} for ${candId}: ${value}`);
      }
      attr_vec.push(value);
      missing_mask.push(false);
    } else {
      attr_vec.push(null);
      missing_mask.push(true);
    }
  }
  return {
    cand_id: candId,
    role_bits: ROLE_BITS[role],
    attr_vec,
    missing_mask,
    norm_box,
    container_id: container,
    legal_ops: [...ops],
  };
}

export function attrValue(candidate, name) {
  const index = ATTR_NAMES.indexOf(name);
  if (index < 0) throw new Error(`unknown attr ${name}`);
  return candidate.missing_mask[index] ? null : candidate.attr_vec[index];
}

export function goalSlotValue(goal, slot) {
  const index = GOAL_SLOT_NAMES.indexOf(slot);
  if (index < 0) throw new Error(`unknown goal slot ${slot}`);
  return goal.goal_vec[index];
}

export function makeGoal(slots, schemaRoles) {
  const goal_vec = new Array(GOAL_VEC_DIM).fill(0);
  for (const slot of slots) {
    const index = GOAL_SLOT_NAMES.indexOf(slot);
    if (index < 0) throw new Error(`unknown goal slot ${slot}`);
    if (goal_vec[index] === 1) throw new Error(`duplicate goal slot ${slot}`);
    goal_vec[index] = 1;
  }
  let mask = 0n;
  for (const role of schemaRoles) {
    if (!Object.prototype.hasOwnProperty.call(ROLE_BITS, role)) {
      throw new Error(`unknown schema role ${role}`);
    }
    mask |= BigInt(ROLE_BITS[role]);
  }
  const schema_role_bits = Number(mask);
  if (!Number.isSafeInteger(schema_role_bits)) {
    throw new Error("schema_role_bits exceeds safe integer range");
  }
  return { goal_vec, schema_role_bits };
}
