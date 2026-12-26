import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ATTR_NAMES,
  CANDIDATE_IR_FIELDS,
  GOAL_COND_FIELDS,
  GOAL_VEC_DIM,
  LEGAL_OPS,
  PARTITIONS,
  CATEGORIES,
  ROLE_BITS,
  attrValue,
  goalSlotValue,
} from "./fixtures/s1-browser-competitive/ir.mjs";
import { buildDataset, SCHEMA } from "./fixtures/s1-browser-competitive/dataset.mjs";
import { serializeManifest } from "./fixtures/s1-browser-competitive/generate.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureDir = join(here, "fixtures/s1-browser-competitive");

const dataset = buildDataset({ scale: 1 });
const manifest = dataset.manifest;
const manifestText = serializeManifest(manifest);

function groupById(id) {
  const group = manifest.groups.find(item => item.group_id === id);
  assert.ok(group, `group ${id} referenced by a counterfactual pair must exist in the manifest`);
  return group;
}

function stateOf(group, stateId) {
  const state = group.states.find(item => item.state_id === stateId);
  assert.ok(state, `state ${stateId} must exist in group ${group.group_id}`);
  return state;
}

function partitionsHolding(familyId) {
  const family = manifest.families.find(item => item.family_id === familyId);
  assert.ok(family, `family ${familyId} must exist in the manifest`);
  const groupPartitions = new Set(
    manifest.groups.filter(group => group.family_id === familyId).map(group => group.partition),
  );
  return { familyPartition: family.partition, groupPartitions };
}

test("manifest on disk is byte-identical to the deterministic rebuild", async () => {
  const onDisk = await readFile(join(fixtureDir, "manifest.json"), "utf8");
  assert.equal(onDisk, manifestText, "manifest.json must be reproducible from dataset.mjs");
  assert.equal(serializeManifest(buildDataset({ scale: 1 }).manifest), manifestText);
  assert.equal(manifest.schema, SCHEMA);
});

test("family-level split has zero leakage across train/dev/verification", () => {
  const seen = new Map();
  for (const family of manifest.families) {
    assert.ok(PARTITIONS.includes(family.partition), `family ${family.family_id} partition must be valid`);
    const prior = seen.get(family.family_id);
    if (prior) {
      assert.equal(prior, family.partition, `family ${family.family_id} appears in two partitions`);
    }
    seen.set(family.family_id, family.partition);

    const { familyPartition, groupPartitions } = partitionsHolding(family.family_id);
    for (const partition of groupPartitions) {
      assert.equal(
        partition,
        familyPartition,
        `group of family ${family.family_id} leaks into partition ${partition}`,
      );
    }
    for (const groupId of family.group_ids) {
      const group = groupById(groupId);
      assert.equal(group.family_id, family.family_id);
      assert.equal(group.partition, family.partition);
      assert.equal(group.source_family, family.family_id);
    }
  }

  // No layout template is shared across partitions: every family renders its own HTML set.
  const htmlToFamilies = new Map();
  for (const family of manifest.families) {
    for (const html of family.html) {
      assert.ok(!htmlToFamilies.has(html), `fixture ${html} reused by more than one family`);
      htmlToFamilies.set(html, family.family_id);
    }
  }
  assert.equal(htmlToFamilies.size, manifest.families.reduce((total, f) => total + f.html.length, 0));

  // Every partition carries a non-empty mixed family set.
  for (const partition of PARTITIONS) {
    const families = manifest.families.filter(family => family.partition === partition);
    assert.ok(families.length >= 3, `partition ${partition} must hold at least 3 families`);
    const partitionsOfFamilies = new Set(families.map(family => family.partition));
    assert.deepEqual([...partitionsOfFamilies], [partition]);
  }
});

