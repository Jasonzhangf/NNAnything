// Fixed B-R unified 64-dim 2-layer MLP encoder, trainer, and classifier.
//
// Converges browser basic-kind / negative-tabindex retention onto the unified
// 64-input -> 64 -> 64 -> 1 scalar-score MLP (`unified-forward.ts`) using
// multi-class group cross-entropy (`group-loss.ts`) and independent missingness
// masks so unmeasured properties (such as legacy `explicitTabIndexKind`) never
// silently collapse to false/absent.

import {
  BASIC_KIND_FAMILIES,
  type BasicKindLabel,
  type BasicKindProperties,
} from "../filters/basic-kinds.js";
import {
  createXavierTensors,
  forwardUnified,
  type MutableUnifiedTensors,
  type UnifiedTensors,
} from "./unified-forward.js";
import {
  epochLoss,
  fullBatchEpochStep,
  type EncodedCandidate,
  type EncodedGroup,
} from "./group-loss.js";
import {
  BR_ENCODER_VERSION,
  createUnifiedModelPackage,
  loadUnifiedModelPackageFromFile,
  saveUnifiedModelPackageAtomic,
  type UnifiedModelPackage,
  type UnifiedModelPackageResources,
} from "./unified-model-package.js";
import { monotonicSeconds } from "./unified-timing.js";

export { BR_ENCODER_VERSION };

export const BR_LABELS: readonly BasicKindLabel[] = Object.freeze([
  ...Object.values(BASIC_KIND_FAMILIES).flat(),
  "other",
]);

const BUTTON_TAGS = new Set(["button", "summary"]);
const INPUT_TAGS = new Set(["input", "textarea"]);
const SELECT_TAGS = new Set(["select", "option"]);
const ANCHOR_TAGS = new Set(["a"]);
const LIST_TAGS = new Set(["ul", "ol", "dl"]);
const LISTITEM_TAGS = new Set(["li", "dt", "dd"]);
const IMAGE_TAGS = new Set(["img", "canvas", "picture"]);
const SVG_TAGS = new Set([
  "svg", "use", "path", "circle", "rect", "line", "polyline", "polygon", "ellipse", "g",
]);
const VIDEO_TAGS = new Set(["video"]);
const AUDIO_TAGS = new Set(["audio"]);
const INPUT_BUTTON_TYPES = new Set(["submit", "button", "reset", "image"]);
const INPUT_CHOICE_TYPES = new Set(["checkbox", "radio"]);
const NEUTRAL_CONTAINER_TAGS = new Set(["div", "span"]);
const SEMANTIC_LANDMARK_TAGS = new Set([
  "section", "article", "header", "footer", "main", "nav", "aside", "form",
]);
const TEXT_TAGS = new Set(["p", "h1", "h2", "h3", "h4", "h5", "h6", "label", "strong", "em", "code", "pre"]);

const ROLE_BUTTONS = new Set(["button", "menuitem", "tab", "switch", "checkbox", "radio"]);
const ROLE_SELECTS = new Set(["combobox", "listbox", "option"]);
const ROLE_LINKS = new Set(["link"]);
const ROLE_IMGS = new Set(["img"]);
const STRUCTURAL_ROLES = new Set([
  "search", "region", "list", "listitem", "group", "navigation", "main", "banner",
]);
const PRESENTATION_ROLES = new Set(["presentation", "none"]);

function boolSlot(value: boolean | null | undefined): number {
  return value === true ? 1 : 0;
}

function isMissing(value: unknown): boolean {
  return value === null || value === undefined;
}

