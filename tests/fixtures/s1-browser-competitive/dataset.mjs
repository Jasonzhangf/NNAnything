// Deterministic S1-A browser competitive/counterfactual dataset builder.
// Source of truth for both the HTML fixtures and the manifest JSON.
// Geometry is authored in layout units (viewport 1000x800) and projected to
// CandidateIR.norm_box relative to each candidate's container, so the manifest
// never carries absolute pixel values or pixel thresholds.
import { createHash } from "node:crypto";
import {
  ATTR_NAMES,
  CANDIDATE_IR_FIELDS,
  GOAL_COND_FIELDS,
  GOAL_SLOT_NAMES,
  GOAL_VEC_DIM,
  LEGAL_OPS,
  PARTITIONS,
  CATEGORIES,
  ROLE_BITS,
  ROLE_GROUPS,
  attrValue,
  makeCandidate,
  makeGoal,
} from "./ir.mjs";

export const SCHEMA = "nnanything.s1-browser-competitive.dataset.v1";
export const VIEWPORT_UNITS = Object.freeze({ width: 1000, height: 800 });

function relBox(rect, containerRect) {
  const [x, y, w, h] = rect;
  const [cx, cy, cw, ch] = containerRect;
  return [(x - cx) / cw, (y - cy) / ch, w / cw, h / ch];
}

function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function buildCandidates(specs, containers) {
  return specs.map(spec => {
    const containerRect = containers[spec.container];
    if (!containerRect) throw new Error(`unknown container ${spec.container} for ${spec.id}`);
    return makeCandidate({
      candId: spec.id,
      role: spec.role,
      container: spec.container,
      box: relBox(spec.rect, containerRect),
      attrs: spec.attrs,
      ops: spec.ops ?? [],
    });
  });
}

function maskPool(length, allowedIdx) {
  const allowed = new Set(allowedIdx);
  const mask = Array.from({ length }, (_, index) => allowed.has(index));
  return {
    mask,
    allowed_idx: mask.flatMap((on, index) => (on ? [index] : [])),
    masked_idx: mask.flatMap((on, index) => (on ? [] : [index])),
  };
}

function stateOf(group, stateId) {
  const state = group.states.find(item => item.state_id === stateId);
  if (!state) throw new Error(`missing state ${stateId} in ${group.group_id}`);
  return state;
}

function pair(group, aStateId, bStateId, kind) {
  if (aStateId === bStateId) throw new Error("counterfactual pair needs two distinct states");
  const a = stateOf(group, aStateId);
  const b = stateOf(group, bStateId);
  if (a.gold_idx === b.gold_idx) {
    throw new Error(`counterfactual pair must flip gold in ${group.group_id}`);
  }
  return {
    pair_id: `${group.group_id}::${aStateId}~${bStateId}`,
    kind,
    group_ids: [group.group_id],
    a: { group_id: group.group_id, state_id: aStateId, gold_idx: a.gold_idx },
    b: { group_id: group.group_id, state_id: bStateId, gold_idx: b.gold_idx },
    candidate_pool_digest: digest(group.candidates),
  };
}

// ---------------------------------------------------------------------------
// HTML rendering (static fixtures; real elements, relative CSS positioning)
// ---------------------------------------------------------------------------

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function stylePx(rect, origin) {
  const [x, y, w, h] = rect;
  const [ox, oy] = origin;
  return `position:absolute;left:${x - ox}px;top:${y - oy}px;width:${w}px;height:${h}px`;
}

function elementMarkup(spec) {
  const common = `id="cand-${escapeHtml(spec.id)}" data-cand-id="${escapeHtml(spec.id)}" data-role="${escapeHtml(spec.role)}" style="${stylePx(spec.rect, spec.origin)}"`;
  switch (spec.role) {
    case "input":
    case "search_input":
    case "password_input": {
      const type = spec.role === "password_input" ? "password" : spec.role === "search_input" ? "search" : "text";
      const placeholder = spec.placeholder ? ` placeholder="${escapeHtml(spec.placeholder)}"` : "";
      const aria = spec.ariaLabel ? ` aria-label="${escapeHtml(spec.ariaLabel)}"` : "";
      return `<input ${common} type="${type}"${placeholder}${aria}>`;
    }
    case "button":
      return `<button ${common} type="button">${escapeHtml(spec.text ?? "")}</button>`;
    case "link":
      return `<a ${common} href="#${escapeHtml(spec.id)}">${escapeHtml(spec.text ?? "")}</a>`;
    case "result_item":
      return `<section ${common} data-region="${escapeHtml(spec.region ?? "results")}">${escapeHtml(spec.text ?? "")}</section>`;
    case "status_indicator":
      return `<div ${common} role="status">${escapeHtml(spec.text ?? "")}</div>`;
    case "card_container":
      return `<div ${common} class="card">${escapeHtml(spec.text ?? "")}</div>`;
    case "control_unknown":
      return `<div ${common} class="overlay"></div>`;
    default:
      return `<div ${common}>${escapeHtml(spec.text ?? "")}</div>`;
  }
}