test("every partition is non-empty for all three competition categories", () => {
  for (const partition of PARTITIONS) {
    const groups = manifest.groups.filter(group => group.partition === partition);
    assert.ok(groups.length > 0, `partition ${partition} must contain groups`);
    for (const category of CATEGORIES) {
      const familiesInCategory = manifest.families.filter(
        family => family.partition === partition && family.category === category,
      );
      const groupsInCategory = groups.filter(group => group.category === category);
      assert.ok(
        familiesInCategory.length >= 1,
        `partition ${partition} must contain category ${category}`,
      );
      assert.ok(groupsInCategory.length >= 1);
      for (const group of groupsInCategory) {
        assert.ok(group.candidates.length >= 2, `group ${group.group_id} must be competitive`);
      }
    }
  }

  // >= 3 independent layout families per category overall.
  for (const category of CATEGORIES) {
    const families = manifest.families.filter(family => family.category === category);
    assert.ok(families.length >= 3, `category ${category} needs at least 3 independent layouts`);
    const htmlSets = new Set(families.map(family => family.html.join("|")));
    assert.equal(htmlSets.size, families.length, `category ${category} layouts must be distinct`);
  }

  // Counterfactual Goal-flip pairs exist for every category inside every partition.
  const categoryOfGroup = new Map(manifest.groups.map(group => [group.group_id, group.category]));
  for (const partition of PARTITIONS) {
    for (const category of CATEGORIES) {
      const count = manifest.counterfactual_pairs.filter(pair => {
        const group = groupById(pair.a.group_id);
        return group.partition === partition && categoryOfGroup.get(pair.a.group_id) === category;
      }).length;
      assert.ok(count > 0, `partition ${partition} category ${category} needs counterfactual pairs`);
    }
  }
});

test("category 1 family: account/password share identical geometry in every layout", () => {
  const families = manifest.groups.filter(group => group.category === "form_same_geometry");
  assert.ok(families.length >= 3);
  for (const group of families) {
    const account = group.candidates.find(candidate => candidate.cand_id === "account");
    const password = group.candidates.find(candidate => candidate.cand_id === "password");
    assert.ok(account && password);
    assert.equal(account.role_bits, ROLE_BITS.input);
    assert.equal(password.role_bits, ROLE_BITS.password_input);
    assert.deepEqual(
      [account.norm_box[0], account.norm_box[2], account.norm_box[3]],
      [password.norm_box[0], password.norm_box[2], password.norm_box[3]],
      "x, w and h must match for account/password",
    );
    assert.equal(account.container_id, password.container_id);
    const submit = group.candidates.find(candidate => candidate.cand_id === "submit");
    assert.ok(submit && submit.role_bits === ROLE_BITS.button);

    // Label-side variant: unobserved label association stays masked, never filled with false.
    if (group.family_id === "form-sided-label-dev") {
      assert.equal(attrValue(account, "label_associated"), 1);
      assert.equal(attrValue(password, "label_associated"), 1);
    } else {
      assert.equal(attrValue(account, "label_associated"), null);
      assert.equal(attrValue(password, "label_associated"), null);
      assert.equal(account.missing_mask[ATTR_NAMES.indexOf("label_associated")], true);
    }
  }
});