function normalizedLower(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

/** Encodes a (BasicKindProperties, candidate BasicKindLabel) pair into a 64-dim vector. */
export function encodeBRCandidateVector(
  properties: BasicKindProperties,
  optionLabel: BasicKindLabel,
): readonly number[] {
  const x = new Array<number>(64).fill(0);

  const optionIndex = BR_LABELS.indexOf(optionLabel);
  if (optionIndex < 0) {
    throw new TypeError(`unsupported basic-kind optionLabel: ${String(optionLabel)}`);
  }
  x[optionIndex] = 1;

  const tag = normalizedLower(properties.tag);
  const role = normalizedLower(properties.role);

  x[13] = tag !== null && BUTTON_TAGS.has(tag) ? 1 : 0;
  x[14] = tag !== null && INPUT_TAGS.has(tag) ? 1 : 0;
  x[15] = tag !== null && SELECT_TAGS.has(tag) ? 1 : 0;

  x[16] = role !== null && ROLE_BUTTONS.has(role) ? 1 : 0;
  x[17] = role !== null && ROLE_SELECTS.has(role) ? 1 : 0;
  x[18] = role !== null && ROLE_LINKS.has(role) ? 1 : 0;

  x[19] = boolSlot(properties.hrefPresent);
  x[20] = boolSlot(properties.contentEditable);
  x[21] = boolSlot(properties.disabled);
  x[22] = boolSlot(properties.hidden);
  x[23] = boolSlot(properties.directTextPresent);
  x[24] = boolSlot(properties.nonFormatDirectTextPresent);
  x[25] = boolSlot(properties.descendantTextPresent);

  const hasAppearance =
    properties.beforeContentPresent === true
    || properties.afterContentPresent === true
    || properties.backgroundImagePresent === true
    || properties.maskImagePresent === true
    || properties.borderPresent === true;
  x[26] = hasAppearance ? 1 : 0;

  // Slots 27..31 align with b-a1-route-encoder.ts.
  x[27] = properties.explicitTabIndexKind === "negative" ? 1 : 0;
  x[28] = properties.explicitTabIndexKind === "nonnegative" ? 1 : 0;
  x[29] = properties.explicitTabIndexKind === "absent" ? 1 : 0;
  x[30] = properties.explicitTabIndexKind === "invalid" ? 1 : 0;
  x[31] = boolSlot(properties.tabIndexFocus);

  x[32] = boolSlot(properties.activeElementFocus);
  x[33] = boolSlot(properties.pointerCursor);
  x[34] = boolSlot(properties.parentPointerCursor);
  x[35] = boolSlot(properties.ownLabelPresent);

  const childCount = properties.childElementCount;
  x[36] = childCount === 0 ? 1 : 0;
  x[37] = childCount === 1 ? 1 : 0;
  x[38] = typeof childCount === "number" && childCount >= 2 ? 1 : 0;
  x[39] = boolSlot(properties.singleChildSameRect);
  x[40] = boolSlot(properties.withinControlAncestor);
  x[41] = boolSlot(properties.inSvgAncestor);
  x[42] = properties.svgGraphicChildren === true || properties.graphicDescendantPresent === true ? 1 : 0;
  x[43] = properties.inVerifiedListParent === true || properties.directListChildPresent === true ? 1 : 0;

  // Slots 44..47: independent missingness masks (focus masks 44..46 + general mask 47).
  x[44] = isMissing(properties.explicitTabIndexKind) ? 1 : 0;
  x[45] = isMissing(properties.tabIndexFocus) ? 1 : 0;
  x[46] = isMissing(properties.activeElementFocus) ? 1 : 0;
  x[47] = (
    isMissing(properties.pointerCursor)
    || isMissing(properties.ownLabelPresent)
    || isMissing(properties.directTextPresent)
    || isMissing(properties.nonFormatDirectTextPresent)
    || isMissing(properties.descendantTextPresent)
    || isMissing(properties.beforeContentPresent)
    || isMissing(properties.afterContentPresent)
    || isMissing(properties.backgroundImagePresent)
    || isMissing(properties.maskImagePresent)
    || isMissing(properties.borderPresent)
    || isMissing(properties.childElementCount)
    || isMissing(properties.singleChildSameRect)
    || isMissing(properties.role)
    || isMissing(properties.disabled)
    || isMissing(properties.hidden)
    || isMissing(properties.inSvgAncestor)
    || isMissing(properties.inVerifiedListParent)
    || isMissing(properties.withinControlAncestor)
  ) ? 1 : 0;

  // Slots 48..49: list vs landmark container disambiguation.
  x[48] = boolSlot(properties.repeatedChildGeometry);
  x[49] = tag !== null && SEMANTIC_LANDMARK_TAGS.has(tag) ? 1 : 0;

  // Slots 50..55: inputType and media/svg disambiguation.
  const inputType = normalizedLower(properties.inputType);
  const singleChildTag = normalizedLower(properties.singleChildTag);
  x[50] = inputType !== null && INPUT_BUTTON_TYPES.has(inputType) ? 1 : 0;
  x[51] = inputType !== null && INPUT_CHOICE_TYPES.has(inputType) ? 1 : 0;
  x[52] = tag !== null && VIDEO_TAGS.has(tag) ? 1 : 0;
  x[53] = tag !== null && AUDIO_TAGS.has(tag) ? 1 : 0;
  x[54] = tag !== null && SVG_TAGS.has(tag) ? 1 : 0;
  x[55] = singleChildTag !== null && (IMAGE_TAGS.has(singleChildTag) || SVG_TAGS.has(singleChildTag)) ? 1 : 0;

  // Slots 56..63: extra role disambiguation and fine-grained tag buckets.
  x[56] = role !== null && ROLE_IMGS.has(role) ? 1 : 0;
  x[57] = role !== null && (STRUCTURAL_ROLES.has(role) || PRESENTATION_ROLES.has(role)) ? 1 : 0;
  x[58] = tag !== null && ANCHOR_TAGS.has(tag) ? 1 : 0;
  x[59] = tag !== null && LIST_TAGS.has(tag) ? 1 : 0;
  x[60] = tag !== null && LISTITEM_TAGS.has(tag) ? 1 : 0;
  x[61] = tag !== null && IMAGE_TAGS.has(tag) ? 1 : 0;
  x[62] = tag !== null && NEUTRAL_CONTAINER_TAGS.has(tag) ? 1 : 0;
  x[63] = tag !== null && TEXT_TAGS.has(tag) ? 1 : 0;
  return x;
}

export function buildBREncodedGroup(
  sampleId: string,
  properties: BasicKindProperties,
  expectedLabel: BasicKindLabel,
): EncodedGroup {
  const candidates: EncodedCandidate[] = BR_LABELS.map((label) => ({
    candidateRef: `${sampleId}::${label}`,
    input: encodeBRCandidateVector(properties, label),
    optionSemantics: `judge=${label}`,
    candidateKind: "relation",
  }));
  return {
    groupRef: sampleId,
    candidates,
    allowedCandidateRefs: [`${sampleId}::${expectedLabel}`],
  };
}

export interface BRClassificationResult {
  readonly status: "judged" | "unknown";
  readonly label: BasicKindLabel | null;
  readonly probability: number;
  readonly margin: number;
  readonly scores: Readonly<Record<BasicKindLabel, number>>;
}

export function classifyBRUnified(
  properties: BasicKindProperties,
  tensors: UnifiedTensors,
  config: { readonly minProb?: number; readonly minMargin?: number } = {},
): BRClassificationResult {
  const minProb = config.minProb ?? 0.5;
  const minMargin = config.minMargin ?? 0.1;

  const rawScores = BR_LABELS.map((label) => ({
    label,
    score: forwardUnified(encodeBRCandidateVector(properties, label), tensors).score,
  }));
  let maxScore = -Infinity;
  for (const item of rawScores) {
    if (item.score > maxScore) maxScore = item.score;
  }
  const exps = rawScores.map((item) => Math.exp(item.score - maxScore));
  const sumExp = exps.reduce((acc, v) => acc + v, 0);
  const probs = rawScores.map((item, idx) => ({
    label: item.label,
    score: item.score,
    prob: (exps[idx] ?? 0) / sumExp,
  }));
  probs.sort((a, b) => b.prob - a.prob);

  const top1 = probs[0]!;
  const top2 = probs[1]!;
  const margin = top1.prob - top2.prob;
  const scoresRecord = Object.fromEntries(
    rawScores.map((item) => [item.label, item.score]),
  ) as Record<BasicKindLabel, number>;

  if (top1.prob >= minProb && margin >= minMargin) {
    return {
      status: "judged",
      label: top1.label,
      probability: top1.prob,
      margin,
      scores: scoresRecord,
    };
  }
  return {
    status: "unknown",
    label: null,
    probability: top1.prob,
    margin,
    scores: scoresRecord,
  };
}

export interface BRUnifiedTrainResult {
  readonly modelId: string;
  readonly version: string;
  readonly packagePath: string;
  readonly calibrated: false;
  readonly candidateAdoption: "not_applied";
  readonly initialLoss: number;
  readonly finalLoss: number;
  readonly completedEpochs: number;
  readonly optimizationSeconds: number;
  readonly reloadVerified: boolean;
  readonly package: UnifiedModelPackage;
}

export async function trainBRUnifiedRetention(options: {
  readonly trainGroups: readonly EncodedGroup[];
  readonly packageOutPath: string;
  readonly resources: UnifiedModelPackageResources;
  readonly modelId?: string;
  readonly version?: string;
  readonly learningRate?: number;
  readonly maxEpochs?: number;
  readonly seed?: number;
}): Promise<BRUnifiedTrainResult> {
  if (options.trainGroups.length === 0) {
    throw new TypeError("trainGroups must not be empty");
  }
  const modelId = options.modelId ?? "b-r-unified-retention";
  const version = options.version ?? "0.1.0-candidate";
  const learningRate = options.learningRate ?? 0.01;
  const maxEpochs = options.maxEpochs ?? 300;
  const seed = options.seed ?? 20261104;

  const tensors = createXavierTensors(seed) as MutableUnifiedTensors;
  const initialLoss = epochLoss(options.trainGroups, tensors).loss;

  const optStart = process.hrtime.bigint();
  let lastLoss = initialLoss;
  for (let epoch = 0; epoch < maxEpochs; epoch += 1) {
    const step = fullBatchEpochStep(tensors, options.trainGroups, learningRate);
    lastLoss = step.loss;
  }
  const optimizationSeconds = monotonicSeconds(optStart);

  const pkg = createUnifiedModelPackage({
    modelId,
    version,
    route: { domain: "browser", decisionKind: "R" },
    encoderVersion: BR_ENCODER_VERSION,
    tensors,
    resources: options.resources,
    fixedStages: ["encodeBRCandidateVector", "classifyBRUnified"],
  });

  const savedPath = await saveUnifiedModelPackageAtomic(options.packageOutPath, pkg);
  const reloaded = await loadUnifiedModelPackageFromFile(savedPath, { verifyResources: true });
  const reloadVerified = reloaded.package.modelId === modelId
    && reloaded.package.encoderVersion === BR_ENCODER_VERSION;

  return {
    modelId,
    version,
    packagePath: savedPath,
    calibrated: false,
    candidateAdoption: "not_applied",
    initialLoss,
    finalLoss: lastLoss,
    completedEpochs: maxEpochs,
    optimizationSeconds,
    reloadVerified,
    package: reloaded.package,
  };
}