// Authoring units (viewport 1000x800) are projected to the CSS pixel space of the
// rendered page by this single factor. The manifest keeps only container-relative values.
const HTML_UNIT_TO_CSS = 1;

function decorationMarkup(spec, containerOrigin) {
  const style = stylePx(spec.rect.map(value => value * HTML_UNIT_TO_CSS), containerOrigin);
  if (spec.tag === "label") {
    return `<label for="${escapeHtml(spec.forId)}" data-layout="${escapeHtml(spec.layoutId)}" style="${style}">${escapeHtml(spec.text)}</label>`;
  }
  return `<div data-layout="${escapeHtml(spec.layoutId)}" style="${style}">${escapeHtml(spec.text ?? "")}</div>`;
}

function renderHtml({ title, containers, candidateSpecs, decorations = [] }) {
  const containerBlocks = [];
  for (const [containerId, unitRect] of Object.entries(containers)) {
    const rect = unitRect.map(value => value * HTML_UNIT_TO_CSS);
    const children = [
      ...decorations
        .filter(spec => spec.container === containerId)
        .map(spec => decorationMarkup({ ...spec, rect: spec.rect.map(value => value * HTML_UNIT_TO_CSS) }, [rect[0], rect[1]])),
      ...candidateSpecs
        .filter(spec => spec.container === containerId)
        .map(spec =>
          elementMarkup({
            ...spec,
            rect: spec.rect.map(value => value * HTML_UNIT_TO_CSS),
            origin: [rect[0], rect[1]],
          }),
        ),
    ].join("\n    ");
    containerBlocks.push(
      `  <div class="container" data-container="${escapeHtml(containerId)}" style="${stylePx(rect, [0, 0])}" data-unit-rect="${unitRect.join(",")}">\n    ${children}\n  </div>`,
    );
  }
  const width = VIEWPORT_UNITS.width * HTML_UNIT_TO_CSS;
  const height = VIEWPORT_UNITS.height * HTML_UNIT_TO_CSS;
  return [
    "<!doctype html>",
    '<html lang="zh-Hans">',
    "<head>",
    '  <meta charset="utf-8">',
    `  <title>${escapeHtml(title)}</title>`,
    `  <style>html,body{margin:0;padding:0}body{width:${width}px;height:${height}px;position:relative;font:14px system-ui}.container{box-sizing:border-box}.card{border:1px solid #ccd;border-radius:6px}.overlay{background:rgba(0,0,0,.55)}</style>`,
    "</head>",
    "<body>",
    containerBlocks.join("\n"),
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Category 1: same-geometry form competition (account / password / submit)
// ---------------------------------------------------------------------------

function formFamily(spec) {
  const { family_id, partition, notes, containers, fields, texts, labelAssociated } = spec;
  const sharedFieldAttrs = {
    focused: 0,
    value_present: 0,
    disabled: 0,
    text_visible: 1,
    foreground_exposed: 1,
    keyboard_focusable: 1,
  };
  const labelAttrs = labelAssociated === null ? {} : { label_associated: labelAssociated };
  const candidateSpecs = [
    {
      id: "account",
      role: "input",
      container: "form",
      rect: fields.account,
      attrs: { ...sharedFieldAttrs, ...labelAttrs },
      ops: ["type", "click"],
      placeholder: texts.accountPlaceholder ?? null,
      ariaLabel: texts.accountAria,
      text: texts.accountPlaceholder ?? "",
    },
    {
      id: "password",
      role: "password_input",
      container: "form",
      rect: fields.password,
      attrs: { ...sharedFieldAttrs, ...labelAttrs },
      ops: ["type", "click"],
      placeholder: texts.passwordPlaceholder ?? null,
      ariaLabel: texts.passwordAria,
      text: texts.passwordPlaceholder ?? "",
    },
    {
      id: "submit",
      role: "button",
      container: "form",
      rect: fields.submit,
      attrs: { focused: 0, disabled: 0, text_visible: 1, foreground_exposed: 1, keyboard_focusable: 1 },
      ops: ["click"],
      text: texts.submit,
    },
    {
      id: "help",
      role: "link",
      container: "form",
      rect: fields.help,
      attrs: { focused: 0, text_visible: 1, foreground_exposed: 1, keyboard_focusable: 1 },
      ops: ["click"],
      text: texts.help,
    },
  ];
  const candidates = buildCandidates(candidateSpecs, containers);
  const indexOf = id => candidates.findIndex(candidate => candidate.cand_id === id);

  const stateDefs = [
    { state_id: "fill_account", slots: ["fill_account"], schemaRoles: ["input"], gold: "account", allowed: ["account", "password"] },
    { state_id: "fill_password", slots: ["fill_password"], schemaRoles: ["password_input"], gold: "password", allowed: ["account", "password"] },
    { state_id: "submit_form", slots: ["submit_form"], schemaRoles: ["button"], gold: "submit", allowed: ["submit", "help"] },
  ];

  const groupId = family_id;
  const group = {
    group_id: groupId,
    family_id,
    category: "form_same_geometry",
    partition,
    source_family: family_id,
    is_anchor: false,
    evidence_anchor: { frame_id: `main-${family_id}`, doc_epoch: 1 },
    html: `${family_id}.html`,
    geometry_contract: spec.geometryContract,
    candidates,
    states: stateDefs.map(def => {
      const pool = maskPool(candidates.length, def.allowed.map(indexOf));
      return {
        state_id: def.state_id,
        goal: makeGoal(def.slots, def.schemaRoles),
        gold_idx: indexOf(def.gold),
        legal_mask_pool: pool,
        competing: pool.allowed_idx.length > 1 && pool.allowed_idx.length < candidates.length,
      };
    }),
    counterfactual_pairs: [],
  };

  const pairs = [
    pair(group, "fill_account", "fill_password", "goal_only_flip"),
    pair(group, "fill_account", "submit_form", "goal_only_flip"),
    pair(group, "fill_password", "submit_form", "goal_only_flip"),
  ];
  group.counterfactual_pairs = pairs.map(item => item.pair_id);

  // Layout-only decoration (never a candidate): the side labels of the label-side layout.
  const decorations = (spec.sideLabels ?? []).map(label => ({
    tag: "label",
    container: "form",
    forId: label.forId,
    layoutId: `${family_id}:label:${label.forId.replace(/^cand-/, "")}`,
    rect: label.rect,
    text: label.text,
  }));

  return {
    family: {
      family_id,
      category: "form_same_geometry",
      partition,
      notes,
      html: [`${family_id}.html`],
      layout_decorations: decorations.map(item => item.layoutId),
    },
    groups: [group],
    pairs,
    htmlFiles: [{ path: `${family_id}.html`, content: renderHtml({ title: family_id, containers, candidateSpecs, decorations }) }],
  };
}

// ---------------------------------------------------------------------------
// Category 2: multi-card same-name button competition
// ---------------------------------------------------------------------------

function cardFamily(spec) {
  const { family_id, partition, notes, variants, buttonText, chipText, overlayText } = spec;
  const groups = [];
  const pairs = [];
  const htmlFiles = [];

  for (const variant of variants) {
    const containers = {};
    const candidateSpecs = [];
    variant.cardRects.forEach((cardRect, index) => {
      const containerId = `card_${index}`;
      containers[containerId] = cardRect;
      const [x, y, w, h] = cardRect;
      const active = variant.activeIndex === index;
      const covered = variant.overlayIndex === index;
      candidateSpecs.push({
        id: `${containerId}:body`,
        role: "card_container",
        container: containerId,
        rect: [x, y, w, h],
        attrs: { anchor_active: active ? 1 : 0, foreground_exposed: 1, text_visible: 1 },
        ops: ["extract"],
        text: `${chipText} ${index + 1}`,
      });
      candidateSpecs.push({
        id: `${containerId}:anchor`,
        role: "status_indicator",
        container: containerId,
        rect: [x + 16, y + 16, 72, 24],
        attrs: { anchor_active: active ? 1 : 0, foreground_exposed: 1, text_visible: 1 },
        ops: ["extract"],
        text: active ? "当前前景锚点" : "未激活锚点",
      });
      candidateSpecs.push({
        id: `${containerId}:button`,
        role: "button",
        container: containerId,
        rect: [x + 16, y + h - 60, 132, 40],
        attrs: {
          anchor_active: active ? 1 : 0,
          foreground_exposed: covered ? 0 : 1,
          disabled: 0,
          text_visible: 1,
          keyboard_focusable: 1,
        },
        ops: ["click"],
        text: buttonText,
      });
      if (covered) {
        candidateSpecs.push({
          id: `${containerId}:overlay`,
          role: "control_unknown",
          container: containerId,
          rect: [x + 8, y + h - 70, 160, 60],
          attrs: { foreground_exposed: 1, text_visible: 1 },
          ops: ["click"],
          text: overlayText,
        });
      }
    });

    const candidates = buildCandidates(candidateSpecs, containers);
    const indexOf = id => candidates.findIndex(candidate => candidate.cand_id === id);
    const exposed = name =>
      candidates.filter(candidate => attrValue(candidate, name) === 1 && candidate.role_bits === ROLE_BITS.button);
    const exposedButtons = exposed("foreground_exposed");
    const exposedIdx = exposedButtons.map(candidate => indexOf(candidate.cand_id));

    const activeButtonId = `card_${variant.activeIndex}:button`;
    if (!exposedIdx.includes(indexOf(activeButtonId))) {
      throw new Error(`active card button must be exposed in ${variant.variant_id}`);
    }
    const otherExposed = exposedIdx.filter(index => index !== indexOf(activeButtonId));
    if (otherExposed.length === 0) throw new Error(`no competing same-name button in ${variant.variant_id}`);

    const competing = exposedIdx.length > 1 && exposedIdx.length < candidates.length;
    const anchorState = {
      state_id: `${variant.variant_id}__anchor_binding`,
      goal: makeGoal(["click_card_button", "target_card_active_anchor"], ["button"]),
      gold_idx: indexOf(activeButtonId),
      legal_mask_pool: maskPool(candidates.length, exposedIdx),
      competing,
    };
    // One container-attribution state per other exposed card: same verb, same legal pool,
    // only the container slot in the Goal selects a different same-name button.
    const containerStates = variant.cardRects
      .map((_rect, index) => index)
      .filter(index => index !== variant.activeIndex && exposedIdx.includes(indexOf(`card_${index}:button`)))
      .map(index => ({
        state_id: `${variant.variant_id}__container_binding_slot${index}`,
        goal: makeGoal(["click_card_button", `target_card_slot_${index}`], ["button"]),
        gold_idx: indexOf(`card_${index}:button`),
        legal_mask_pool: maskPool(candidates.length, exposedIdx),
        competing,
      }));
    if (containerStates.length === 0) throw new Error(`no container-attribution state in ${variant.variant_id}`);

    const group = {
      group_id: variant.variant_id,
      family_id,
      category: "card_same_name_button",
      partition,
      source_family: family_id,
      is_anchor: false,
      evidence_anchor: { frame_id: `main-${family_id}`, doc_epoch: variant.docEpoch },
      html: `${variant.variant_id}.html`,
      card_count: variant.cardRects.length,
      button_text: buttonText,
      candidates,
      states: [anchorState, ...containerStates],
      counterfactual_pairs: [],
    };
    groups.push(group);
    htmlFiles.push({
      path: `${variant.variant_id}.html`,
      content: renderHtml({ title: variant.variant_id, containers, candidateSpecs }),
    });
  }

  for (const group of groups) {
    for (const state of group.states.filter(item => item.state_id.includes("__container_binding_slot"))) {
      const pairRecord = pair(group, `${group.group_id}__anchor_binding`, state.state_id, "goal_only_flip");
      group.counterfactual_pairs.push(pairRecord.pair_id);
      pairs.push(pairRecord);
    }
  }

  // Cross-group anchor contrasts keep the Goal fixed and move the active anchor:
  // they are supplementary evidence, not Goal-flip counterfactual pairs.
  const anchorContrasts = spec.pairs.map(([aGroupIndex, bGroupIndex]) => {
    const aGroup = groups[aGroupIndex];
    const bGroup = groups[bGroupIndex];
    const aState = stateOf(aGroup, `${aGroup.group_id}__anchor_binding`);
    const bState = stateOf(bGroup, `${bGroup.group_id}__anchor_binding`);
    if (JSON.stringify(aState.goal) !== JSON.stringify(bState.goal)) {
      throw new Error(`anchor contrast must keep the Goal fixed in ${family_id}`);
    }
    if (JSON.stringify(aGroup.candidates.map(candidate => candidate.norm_box)) !==
        JSON.stringify(bGroup.candidates.map(candidate => candidate.norm_box))) {
      throw new Error(`anchor contrast must keep geometry identical in ${family_id}`);
    }
    return {
      contrast_id: `${family_id}::anchor_contrast::${aGroup.group_id}~${bGroup.group_id}`,
      kind: "anchor_state_contrast",
      a: { group_id: aGroup.group_id, state_id: aState.state_id, gold_idx: aState.gold_idx },
      b: { group_id: bGroup.group_id, state_id: bState.state_id, gold_idx: bState.gold_idx },
      candidate_pool_digest: digest(aGroup.candidates),
    };
  });

  return {
    family: { family_id, category: "card_same_name_button", partition, notes, html: htmlFiles.map(file => file.path) },
    groups,
    pairs,
    anchorContrasts,
    htmlFiles,
  };
}

// ---------------------------------------------------------------------------
// Category 3: plain text search self-binding (B-A1), 6A loading vs 6B terminal
// ---------------------------------------------------------------------------

const SEARCH_STATE_DEFS = [
  { state_id: "bind_search_input", slots: ["bind_search_input", "write_search_query"], schemaRoles: ["search_input", "input"], gold: "search_input", allowed: ["site_input", "search_input"], expected_disposition: "in_progress" },
  { state_id: "submit_form", slots: ["submit_form"], schemaRoles: ["button", "link"], gold: "submit_btn", allowed: ["submit_btn", "clear_link"], expected_disposition: "in_progress" },
  { state_id: "confirm_new_results", slots: ["confirm_new_results"], schemaRoles: ["result_item"], gold: "new_results", allowed: ["old_results", "new_results"], expected_disposition: "new_results_bound" },
];

function searchFamily(spec) {
  const { family_id, partition, notes, containers, rects, texts } = spec;

  function buildVariant(kind, docEpoch) {
    const loading = kind === "loading";
    const stateAttrs = loading
      ? { loading: 1, collection_complete: 0, terminal_source: 0, text_visible: 1, foreground_exposed: 1 }
      : { loading: 0, has_more: 0, collection_complete: 1, terminal_source: 1, text_visible: 1, foreground_exposed: 1 };
    const candidateSpecs = [
      {
        id: "site_input",
        role: "input",
        container: "header",
        rect: rects.site_input,
        attrs: { focused: 0, value_present: 0, disabled: 0, label_associated: 1, text_visible: 1, foreground_exposed: 1, keyboard_focusable: 1 },
        ops: ["type", "click"],
        placeholder: texts.sitePlaceholder,
        ariaLabel: texts.siteAria,
        text: texts.sitePlaceholder,
      },
      {
        id: "search_input",
        role: "search_input",
        container: "search_form",
        rect: rects.search_input,
        attrs: { focused: 0, value_present: 0, disabled: 0, label_associated: 1, text_visible: 1, foreground_exposed: 1, keyboard_focusable: 1 },
        ops: ["type", "click"],
        placeholder: texts.searchPlaceholder,
        ariaLabel: texts.searchAria,
        text: texts.searchPlaceholder,
      },
      {
        id: "submit_btn",
        role: "button",
        container: "search_form",
        rect: rects.submit_btn,
        attrs: { focused: 0, disabled: 0, text_visible: 1, foreground_exposed: 1, keyboard_focusable: 1 },
        ops: ["click"],
        text: texts.submit,
      },
      {
        id: "clear_link",
        role: "link",
        container: "search_form",
        rect: rects.clear_link,
        attrs: { focused: 0, text_visible: 1, foreground_exposed: 1, keyboard_focusable: 1 },
        ops: ["click"],
        text: texts.clear,
      },
      {
        id: "old_results",
        role: "result_item",
        container: "results_old",
        rect: rects.old_results,
        attrs: { result_stale: 1, result_new: 0, text_visible: 1, foreground_exposed: 1 },
        ops: ["extract"],
        region: "old",
        text: texts.oldResults,
      },
      {
        id: "new_results",
        role: "result_item",
        container: "results_new",
        rect: rects.new_results,
        attrs: { result_new: 1, result_stale: 0, text_visible: 1, foreground_exposed: 1 },
        ops: ["extract"],
        region: "new",
        text: texts.newResults,
      },
      {
        id: "status_indicator",
        role: "status_indicator",
        container: "status_footer",
        rect: rects.status_indicator,
        attrs: stateAttrs,
        ops: ["extract"],
        text: loading ? texts.loadingStatus : texts.terminalStatus,
      },
    ];
    const candidates = buildCandidates(candidateSpecs, containers);
    const indexOf = id => candidates.findIndex(candidate => candidate.cand_id === id);

    const stateDefs = [...SEARCH_STATE_DEFS];
    if (loading) {
      stateDefs.push({
        state_id: "observe_loading",
        slots: ["observe_loading", "require_explicit_end_evidence", "unknown_not_achieved"],
        schemaRoles: ["status_indicator"],
        gold: "status_indicator",
        allowed: ["new_results", "status_indicator"],
        expected_disposition: "unknown_loading",
      });
    } else {
      stateDefs.push({
        state_id: "confirm_terminal",
        slots: ["confirm_terminal", "require_explicit_end_evidence"],
        schemaRoles: ["status_indicator"],
        gold: "status_indicator",
        allowed: ["new_results", "status_indicator"],
        expected_disposition: "achieved_terminal",
      });
    }

    const groupId = `${family_id}__${loading ? "6a" : "6b"}`;
    const group = {
      group_id: groupId,
      family_id,
      category: "search_self_binding",
      partition,
      source_family: family_id,
      is_anchor: false,
      evidence_anchor: { frame_id: `main-${family_id}`, doc_epoch: docEpoch },
      html: `${groupId}.html`,
      end_state_kind: loading ? "6A_bottom_loading_without_terminal_source" : "6B_terminal_source_complete",
      candidates,
      states: stateDefs.map(def => {
        const pool = maskPool(candidates.length, def.allowed.map(indexOf));
        return {
          state_id: def.state_id,
          goal: makeGoal(def.slots, def.schemaRoles),
          gold_idx: indexOf(def.gold),
          legal_mask_pool: pool,
          competing: pool.allowed_idx.length > 1 && pool.allowed_idx.length < candidates.length,
          expected_disposition: def.expected_disposition,
        };
      }),
      counterfactual_pairs: [],
    };

    const pairRecords = [
      pair(group, "bind_search_input", "submit_form", "goal_only_flip"),
      pair(group, "bind_search_input", "confirm_new_results", "goal_only_flip"),
      pair(group, "confirm_new_results", loading ? "observe_loading" : "confirm_terminal", "goal_only_flip"),
    ];
    group.counterfactual_pairs = pairRecords.map(item => item.pair_id);
    return {
      group,
      pairRecords,
      htmlFile: {
        path: `${groupId}.html`,
        content: renderHtml({ title: groupId, containers, candidateSpecs }),
      },
    };
  }

  const loadingVariant = buildVariant("loading", 2);
  const terminalVariant = buildVariant("terminal", 3);

  return {
    family: { family_id, category: "search_self_binding", partition, notes, html: [loadingVariant.htmlFile.path, terminalVariant.htmlFile.path] },
    groups: [loadingVariant.group, terminalVariant.group],
    pairs: [...loadingVariant.pairRecords, ...terminalVariant.pairRecords],
    htmlFiles: [loadingVariant.htmlFile, terminalVariant.htmlFile],
    endStateContrasts: [
      {
        contrast_id: `${family_id}::end_state_6a_vs_6b`,
        loading: { group_id: loadingVariant.group.group_id, state_id: "observe_loading", expected_disposition: "unknown_loading" },
        terminal: { group_id: terminalVariant.group.group_id, state_id: "confirm_terminal", expected_disposition: "achieved_terminal" },
        same_layout_family: true,
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Family specs
// ---------------------------------------------------------------------------

export function defineSpecs() {
  const form = [
    formFamily({
      family_id: "form-stack-placeholder-train",
      partition: "train",
      notes: "single column stacked; placeholder-only labels so label association stays unobserved",
      geometryContract: "account and password share identical x, w and h; submit is a wider button",
      containers: { form: [260, 140, 480, 460] },
      fields: {
        account: [300, 200, 400, 56],
        password: [300, 300, 400, 56],
        submit: [300, 480, 400, 64],
        help: [520, 556, 160, 32],
      },
      labelAssociated: null,
      texts: { accountPlaceholder: "请输入账号", passwordPlaceholder: "请输入密码", submit: "登录", help: "忘记密码？" },
    }),
    formFamily({
      family_id: "form-grid-two-col-train",
      partition: "train",
      notes: "CSS grid two columns; account and password share the left column; an inert hint block sits in the right column",
      geometryContract: "account and password share identical x, w and h inside the left grid column",
      containers: { form: [200, 120, 600, 480] },
      fields: {
        account: [240, 180, 240, 54],
        password: [240, 270, 240, 54],
        submit: [240, 430, 240, 60],
        help: [520, 430, 240, 36],
      },
      labelAssociated: null,
      texts: { accountPlaceholder: "账号 / 邮箱", passwordPlaceholder: "口令", submit: "进入", help: "无法登录" },
    }),
    formFamily({
      family_id: "form-sided-label-dev",
      partition: "dev",
      notes: "no placeholder; labels rendered at the left side of each input with explicit label association observed",
      geometryContract: "account and password share identical x, w and h; side labels are siblings in the same container",
      containers: { form: [180, 150, 640, 440] },
      fields: {
        account: [360, 210, 320, 52],
        password: [360, 290, 320, 52],
        submit: [360, 450, 320, 56],
        help: [700, 452, 110, 28],
      },
      labelAssociated: 1,
      sideLabels: [
        { forId: "cand-account", rect: [196, 222, 140, 28], text: "账号" },
        { forId: "cand-password", rect: [196, 302, 140, 28], text: "密码" },
      ],
      texts: { accountAria: "账号", passwordAria: "密码", submit: "提交", help: "帮助" },
    }),
    formFamily({
      family_id: "form-split-review-verification",
      partition: "verification",
      notes: "split review panel with wide full-width fields and a side help link",
      geometryContract: "account and password share identical x, w and h; the submit button spans the full panel width",
      containers: { form: [220, 120, 560, 520] },
      fields: {
        account: [260, 180, 480, 60],
        password: [260, 300, 480, 60],
        submit: [260, 470, 480, 70],
        help: [640, 550, 120, 30],
      },
      labelAssociated: null,
      texts: { accountPlaceholder: "账户", passwordPlaceholder: "密码", submit: "确认并继续", help: "需要协助？" },
    }),
  ];

  const cards = [
    cardFamily({
      family_id: "cards-strip-inline-train",
      partition: "train",
      notes: "horizontal strip of cards (2 to 4); same-name button per card; an overlay covers one non-active card button",
      buttonText: "预览",
      chipText: "卡片",
      overlayText: "浮层",
      variants: [
        { variant_id: "cards-strip-inline-train__n2_0_a1", cardRects: [[108, 180, 380, 340], [512, 180, 380, 340]], activeIndex: 0, overlayIndex: null, docEpoch: 10 },
        { variant_id: "cards-strip-inline-train__n2_1_a1", cardRects: [[108, 180, 380, 340], [512, 180, 380, 340]], activeIndex: 1, overlayIndex: null, docEpoch: 11 },
        { variant_id: "cards-strip-inline-train__n3_1_a2", cardRects: [[56, 160, 280, 360], [368, 160, 280, 360], [680, 160, 280, 360]], activeIndex: 1, overlayIndex: 2, docEpoch: 12 },
        { variant_id: "cards-strip-inline-train__n3_0_a2", cardRects: [[56, 160, 280, 360], [368, 160, 280, 360], [680, 160, 280, 360]], activeIndex: 0, overlayIndex: 2, docEpoch: 13 },
        { variant_id: "cards-strip-inline-train__n4_2_a0", cardRects: [[50, 160, 210, 340], [280, 160, 210, 340], [510, 160, 210, 340], [740, 160, 210, 340]], activeIndex: 2, overlayIndex: 0, docEpoch: 14 },
        { variant_id: "cards-strip-inline-train__n4_3_a0", cardRects: [[50, 160, 210, 340], [280, 160, 210, 340], [510, 160, 210, 340], [740, 160, 210, 340]], activeIndex: 3, overlayIndex: 0, docEpoch: 15 },
      ],
      pairs: [[0, 1], [2, 3], [4, 5]],
    }),
    cardFamily({
      family_id: "cards-list-row-dev",
      partition: "dev",
      notes: "vertical list rows of cards; same-name button per row; overlay on one row button",
      buttonText: "打开",
      chipText: "条目",
      overlayText: "弹层",
      variants: [
        { variant_id: "cards-list-row-dev__n2_0_a1", cardRects: [[120, 140, 760, 140], [120, 296, 760, 140]], activeIndex: 0, overlayIndex: null, docEpoch: 20 },
        { variant_id: "cards-list-row-dev__n2_1_a1", cardRects: [[120, 140, 760, 140], [120, 296, 760, 140]], activeIndex: 1, overlayIndex: null, docEpoch: 21 },
        { variant_id: "cards-list-row-dev__n3_0_a2", cardRects: [[120, 140, 760, 140], [120, 296, 760, 140], [120, 452, 760, 140]], activeIndex: 0, overlayIndex: 2, docEpoch: 22 },
        { variant_id: "cards-list-row-dev__n3_1_a2", cardRects: [[120, 140, 760, 140], [120, 296, 760, 140], [120, 452, 760, 140]], activeIndex: 1, overlayIndex: 2, docEpoch: 23 },
        { variant_id: "cards-list-row-dev__n4_1_a3", cardRects: [[120, 140, 760, 140], [120, 296, 760, 140], [120, 452, 760, 140], [120, 608, 760, 140]], activeIndex: 1, overlayIndex: 3, docEpoch: 24 },
        { variant_id: "cards-list-row-dev__n4_2_a3", cardRects: [[120, 140, 760, 140], [120, 296, 760, 140], [120, 452, 760, 140], [120, 608, 760, 140]], activeIndex: 2, overlayIndex: 3, docEpoch: 25 },
      ],
      pairs: [[0, 1], [2, 3], [4, 5]],
    }),
    cardFamily({
      family_id: "cards-masonry-verification",
      partition: "verification",
      notes: "two-column masonry of uneven card heights; same-name button per card; overlay on one card button",
      buttonText: "详情",
      chipText: "项目",
      overlayText: "遮罩",
      variants: [
        { variant_id: "cards-masonry-verification__n3_0_a2", cardRects: [[120, 140, 340, 220], [500, 140, 340, 200], [120, 390, 340, 200]], activeIndex: 0, overlayIndex: 2, docEpoch: 30 },
        { variant_id: "cards-masonry-verification__n3_1_a2", cardRects: [[120, 140, 340, 220], [500, 140, 340, 200], [120, 390, 340, 200]], activeIndex: 1, overlayIndex: 2, docEpoch: 31 },
        { variant_id: "cards-masonry-verification__n4_0_a1", cardRects: [[120, 140, 300, 220], [450, 140, 300, 190], [120, 390, 300, 180], [450, 360, 300, 220]], activeIndex: 0, overlayIndex: 1, docEpoch: 32 },
        { variant_id: "cards-masonry-verification__n4_3_a1", cardRects: [[120, 140, 300, 220], [450, 140, 300, 190], [120, 390, 300, 180], [450, 360, 300, 220]], activeIndex: 3, overlayIndex: 1, docEpoch: 33 },
      ],
      pairs: [[0, 1], [2, 3]],
    }),
  ];

  const search = [
    searchFamily({
      family_id: "search-topbar-inline-train",
      partition: "train",
      notes: "inline top-bar search form, header distractor input, old/new result regions, footer status element carrying 6A/6B state",
      containers: {
        header: [0, 0, 1000, 96],
        search_form: [40, 24, 540, 56],
        results_old: [60, 260, 880, 120],
        results_new: [60, 400, 880, 180],
        status_footer: [60, 610, 320, 40],
      },
      rects: {
        site_input: [760, 30, 200, 36],
        search_input: [56, 32, 300, 40],
        submit_btn: [372, 32, 84, 40],
        clear_link: [470, 34, 72, 36],
        old_results: [60, 260, 880, 120],
        new_results: [60, 400, 880, 180],
        status_indicator: [60, 610, 320, 40],
      },
      texts: {
        sitePlaceholder: "站内检索",
        siteAria: "站内导航检索",
        searchPlaceholder: "搜索网页",
        searchAria: "网页搜索",
        submit: "搜索",
        clear: "清除",
        oldResults: "上一次查询的结果列表",
        newResults: "本次提交后的新结果列表",
        loadingStatus: "加载中，仍有更多结果待载入",
        terminalStatus: "已显示全部结果，没有更多",
      },
    }),
    searchFamily({
      family_id: "search-content-searchbox-dev",
      partition: "dev",
      notes: "content-column search box below a slim header with a separate header distractor input",
      containers: {
        header: [0, 0, 1000, 80],
        search_form: [180, 150, 620, 60],
        results_old: [180, 300, 620, 120],
        results_new: [180, 440, 620, 160],
        status_footer: [180, 630, 300, 40],
      },
      rects: {
        site_input: [40, 20, 220, 40],
        search_input: [196, 160, 380, 44],
        submit_btn: [592, 160, 96, 44],
        clear_link: [700, 166, 80, 36],
        old_results: [180, 300, 620, 120],
        new_results: [180, 440, 620, 160],
        status_indicator: [180, 630, 300, 40],
      },
      texts: {
        sitePlaceholder: "站内检索",
        siteAria: "站内导航检索",
        searchPlaceholder: "输入关键词",
        searchAria: "内容搜索",
        submit: "查询",
        clear: "清空",
        oldResults: "上一版结果区域",
        newResults: "提交后新结果区域",
        loadingStatus: "仍在加载更多结果",
        terminalStatus: "结果列表到此结束",
      },
    }),
    searchFamily({
      family_id: "search-sticky-header-verification",
      partition: "verification",
      notes: "sticky header hosting the search form on the right, distractor input on the left, wide result regions",
      containers: {
        header: [0, 0, 1000, 72],
        search_form: [560, 12, 420, 48],
        results_old: [100, 220, 800, 150],
        results_new: [100, 390, 800, 200],
        status_footer: [100, 620, 360, 44],
      },
      rects: {
        site_input: [60, 16, 200, 36],
        search_input: [572, 18, 220, 36],
        submit_btn: [804, 18, 88, 36],
        clear_link: [900, 20, 72, 32],
        old_results: [100, 220, 800, 150],
        new_results: [100, 390, 800, 200],
        status_indicator: [100, 620, 360, 44],
      },
      texts: {
        sitePlaceholder: "站内检索",
        siteAria: "站内导航检索",
        searchPlaceholder: "搜索",
        searchAria: "顶部搜索",
        submit: "检索",
        clear: "重置",
        oldResults: "旧结果区",
        newResults: "新结果区",
        loadingStatus: "正在加载下一页，尚未确认终点",
        terminalStatus: "没有更多结果",
      },
    }),
  ];

  return [...form, ...cards, ...search];
}

// ---------------------------------------------------------------------------
// Dataset assembly
// ---------------------------------------------------------------------------

export function buildDataset({ scale = 1 } = {}) {
  const built = defineSpecs();

  const families = [];
  const groups = [];
  const pairs = [];
  const htmlFiles = [];
  const endStateContrasts = [];
  const anchorContrasts = [];

  for (const entry of built) {
    const familyHtml = entry.htmlFiles.map(file => file.path);
    families.push({
      ...entry.family,
      html: familyHtml,
      group_ids: entry.groups.map(group => group.group_id),
    });
    groups.push(...entry.groups);
    pairs.push(...entry.pairs);
    htmlFiles.push(...entry.htmlFiles);
    if (entry.endStateContrasts) endStateContrasts.push(...entry.endStateContrasts);
    if (entry.anchorContrasts) anchorContrasts.push(...entry.anchorContrasts);
  }

  const groupById = new Map(groups.map(group => [group.group_id, group]));

  const partitions = {};
  for (const partition of PARTITIONS) {
    const familiesInPartition = families.filter(family => family.partition === partition);
    const groupsInPartition = groups.filter(group => group.partition === partition);
    const pairsInPartition = pairs.filter(item =>
      item.group_ids.some(groupId => groupById.get(groupId)?.partition === partition),
    );
    partitions[partition] = {
      family_ids: familiesInPartition.map(family => family.family_id),
      family_count: familiesInPartition.length,
      categories_present: CATEGORIES.filter(category =>
        groupsInPartition.some(group => group.category === category),
      ),
      group_count: groupsInPartition.length,
      candidate_count: groupsInPartition.reduce((total, group) => total + group.candidates.length, 0),
      state_count: groupsInPartition.reduce((total, group) => total + group.states.length, 0),
      counterfactual_pair_count: pairsInPartition.length,
      counterfactual_pair_kind_counts: pairsInPartition.reduce((counts, item) => {
        counts[item.kind] = (counts[item.kind] ?? 0) + 1;
        return counts;
      }, {}),
    };
  }

  const manifest = {
    schema: SCHEMA,
    generated_by: "tests/fixtures/s1-browser-competitive/dataset.mjs",
    ir_contract: {
      candidate_fields: CANDIDATE_IR_FIELDS,
      goal_fields: GOAL_COND_FIELDS,
      role_bits: ROLE_BITS,
      role_groups: ROLE_GROUPS,
      attr_names: ATTR_NAMES,
      goal_slot_names: GOAL_SLOT_NAMES,
      goal_vec_dim: GOAL_VEC_DIM,
      legal_ops: LEGAL_OPS,
      missing_encoding:
        "attr_vec[i] === null exactly when missing_mask[i] === true; masked slots are never filled with false/0",
      box_units:
        "norm_box is [rx, ry, rw, rh] relative to the candidate's container_id rect; the manifest carries no absolute pixel value or pixel threshold",
      role_bit_mask_width: 48,
    },
    partitions,
    families,
    groups,
    counterfactual_pairs: pairs,
    anchor_contrasts: anchorContrasts,
    end_state_contrasts: endStateContrasts,
  };

  return {
    manifest,
    htmlFiles,
    stats: {
      families: families.length,
      groups: groups.length,
      candidates: groups.reduce((total, group) => total + group.candidates.length, 0),
      states: groups.reduce((total, group) => total + group.states.length, 0),
      pairs: pairs.length,
    },
  };
}