test("category 2 family: 2-4 cards carry the same button text, differentiated only by anchor/container", () => {
  const groups = manifest.groups.filter(group => group.category === "card_same_name_button");
  const families = new Set(groups.map(group => group.family_id));
  assert.ok(families.size >= 3, "at least 3 independent card layouts");

  for (const group of groups) {
    assert.ok(group.card_count >= 2 && group.card_count <= 4, `card_count ${group.card_count}`);
    const buttons = group.candidates.filter(candidate => candidate.role_bits === ROLE_BITS.button);
    assert.equal(buttons.length, group.card_count, "each card carries one button");
    for (const button of buttons) {
      assert.ok(button.container_id.startsWith("card_"));
      assert.ok(button.legal_ops.includes("click"));
    }
    const containers = new Set(buttons.map(button => button.container_id));
    assert.equal(containers.size, group.card_count, "buttons belong to distinct card containers");

    // Only one anchor is active; the flip of the anchor changes the gold index.
    const activeAnchors = group.candidates.filter(
      candidate =>
        candidate.role_bits === ROLE_BITS.status_indicator && attrValue(candidate, "anchor_active") === 1,
    );
    assert.equal(activeAnchors.length, 1);
    const anchorOfGold = activeAnchors[0].container_id;

    const anchorState = stateOf(group, `${group.group_id}__anchor_binding`);
    const goldCandidate = group.candidates[anchorState.gold_idx];
    assert.equal(goldCandidate.container_id, anchorOfGold, "anchor state must pick the active card button");
    assert.equal(goalSlotValue(anchorState.goal, "target_card_active_anchor"), 1);

    // One container-attribution state per other card: same verb, same legal pool, different container.
    const containerStates = group.states.filter(state => state.state_id.includes("__container_binding_slot"));
    const exposedOtherButtons = buttons.filter(
      button =>
        button.cand_id !== goldCandidate.cand_id && attrValue(button, "foreground_exposed") === 1,
    );
    assert.equal(
      containerStates.length,
      exposedOtherButtons.length,
      "every exposed non-active card must carry its own container-attribution state",
    );
    assert.ok(containerStates.length >= 1);
    const seenContainers = new Set();
    for (const state of containerStates) {
      assert.equal(goalSlotValue(state.goal, "click_card_button"), 1, "both states bind the same action verb");
      assert.equal(state.goal.schema_role_bits, anchorState.goal.schema_role_bits, "schema stays the same role");
      const containerGold = group.candidates[state.gold_idx];
      assert.ok(containerGold.container_id !== anchorOfGold, "container state must pick a different card button");
      assert.equal(containerGold.role_bits, ROLE_BITS.button);
      assert.deepEqual(state.legal_mask_pool, anchorState.legal_mask_pool, "legal pool must stay identical");
      assert.ok(!seenContainers.has(containerGold.container_id));
      seenContainers.add(containerGold.container_id);
    }
    assert.equal(seenContainers.size, exposedOtherButtons.length);
    const coveredButtons = buttons.filter(button => attrValue(button, "foreground_exposed") === 0);
    for (const covered of coveredButtons) {
      assert.ok(
        !anchorState.legal_mask_pool.allowed_idx.includes(buttons.indexOf(covered) >= 0 ? group.candidates.indexOf(covered) : -1),
        "covered button must stay masked out",
      );
    }

    // Every competing button shares the same text; geometry only identifies the card.
    const mask = anchorState.legal_mask_pool.mask;
    const exposedAllowed = anchorState.legal_mask_pool.allowed_idx
      .map(index => group.candidates[index])
      .filter(candidate => candidate.role_bits === ROLE_BITS.button);
    assert.ok(exposedAllowed.length >= 2, "competing group needs at least two exposed same-name buttons");
    assert.equal(mask.filter(Boolean).length, anchorState.legal_mask_pool.allowed_idx.length);
  }
});

test("category 3 family: search self-binding has distractor input, old/new results and 6A/6B end states", () => {
  const groups = manifest.groups.filter(group => group.category === "search_self_binding");
  const families = new Set(groups.map(group => group.family_id));
  assert.ok(families.size >= 3, "at least 3 independent search layouts");

  for (const familyId of families) {
    const pair = groups.filter(group => group.family_id === familyId);
    assert.equal(pair.length, 2, `family ${familyId} must hold a 6A and a 6B group`);
    const loadingGroup = pair.find(group => group.group_id.endsWith("__6a"));
    const terminalGroup = pair.find(group => group.group_id.endsWith("__6b"));
    assert.ok(loadingGroup && terminalGroup);

    for (const group of [loadingGroup, terminalGroup]) {
      const ids = new Set(group.candidates.map(candidate => candidate.cand_id));
      for (const required of ["site_input", "search_input", "submit_btn", "old_results", "new_results", "status_indicator"]) {
        assert.ok(ids.has(required), `group ${group.group_id} misses ${required}`);
      }
      assert.equal(
        group.candidates.find(candidate => candidate.cand_id === "search_input").role_bits,
        ROLE_BITS.search_input,
      );
      assert.equal(
        group.candidates.find(candidate => candidate.cand_id === "site_input").role_bits,
        ROLE_BITS.input,
      );
      const bind = stateOf(group, "bind_search_input");
      assert.equal(group.candidates[bind.gold_idx].cand_id, "search_input");
      assert.ok(
        bind.legal_mask_pool.allowed_idx.includes(
          group.candidates.findIndex(candidate => candidate.cand_id === "site_input"),
        ),
        "the header distractor must be a legal competing candidate",
      );
      const confirm = stateOf(group, "confirm_new_results");
      assert.equal(group.candidates[confirm.gold_idx].cand_id, "new_results");
    }

    const loadingStatus = loadingGroup.candidates.find(candidate => candidate.cand_id === "status_indicator");
    const terminalStatus = terminalGroup.candidates.find(candidate => candidate.cand_id === "status_indicator");
    assert.equal(attrValue(loadingStatus, "loading"), 1);
    assert.equal(attrValue(loadingStatus, "terminal_source"), 0);
    assert.equal(attrValue(loadingStatus, "collection_complete"), 0);
    assert.equal(attrValue(terminalStatus, "loading"), 0);
    assert.equal(attrValue(terminalStatus, "terminal_source"), 1);
    assert.equal(attrValue(terminalStatus, "collection_complete"), 1);

    const observe = stateOf(loadingGroup, "observe_loading");
    assert.equal(observe.expected_disposition, "unknown_loading");
    assert.equal(goalSlotValue(observe.goal, "unknown_not_achieved"), 1);
    const terminal = stateOf(terminalGroup, "confirm_terminal");
    assert.equal(terminal.expected_disposition, "achieved_terminal");
  }

  const contrasts = manifest.end_state_contrasts;
  assert.ok(contrasts.length >= 3, "every search layout family carries a 6A/6B contrast");
  for (const contrast of contrasts) {
    assert.equal(contrast.loading.expected_disposition, "unknown_loading");
    assert.equal(contrast.terminal.expected_disposition, "achieved_terminal");
    assert.ok(groupById(contrast.loading.group_id).partition === groupById(contrast.terminal.group_id).partition);
  }
});

test("counterfactual pairs keep identical geometry while flipping the Goal condition", () => {
  assert.ok(manifest.counterfactual_pairs.length > 0);

  const kindCounts = {};
  for (const pair of manifest.counterfactual_pairs) {
    kindCounts[pair.kind] = (kindCounts[pair.kind] ?? 0) + 1;

    const aGroup = groupById(pair.a.group_id);
    const bGroup = groupById(pair.b.group_id);
    assert.equal(aGroup.partition, bGroup.partition, `pair ${pair.pair_id} must stay in one partition`);

    const aState = stateOf(aGroup, pair.a.state_id);
    const bState = stateOf(bGroup, pair.b.state_id);
    assert.equal(aState.gold_idx, pair.a.gold_idx);
    assert.equal(bState.gold_idx, pair.b.gold_idx);
    assert.notEqual(aState.gold_idx, bState.gold_idx, `pair ${pair.pair_id} must flip gold`);
    assert.notEqual(aState.state_id, bState.state_id);

    // Opposite Goal: the goal vector must differ and the requested schema role must differ.
    const goalVecsDiffer = aState.goal.goal_vec.some((value, index) => value !== bState.goal.goal_vec[index]);
    assert.ok(goalVecsDiffer, `pair ${pair.pair_id} must flip goal_vec`);
    const aToB = aState.goal.goal_vec.filter((value, index) => value === 1 && bState.goal.goal_vec[index] === 0).length;
    const bToA = bState.goal.goal_vec.filter((value, index) => value === 1 && aState.goal.goal_vec[index] === 0).length;
    assert.ok(aToB > 0 && bToA > 0, `pair ${pair.pair_id} must flip goal slots in both directions`);
    // Same goal verb can still target different roles (schema) or different slot (card selection).
    const schemaFlipped = aState.goal.schema_role_bits !== bState.goal.schema_role_bits;
    const slotFlipped = aToB > 0 && bToA > 0;
    assert.ok(schemaFlipped || slotFlipped);

    // Identical geometry+attribute pool: no shortcut may distinguish the two states.
    assert.equal(pair.kind, "goal_only_flip");
    assert.equal(aGroup.group_id, bGroup.group_id);
    assert.equal(aGroup.candidates.length, bGroup.candidates.length);
    assert.deepEqual(aGroup.candidates, bGroup.candidates, "goal-only flip must share the exact candidate pool");
    const goldA = aGroup.candidates[aState.gold_idx];
    const goldB = aGroup.candidates[bState.gold_idx];
    assert.notEqual(goldA.cand_id, goldB.cand_id);
  }
  assert.deepEqual(Object.keys(kindCounts), ["goal_only_flip"]);

  // Anchor contrasts keep the Goal fixed and move the active anchor: geometry identical, gold flips.
  assert.ok(manifest.anchor_contrasts.length > 0, "card families must carry anchor-state contrasts");
  for (const contrast of manifest.anchor_contrasts) {
    const aGroup = groupById(contrast.a.group_id);
    const bGroup = groupById(contrast.b.group_id);
    assert.equal(aGroup.family_id, bGroup.family_id);
    assert.equal(aGroup.partition, bGroup.partition);
    assert.equal(aGroup.card_count, bGroup.card_count);
    assert.deepEqual(
      aGroup.candidates.map(candidate => [candidate.role_bits, candidate.norm_box, candidate.container_id]),
      bGroup.candidates.map(candidate => [candidate.role_bits, candidate.norm_box, candidate.container_id]),
      "anchor contrast keeps the layout geometry identical",
    );
    const aState = stateOf(aGroup, contrast.a.state_id);
    const bState = stateOf(bGroup, contrast.b.state_id);
    assert.deepEqual(aState.goal, bState.goal, "anchor contrast keeps the Goal fixed");
    assert.notEqual(contrast.a.gold_idx, contrast.b.gold_idx, "anchor contrast must flip the gold card");
  }
});

test("every candidate projects into the CandidateIR field contract with explicit missing masks", () => {
  const missingCounts = new Map();
  let totalCandidates = 0;

  for (const group of manifest.groups) {
    for (const candidate of group.candidates) {
      totalCandidates += 1;
      assert.deepEqual(Object.keys(candidate), [...CANDIDATE_IR_FIELDS]);
      assert.ok(typeof candidate.cand_id === "string" && candidate.cand_id.length > 0);
      assert.ok(Number.isSafeInteger(candidate.role_bits) && candidate.role_bits > 0);
      assert.ok(typeof candidate.container_id === "string" && candidate.container_id.length > 0);
      assert.ok(Array.isArray(candidate.legal_ops) && candidate.legal_ops.length > 0);
      for (const op of candidate.legal_ops) assert.ok(LEGAL_OPS.includes(op), `unknown op ${op}`);

      assert.equal(candidate.attr_vec.length, ATTR_NAMES.length);
      assert.equal(candidate.missing_mask.length, ATTR_NAMES.length);
      assert.equal(candidate.norm_box.length, 4);
      for (const value of candidate.norm_box) {
        assert.ok(Number.isFinite(value));
        assert.ok(value >= 0 && value <= 1);
      }
      assert.ok(candidate.norm_box[2] > 0 && candidate.norm_box[3] > 0);
      assert.ok(candidate.norm_box[0] + candidate.norm_box[2] <= 1.0001);
      assert.ok(candidate.norm_box[1] + candidate.norm_box[3] <= 1.0001);

      candidate.missing_mask.forEach((missing, index) => {
        assert.equal(typeof missing, "boolean");
        if (missing) {
          assert.equal(
            candidate.attr_vec[index],
            null,
            `${candidate.cand_id} attr ${ATTR_NAMES[index]} missing must be null, never false/0`,
          );
        } else {
          assert.ok(Number.isFinite(candidate.attr_vec[index]));
        }
      });

      const missingTotal = candidate.missing_mask.filter(Boolean).length;
      for (let index = 0; index < missingTotal; index += 1) {
        missingCounts.set("missing_slots", (missingCounts.get("missing_slots") ?? 0) + 1);
      }
    }

    for (const state of group.states) {
      assert.deepEqual(Object.keys(state.goal), [...GOAL_COND_FIELDS]);
      assert.equal(state.goal.goal_vec.length, GOAL_VEC_DIM);
      for (const value of state.goal.goal_vec) {
        assert.ok(Number.isFinite(value));
        assert.ok(value >= 0 && value <= 1);
      }
      assert.ok(Number.isSafeInteger(state.goal.schema_role_bits) && state.goal.schema_role_bits > 0);
      assert.ok(state.gold_idx >= 0 && state.gold_idx < group.candidates.length);
      assert.equal(state.legal_mask_pool.mask.length, group.candidates.length);
      assert.ok(state.legal_mask_pool.mask[state.gold_idx], `gold idx ${state.gold_idx} must be allowed`);
      assert.deepEqual(
        state.legal_mask_pool.allowed_idx,
        state.legal_mask_pool.mask.flatMap((on, index) => (on ? [index] : [])),
      );
      assert.deepEqual(
        state.legal_mask_pool.masked_idx,
        state.legal_mask_pool.mask.flatMap((on, index) => (on ? [] : [index])),
      );
      assert.equal(
        state.legal_mask_pool.allowed_idx.length + state.legal_mask_pool.masked_idx.length,
        group.candidates.length,
      );
      assert.equal(state.competing, state.legal_mask_pool.allowed_idx.length > 1 && state.legal_mask_pool.allowed_idx.length < group.candidates.length);
    }
  }

  assert.ok(totalCandidates > 0);
  assert.ok((missingCounts.get("missing_slots") ?? 0) > 0, "dataset must exercise explicit missing slots");
});

test("manifest carries no absolute pixel value or pixel threshold constant", () => {
  // Norm boxes are container-relative: every geometry number stays in [0, 1].
  const offenders = [];
  const bannedKey = /(px|pixel|threshold|width_px|height_px)/i;

  const walk = (node, path) => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${path}[${index}]`));
      return;
    }
    if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        if (bannedKey.test(key)) offenders.push(`${path}.${key}`);
        if (key === "norm_box") {
          for (const number of value) {
            if (!(typeof number === "number" && number >= 0 && number <= 1)) offenders.push(`${path}.norm_box`);
          }
        }
        if (key === "attr_vec" || key === "goal_vec") {
          for (const number of value) {
            if (!(number === null || (typeof number === "number" && number >= 0 && number <= 1))) {
              offenders.push(`${path}.${key}`);
            }
          }
        }
        walk(value, `${path}.${key}`);
      }
      return;
    }
  };
  walk(manifest, "manifest");
  assert.deepEqual(offenders, [], "absolute pixel values/thresholds must not appear in the manifest");

  // The manifest text must not embed raw CSS pixel strings.
  assert.ok(!/\d+px/.test(manifestText), "manifest must not contain px literals");
});

test("html fixtures exist and expose the same candidate ids as the manifest", async () => {
  for (const group of manifest.groups) {
    const html = await readFile(join(fixtureDir, group.html), "utf8");
    for (const candidate of group.candidates) {
      assert.ok(
        html.includes(`data-cand-id="${candidate.cand_id}"`),
        `${group.html} must render candidate ${candidate.cand_id}`,
      );
    }
    assert.ok(html.includes("data-container"));
    assert.ok(!/\bpx\b/.test(manifestText));
  }
  // 6A/6B distinction is visible in the HTML status text.
  const loadingHtml = await readFile(join(fixtureDir, "search-topbar-inline-train__6a.html"), "utf8");
  const terminalHtml = await readFile(join(fixtureDir, "search-topbar-inline-train__6b.html"), "utf8");
  assert.ok(loadingHtml.includes("加载中"));
  assert.ok(terminalHtml.includes("已显示全部结果"));
});

test("partition statistics are reported for review", () => {
  const rows = PARTITIONS.map(partition => {
    const info = manifest.partitions[partition];
    return {
      partition,
      families: info.family_count,
      groups: info.group_count,
      candidates: info.candidate_count,
      states: info.state_count,
      pairs: info.counterfactual_pair_count,
      categories: info.categories_present,
    };
  });
  console.log("# s1-browser-competitive partition statistics");
  console.log("# " + JSON.stringify(rows));
  console.log("# totals " + JSON.stringify(dataset.stats));
  for (const row of rows) {
    assert.ok(row.families > 0 && row.groups > 0 && row.candidates > 0);
    assert.equal(row.categories.length, CATEGORIES.length);
  }
});
