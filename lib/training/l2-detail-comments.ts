import {
  createXavierTensors,
  forwardUnified,
  type MutableUnifiedTensors,
  type UnifiedTensors,
} from "./unified-forward.js";
import { bA1FullBatchEpochStep, bA1ParameterLoss } from "./b-a1-group-loss.js";
import {
  epochLoss,
  fullBatchEpochStep,
  type EncodedCandidate,
  type EncodedGroup,
} from "./group-loss.js";
import {
  L2_COMMENT_ACTION_ENCODER_VERSION,
  L2_COMMENT_BLOCK_ENCODER_VERSION,
  L2_COMMENT_BOTTOM_ENCODER_VERSION,
  L2_COMMENT_CONTROL_ENCODER_VERSION,
  L2_COMMENT_ROLE_ENCODER_VERSION,
  L2_DETAIL_CONTENT_BLOCK_ENCODER_VERSION,
  createUnifiedModelPackage,
  loadUnifiedModelPackageFromFile,
  saveUnifiedModelPackageAtomic,
  type ModelRouteDecisionKind,
  type UnifiedModelPackage,
  type UnifiedModelPackageResources,
} from "./unified-model-package.js";
import {
  DEFAULT_L2_HUMAN_PACING_CONFIG,
  sampleHumanPacingStep,
  type L2HumanPacingConfig,
} from "./l2-search-result-links.js";
import { monotonicSeconds } from "./unified-timing.js";

export {
  L2_COMMENT_ACTION_ENCODER_VERSION,
  L2_COMMENT_BLOCK_ENCODER_VERSION,
  L2_COMMENT_BOTTOM_ENCODER_VERSION,
  L2_COMMENT_CONTROL_ENCODER_VERSION,
  L2_COMMENT_ROLE_ENCODER_VERSION,
  L2_DETAIL_CONTENT_BLOCK_ENCODER_VERSION,
};

function boolVal(v: boolean | null): number {
  return v === true ? 1 : 0;
}

function isUnmeasured(v: unknown): number {
  return v === null || v === undefined ? 1 : 0;
}

function clampUnit(v: number | null): number {
  if (v === null || v === undefined || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

export interface L2DetailTrainResult {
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

// ---------------------------------------------------------------------------
// 1) Comment Block Identification (`browser / R`)
// ---------------------------------------------------------------------------

export interface L2CommentBlockCandidateInput {
  readonly blockRef: string;
  readonly foregroundVisible: boolean | null;
  readonly inCommentRegion: boolean | null;
  readonly afterMainContent: boolean | null;
  readonly inRepeatedItemList: boolean | null;
  readonly hasAuthorOrAvatarSibling: boolean | null;
  readonly hasTimestampOrLikeSibling: boolean | null;
  readonly inNavOrRecommendOrAd: boolean | null;
  readonly textLenBand: 0 | 1 | 2 | null;
  readonly indentDepthBand: 0 | 1 | 2 | null;
}

export function encodeL2CommentBlockVector(c: L2CommentBlockCandidateInput): readonly number[] {
  const x = new Array<number>(64).fill(0);
  x[0] = boolVal(c.foregroundVisible);
  x[1] = boolVal(c.inCommentRegion);
  x[2] = boolVal(c.afterMainContent);
  x[3] = boolVal(c.inRepeatedItemList);
  x[4] = boolVal(c.hasAuthorOrAvatarSibling);
  x[5] = boolVal(c.hasTimestampOrLikeSibling);
  x[6] = boolVal(c.inNavOrRecommendOrAd);
  x[7] = c.textLenBand === 0 ? 1 : 0;
  x[8] = c.textLenBand === 1 ? 1 : 0;
  x[9] = c.textLenBand === 2 ? 1 : 0;
  x[10] = c.indentDepthBand === 0 ? 1 : 0;
  x[11] = c.indentDepthBand === 1 ? 1 : 0;
  x[12] = c.indentDepthBand === 2 ? 1 : 0;

  x[18] = isUnmeasured(c.foregroundVisible);
  x[19] = isUnmeasured(c.inCommentRegion);
  x[20] = isUnmeasured(c.afterMainContent);
  x[21] = isUnmeasured(c.inRepeatedItemList);
  x[22] = isUnmeasured(c.hasAuthorOrAvatarSibling);
  x[23] = isUnmeasured(c.hasTimestampOrLikeSibling);
  x[24] = isUnmeasured(c.inNavOrRecommendOrAd);
  x[25] = isUnmeasured(c.textLenBand);
  x[26] = isUnmeasured(c.indentDepthBand);

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2CommentBlockGroup(
  groupRef: string,
  candidates: readonly L2CommentBlockCandidateInput[],
  allowedBlockRefs: readonly string[],
): EncodedGroup {
  return {
    groupRef,
    candidates: candidates.map((c) => ({
      candidateRef: c.blockRef,
      input: encodeL2CommentBlockVector(c),
      optionSemantics: "select_comment_block",
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [...allowedBlockRefs],
  };
}

export function scoreL2CommentBlocks(
  candidates: readonly L2CommentBlockCandidateInput[],
  tensors: UnifiedTensors,
  minScore = 0.5,
): readonly { readonly blockRef: string; readonly score: number }[] {
  const out: { readonly blockRef: string; readonly score: number }[] = [];
  for (const c of candidates) {
    if (c.foregroundVisible !== true) continue;
    const score = forwardUnified(encodeL2CommentBlockVector(c), tensors).score;
    if (score >= minScore) out.push({ blockRef: c.blockRef, score });
  }
  return out.sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------------------
// 2) Comment Hierarchy Level & OP Role (`browser / R`)
// ---------------------------------------------------------------------------

export const L2_COMMENT_ROLES = Object.freeze([
  "top_level_comment",
  "nested_reply",
  "op_top_level_comment",
  "op_nested_reply",
] as const);

export type L2CommentRole = (typeof L2_COMMENT_ROLES)[number];

export interface L2CommentRoleInput {
  readonly nestingDepthBand: 0 | 1 | 2 | null;
  readonly indentedFromPrevious: boolean | null;
  readonly insideReplySubContainer: boolean | null;
  readonly hasReplyToTargetCue: boolean | null;
  readonly authorMatchesPostAuthor: boolean | null;
  readonly hasExplicitOpBadge: boolean | null;
}

export function encodeL2CommentRoleVector(
  input: L2CommentRoleInput,
  option: L2CommentRole,
): readonly number[] {
  const x = new Array<number>(64).fill(0);
  x[L2_COMMENT_ROLES.indexOf(option)] = 1;

  x[4] = input.nestingDepthBand === 0 ? 1 : 0;
  x[5] = input.nestingDepthBand === 1 ? 1 : 0;
  x[6] = input.nestingDepthBand === 2 ? 1 : 0;
  x[7] = boolVal(input.indentedFromPrevious);
  x[8] = boolVal(input.insideReplySubContainer);
  x[9] = boolVal(input.hasReplyToTargetCue);
  x[10] = boolVal(input.authorMatchesPostAuthor);
  x[11] = boolVal(input.hasExplicitOpBadge);

  x[18] = isUnmeasured(input.nestingDepthBand);
  x[19] = isUnmeasured(input.indentedFromPrevious);
  x[20] = isUnmeasured(input.insideReplySubContainer);
  x[21] = isUnmeasured(input.hasReplyToTargetCue);
  x[22] = isUnmeasured(input.authorMatchesPostAuthor);
  x[23] = isUnmeasured(input.hasExplicitOpBadge);

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2CommentRoleGroup(
  groupRef: string,
  input: L2CommentRoleInput,
  expectedRole: L2CommentRole,
): EncodedGroup {
  return {
    groupRef,
    candidates: L2_COMMENT_ROLES.map((opt) => ({
      candidateRef: `${groupRef}::${opt}`,
      input: encodeL2CommentRoleVector(input, opt),
      optionSemantics: `judge=${opt}`,
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [`${groupRef}::${expectedRole}`],
  };
}

export function classifyL2CommentRole(
  input: L2CommentRoleInput,
  tensors: UnifiedTensors,
): {
  readonly role: L2CommentRole;
  readonly level: 1 | 2;
  readonly isOpReply: boolean;
  readonly probability: number;
} {
  const scored = L2_COMMENT_ROLES.map((opt) => ({
    opt,
    score: forwardUnified(encodeL2CommentRoleVector(input, opt), tensors).score,
  }));
  let maxS = -Infinity;
  for (const s of scored) if (s.score > maxS) maxS = s.score;
  const exps = scored.map((s) => Math.exp(s.score - maxS));
  const sum = exps.reduce((a, b) => a + b, 0);
  const ranked = scored
    .map((s, i) => ({ opt: s.opt, prob: (exps[i] ?? 0) / sum }))
    .sort((a, b) => b.prob - a.prob);
  const role = ranked[0]!.opt;
  return {
    role,
    level: role === "nested_reply" || role === "op_nested_reply" ? 2 : 1,
    isOpReply: role === "op_top_level_comment" || role === "op_nested_reply",
    probability: ranked[0]!.prob,
  };
}

// ---------------------------------------------------------------------------
// 3) Comment Expand / Load-More / Pagination Control (`browser / R`)
// ---------------------------------------------------------------------------

export const L2_COMMENT_CONTROL_KINDS = Object.freeze([
  "expand_replies",
  "load_more_comments",
  "next_comment_page",
  "non_comment_control",
] as const);

export type L2CommentControlKind = (typeof L2_COMMENT_CONTROL_KINDS)[number];

export interface L2CommentControlInput {
  readonly foregroundVisible: boolean | null;
  readonly isEnabled: boolean | null;
  readonly insideCommentRegion: boolean | null;
  readonly insideSingleCommentThread: boolean | null;
  readonly hasExpandRepliesCue: boolean | null;
  readonly hasLoadMoreCommentsCue: boolean | null;
  readonly hasNextPageCue: boolean | null;
  readonly isNumericPageLink: boolean | null;
}

export function encodeL2CommentControlVector(
  input: L2CommentControlInput,
  option: L2CommentControlKind,
): readonly number[] {
  const x = new Array<number>(64).fill(0);
  x[L2_COMMENT_CONTROL_KINDS.indexOf(option)] = 1;

  x[4] = boolVal(input.foregroundVisible);
  x[5] = boolVal(input.isEnabled);
  x[6] = boolVal(input.insideCommentRegion);
  x[7] = boolVal(input.insideSingleCommentThread);
  x[8] = boolVal(input.hasExpandRepliesCue);
  x[9] = boolVal(input.hasLoadMoreCommentsCue);
  x[10] = boolVal(input.hasNextPageCue);
  x[11] = boolVal(input.isNumericPageLink);

  x[18] = isUnmeasured(input.foregroundVisible);
  x[19] = isUnmeasured(input.isEnabled);
  x[20] = isUnmeasured(input.insideCommentRegion);
  x[21] = isUnmeasured(input.insideSingleCommentThread);
  x[22] = isUnmeasured(input.hasExpandRepliesCue);
  x[23] = isUnmeasured(input.hasLoadMoreCommentsCue);
  x[24] = isUnmeasured(input.hasNextPageCue);
  x[25] = isUnmeasured(input.isNumericPageLink);

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2CommentControlGroup(
  groupRef: string,
  input: L2CommentControlInput,
  expectedKind: L2CommentControlKind,
): EncodedGroup {
  return {
    groupRef,
    candidates: L2_COMMENT_CONTROL_KINDS.map((opt) => ({
      candidateRef: `${groupRef}::${opt}`,
      input: encodeL2CommentControlVector(input, opt),
      optionSemantics: `judge=${opt}`,
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [`${groupRef}::${expectedKind}`],
  };
}

export function classifyL2CommentControl(
  input: L2CommentControlInput,
  tensors: UnifiedTensors,
): { readonly kind: L2CommentControlKind; readonly probability: number } {
  const scored = L2_COMMENT_CONTROL_KINDS.map((opt) => ({
    opt,
    score: forwardUnified(encodeL2CommentControlVector(input, opt), tensors).score,
  }));
  let maxS = -Infinity;
  for (const s of scored) if (s.score > maxS) maxS = s.score;
  const exps = scored.map((s) => Math.exp(s.score - maxS));
  const sum = exps.reduce((a, b) => a + b, 0);
  const ranked = scored
    .map((s, i) => ({ opt: s.opt, prob: (exps[i] ?? 0) / sum }))
    .sort((a, b) => b.prob - a.prob);
  return { kind: ranked[0]!.opt, probability: ranked[0]!.prob };
}

// ---------------------------------------------------------------------------
// 4) Comment Section Bottom Evaluation (`browser / E`)
// ---------------------------------------------------------------------------

export const L2_COMMENT_BOTTOM_STATES = Object.freeze([
  "at_comment_bottom",
  "not_at_comment_bottom",
] as const);

export type L2CommentBottomState = (typeof L2_COMMENT_BOTTOM_STATES)[number];

export interface L2CommentBottomInput {
  readonly scrollProgressRatio: number | null;
  readonly commentHeightGrewAfterScroll: boolean | null;
  readonly newCommentsAfterScroll: boolean | null;
  readonly hasEndOfCommentsCue: boolean | null;
  readonly hasLoadingSpinner: boolean | null;
  readonly hasMoreOrNextControlVisible: boolean | null;
}

export function encodeL2CommentBottomVector(
  input: L2CommentBottomInput,
  option: L2CommentBottomState,
): readonly number[] {
  const x = new Array<number>(64).fill(0);
  x[L2_COMMENT_BOTTOM_STATES.indexOf(option)] = 1;

  x[4] = clampUnit(input.scrollProgressRatio);
  x[5] = boolVal(input.commentHeightGrewAfterScroll);
  x[6] = boolVal(input.newCommentsAfterScroll);
  x[7] = boolVal(input.hasEndOfCommentsCue);
  x[8] = boolVal(input.hasLoadingSpinner);
  x[9] = boolVal(input.hasMoreOrNextControlVisible);

  x[18] = isUnmeasured(input.scrollProgressRatio);
  x[19] = isUnmeasured(input.commentHeightGrewAfterScroll);
  x[20] = isUnmeasured(input.newCommentsAfterScroll);
  x[21] = isUnmeasured(input.hasEndOfCommentsCue);
  x[22] = isUnmeasured(input.hasLoadingSpinner);
  x[23] = isUnmeasured(input.hasMoreOrNextControlVisible);

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2CommentBottomGroup(
  groupRef: string,
  input: L2CommentBottomInput,
  expectedState: L2CommentBottomState,
): EncodedGroup {
  return {
    groupRef,
    candidates: L2_COMMENT_BOTTOM_STATES.map((opt) => ({
      candidateRef: `${groupRef}::${opt}`,
      input: encodeL2CommentBottomVector(input, opt),
      optionSemantics: `judge=${opt}`,
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [`${groupRef}::${expectedState}`],
  };
}

export function evaluateL2CommentBottom(
  input: L2CommentBottomInput,
  tensors: UnifiedTensors,
): { readonly atCommentBottom: boolean; readonly bottomSignal: number } {
  const sAt = forwardUnified(encodeL2CommentBottomVector(input, "at_comment_bottom"), tensors).score;
  const sNot = forwardUnified(encodeL2CommentBottomVector(input, "not_at_comment_bottom"), tensors).score;
  const maxS = Math.max(sAt, sNot);
  const eAt = Math.exp(sAt - maxS);
  const eNot = Math.exp(sNot - maxS);
  const bottomSignal = eAt / (eAt + eNot);
  return { atCommentBottom: bottomSignal >= 0.5, bottomSignal };
}

// ---------------------------------------------------------------------------
// 5) Comment Collection Action Policy (`browser / A`)
// ---------------------------------------------------------------------------

export const L2_COMMENT_ACTIONS = Object.freeze([
  "expand_replies",
  "click_load_more_or_next",
  "scroll_comments",
  "stop_satisfied",
  "stop_reached_end",
  "stop_obstacle",
] as const);

export type L2CommentAction = (typeof L2_COMMENT_ACTIONS)[number];

export interface L2CommentActionStateInput {
  readonly targetReached: boolean | null;
  readonly expandableReplyCountBand: 0 | 1 | 2 | null;
  readonly hasLoadMoreOrNextControl: boolean | null;
  readonly commentsAddedThisStepBand: 0 | 1 | 2 | null;
  readonly bottomSemanticSignal: number | null;
  readonly hasEndOfCommentsCue: boolean | null;
  readonly obstacleDetected: boolean | null;
}

export function encodeL2CommentActionVector(
  state: L2CommentActionStateInput,
  action: L2CommentAction,
): readonly number[] {
  const x = new Array<number>(64).fill(0);
  x[L2_COMMENT_ACTIONS.indexOf(action)] = 1;

  x[6] = boolVal(state.targetReached);
  x[7] = state.expandableReplyCountBand === 0 ? 1 : 0;
  x[8] = state.expandableReplyCountBand === 1 ? 1 : 0;
  x[9] = state.expandableReplyCountBand === 2 ? 1 : 0;
  x[10] = boolVal(state.hasLoadMoreOrNextControl);
  x[11] = state.commentsAddedThisStepBand === 0 ? 1 : 0;
  x[12] = state.commentsAddedThisStepBand === 1 ? 1 : 0;
  x[13] = state.commentsAddedThisStepBand === 2 ? 1 : 0;
  x[14] = clampUnit(state.bottomSemanticSignal);
  x[15] = boolVal(state.hasEndOfCommentsCue);
  x[16] = boolVal(state.obstacleDetected);

  x[20] = isUnmeasured(state.targetReached);
  x[21] = isUnmeasured(state.expandableReplyCountBand);
  x[22] = isUnmeasured(state.hasLoadMoreOrNextControl);
  x[23] = isUnmeasured(state.commentsAddedThisStepBand);
  x[24] = isUnmeasured(state.bottomSemanticSignal);
  x[25] = isUnmeasured(state.hasEndOfCommentsCue);
  x[26] = isUnmeasured(state.obstacleDetected);

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2CommentActionGroup(
  groupRef: string,
  state: L2CommentActionStateInput,
  expectedAction: L2CommentAction,
): EncodedGroup {
  return {
    groupRef,
    candidates: L2_COMMENT_ACTIONS.map((action) => ({
      candidateRef: `${groupRef}::${action}`,
      input: encodeL2CommentActionVector(state, action),
      optionSemantics: `judge=${action}`,
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [`${groupRef}::${expectedAction}`],
  };
}

export function decideL2CommentAction(
  state: L2CommentActionStateInput,
  tensors: UnifiedTensors,
): { readonly action: L2CommentAction; readonly probability: number } {
  const scored = L2_COMMENT_ACTIONS.map((action) => ({
    action,
    score: forwardUnified(encodeL2CommentActionVector(state, action), tensors).score,
  }));
  let maxS = -Infinity;
  for (const s of scored) if (s.score > maxS) maxS = s.score;
  const exps = scored.map((s) => Math.exp(s.score - maxS));
  const sum = exps.reduce((a, b) => a + b, 0);
  const ranked = scored
    .map((s, i) => ({ action: s.action, prob: (exps[i] ?? 0) / sum }))
    .sort((a, b) => b.prob - a.prob);
  return { action: ranked[0]!.action, probability: ranked[0]!.prob };
}

// ---------------------------------------------------------------------------
// Unified Trainer Helper for Stage 2 Units
// ---------------------------------------------------------------------------

export async function trainL2DetailCommentUnit(options: {
  readonly trainGroups: readonly EncodedGroup[];
  readonly packageOutPath: string;
  readonly resources: UnifiedModelPackageResources;
  readonly route: { readonly domain: "browser"; readonly decisionKind: ModelRouteDecisionKind };
  readonly encoderVersion: string;
  readonly modelId: string;
  readonly mode?: "ranking" | "softmax";
  readonly version?: string;
  readonly learningRate?: number;
  readonly maxEpochs?: number;
  readonly seed?: number;
}): Promise<L2DetailTrainResult> {
  if (options.trainGroups.length === 0) throw new TypeError("trainGroups must not be empty");
  const version = options.version ?? "0.1.0-candidate";
  const learningRate = options.learningRate ?? 0.1;
  const maxEpochs = options.maxEpochs ?? 200;
  const seed = options.seed ?? 20261127;
  const mode = options.mode ?? "softmax";

  const tensors = createXavierTensors(seed) as MutableUnifiedTensors;
  const evalLoss = () => mode === "ranking"
    ? bA1ParameterLoss(options.trainGroups, tensors)
    : epochLoss(options.trainGroups, tensors).loss;

  const initialLoss = evalLoss();
  const optStart = process.hrtime.bigint();
  let lastLoss = initialLoss;
  for (let epoch = 0; epoch < maxEpochs; epoch += 1) {
    lastLoss = mode === "ranking"
      ? bA1FullBatchEpochStep(tensors, options.trainGroups, learningRate).loss
      : fullBatchEpochStep(tensors, options.trainGroups, learningRate).loss;
  }
  const optimizationSeconds = monotonicSeconds(optStart);

  const pkg = createUnifiedModelPackage({
    modelId: options.modelId,
    version,
    route: options.route,
    encoderVersion: options.encoderVersion,
    tensors,
    resources: options.resources,
    fixedStages: [options.encoderVersion],
  });

  const savedPath = await saveUnifiedModelPackageAtomic(options.packageOutPath, pkg);
  const reloaded = await loadUnifiedModelPackageFromFile(savedPath, { verifyResources: true });
  const reloadVerified = reloaded.package.modelId === options.modelId
    && reloaded.package.encoderVersion === options.encoderVersion;

  return {
    modelId: options.modelId,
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

// ---------------------------------------------------------------------------
// Stage 2 End-to-End Detail & Structured Comments JSON Extractor
// ---------------------------------------------------------------------------

export interface L2DetailMainContent {
  readonly title: string;
  readonly author: string;
  readonly bodyText: string;
  readonly images: readonly string[];
  readonly videos: readonly string[];
}

export interface L2DetailCommentObservedCandidate extends L2CommentBlockCandidateInput {
  readonly commentKey: string;
  readonly author: string;
  readonly text: string;
  readonly parentKey: string | null;
  readonly roleFeatures: L2CommentRoleInput;
}

export interface L2DetailCommentControlObserved extends L2CommentControlInput {
  readonly controlRef: string;
  readonly label: string;
}

export interface L2DetailPageSnapshot {
  readonly url: string;
  readonly isErrorPage?: boolean;
  readonly obstacleDetected: boolean;
  readonly obstacleReason?: string;
  readonly scrollY: number;
  readonly viewportHeight: number;
  readonly scrollHeight: number;
  readonly hasEndOfCommentsCue: boolean;
  readonly hasLoadingSpinner: boolean;
  readonly mainContent: L2DetailMainContent;
  readonly commentCandidates: readonly L2DetailCommentObservedCandidate[];
  readonly commentControls: readonly L2DetailCommentControlObserved[];
}

export interface L2StructuredCommentItem {
  readonly rank: number;
  readonly commentKey: string;
  readonly author: string;
  readonly text: string;
  readonly level: 1 | 2;
  readonly isOpReply: boolean;
  readonly role: L2CommentRole;
  readonly parentKey: string | null;
}

export interface L2DetailCommentsJsonInput {
  readonly detailUrl: string;
  readonly targetCommentCount?: number;
  readonly maxCommentSteps?: number;
  readonly maxReplyExpands?: number;
  readonly pacingConfig?: L2HumanPacingConfig;
}

export type L2DetailCommentsStatus =
  | "satisfied"
  | "reached_end"
  | "blocked_obstacle"
  | "navigation_error";

export interface L2DetailCommentsJsonOutput {
  readonly schema: "nnanything.l2-detail-comments.v1";
  readonly status: L2DetailCommentsStatus;
  readonly detailUrl: string;
  readonly finalUrl: string;
  readonly mainContent: L2DetailMainContent;
  readonly totalCommentsCollected: number;
  readonly topLevelCount: number;
  readonly nestedReplyCount: number;
  readonly opReplyCount: number;
  readonly comments: readonly L2StructuredCommentItem[];
  readonly commentProgress: {
    readonly stepsVisited: number;
    readonly expandedReplyCount: number;
    readonly paginationOrLoadMoreClicks: number;
    readonly atCommentBottom: boolean;
  };
  readonly obstacle: {
    readonly detected: boolean;
    readonly reason?: string;
  };
  readonly reason?: string;
}

export interface L2DetailBrowserDriver {
  goto(url: string): Promise<{ readonly ok: boolean; readonly url: string; readonly error?: string }>;
  observe(): Promise<L2DetailPageSnapshot>;
  scrollBy(deltaPx: number, delayMs: number): Promise<void>;
  clickControl(controlRef: string, pacing: L2HumanPacingConfig): Promise<boolean>;
}

export interface L2DetailCommentModels {
  readonly commentBlockTensors: UnifiedTensors;
  readonly commentRoleTensors: UnifiedTensors;
  readonly commentControlTensors: UnifiedTensors;
  readonly commentBottomTensors: UnifiedTensors;
  readonly commentActionTensors: UnifiedTensors;
}

export async function runL2DetailCommentsToJson(
  input: L2DetailCommentsJsonInput,
  driver: L2DetailBrowserDriver,
  models: L2DetailCommentModels,
): Promise<L2DetailCommentsJsonOutput> {
  const targetCommentCount = input.targetCommentCount ?? 40;
  const maxCommentSteps = input.maxCommentSteps ?? 12;
  const maxReplyExpands = input.maxReplyExpands ?? 6;
  const pacing = input.pacingConfig ?? DEFAULT_L2_HUMAN_PACING_CONFIG;

  const emptyMain: L2DetailMainContent = { title: "", author: "", bodyText: "", images: [], videos: [] };
  const nav = await driver.goto(input.detailUrl);
  if (!nav.ok) {
    return {
      schema: "nnanything.l2-detail-comments.v1",
      status: "navigation_error",
      detailUrl: input.detailUrl,
      finalUrl: nav.url || input.detailUrl,
      mainContent: emptyMain,
      totalCommentsCollected: 0,
      topLevelCount: 0,
      nestedReplyCount: 0,
      opReplyCount: 0,
      comments: [],
      commentProgress: { stepsVisited: 0, expandedReplyCount: 0, paginationOrLoadMoreClicks: 0, atCommentBottom: false },
      obstacle: { detected: false },
      reason: nav.error ?? "navigation_failed",
    };
  }

  const collected = new Map<string, L2StructuredCommentItem>();
  const clickedControls = new Set<string>();
  let stepsVisited = 0;
  let expandedReplyCount = 0;
  let paginationOrLoadMoreClicks = 0;
  let atCommentBottom = false;
  let finalUrl = nav.url;
  let mainContent = emptyMain;
  let finalStatus: L2DetailCommentsStatus = "reached_end";
  let obstacleReason: string | undefined;

  for (let step = 0; step < maxCommentSteps; step += 1) {
    stepsVisited += 1;
    const snap = await driver.observe();
    finalUrl = snap.url;
    if (snap.mainContent.bodyText.length >= mainContent.bodyText.length) {
      mainContent = snap.mainContent;
    }

    if (snap.obstacleDetected) {
      finalStatus = "blocked_obstacle";
      obstacleReason = snap.obstacleReason ?? "obstacle_detected_on_detail_page";
      break;
    }

    // 1) Identify valid comment blocks + classify hierarchy & OP role
    const scoredBlocks = scoreL2CommentBlocks(snap.commentCandidates, models.commentBlockTensors, 0.5);
    const validRefs = new Set(scoredBlocks.map((b) => b.blockRef));
    let addedThisStep = 0;
    for (const cand of snap.commentCandidates) {
      if (!validRefs.has(cand.blockRef)) continue;
      if (collected.has(cand.commentKey)) continue;
      const roleInfo = classifyL2CommentRole(cand.roleFeatures, models.commentRoleTensors);
      collected.set(cand.commentKey, {
        rank: collected.size + 1,
        commentKey: cand.commentKey,
        author: cand.author,
        text: cand.text,
        level: roleInfo.level,
        isOpReply: roleInfo.isOpReply,
        role: roleInfo.role,
        parentKey: cand.parentKey,
      });
      addedThisStep += 1;
      if (collected.size >= targetCommentCount) break;
    }

    // 2) Classify comment controls (expand replies / load more / next page)
    const expandControls: L2DetailCommentControlObserved[] = [];
    const loadOrNextControls: L2DetailCommentControlObserved[] = [];
    for (const ctrl of snap.commentControls) {
      if (clickedControls.has(ctrl.controlRef)) continue;
      const cls = classifyL2CommentControl(ctrl, models.commentControlTensors);
      if (cls.kind === "expand_replies") expandControls.push(ctrl);
      else if (cls.kind === "load_more_comments" || cls.kind === "next_comment_page") loadOrNextControls.push(ctrl);
    }

    // 3) Scroll & re-observe comment bottom state
    const pStep = sampleHumanPacingStep(pacing);
    const scrollDelta = Math.max(480, Math.round(snap.viewportHeight * 0.85) + pStep.scrollJitterPx);
    await driver.scrollBy(scrollDelta, pStep.actionDelayMs);
    const postSnap = await driver.observe();
    finalUrl = postSnap.url;

    const heightGrew = postSnap.scrollHeight > snap.scrollHeight + 30;
    const bottomEval = evaluateL2CommentBottom(
      {
        scrollProgressRatio: Math.min(1, (postSnap.scrollY + postSnap.viewportHeight) / Math.max(1, postSnap.scrollHeight)),
        commentHeightGrewAfterScroll: heightGrew,
        newCommentsAfterScroll: postSnap.commentCandidates.length > snap.commentCandidates.length,
        hasEndOfCommentsCue: postSnap.hasEndOfCommentsCue,
        hasLoadingSpinner: postSnap.hasLoadingSpinner,
        hasMoreOrNextControlVisible: loadOrNextControls.length > 0,
      },
      models.commentBottomTensors,
    );
    atCommentBottom = bottomEval.atCommentBottom;

    const targetReached = collected.size >= targetCommentCount;
    const actionEval = decideL2CommentAction(
      {
        targetReached,
        expandableReplyCountBand: expandControls.length === 0 ? 0 : expandControls.length <= 2 ? 1 : 2,
        hasLoadMoreOrNextControl: loadOrNextControls.length > 0,
        commentsAddedThisStepBand: addedThisStep === 0 ? 0 : addedThisStep < 5 ? 1 : 2,
        bottomSemanticSignal: bottomEval.bottomSignal,
        hasEndOfCommentsCue: postSnap.hasEndOfCommentsCue,
        obstacleDetected: postSnap.obstacleDetected,
      },
      models.commentActionTensors,
    );

    if (targetReached || actionEval.action === "stop_satisfied") {
      finalStatus = targetReached ? "satisfied" : "reached_end";
      break;
    }
    if (actionEval.action === "stop_obstacle" || postSnap.obstacleDetected) {
      finalStatus = "blocked_obstacle";
      obstacleReason = postSnap.obstacleReason ?? "obstacle_detected_in_comments";
      break;
    }
    if (actionEval.action === "expand_replies" && expandControls.length > 0 && expandedReplyCount < maxReplyExpands) {
      const targetCtrl = expandControls[0]!;
      clickedControls.add(targetCtrl.controlRef);
      if (await driver.clickControl(targetCtrl.controlRef, pacing)) {
        expandedReplyCount += 1;
        continue;
      }
    }
    if (actionEval.action === "click_load_more_or_next" && loadOrNextControls.length > 0) {
      const targetCtrl = loadOrNextControls[0]!;
      clickedControls.add(targetCtrl.controlRef);
      if (await driver.clickControl(targetCtrl.controlRef, pacing)) {
        paginationOrLoadMoreClicks += 1;
        continue;
      }
    }
    if (actionEval.action === "scroll_comments" && (heightGrew || !bottomEval.atCommentBottom)) {
      continue;
    }
    finalStatus = "reached_end";
    break;
  }

  const comments = [...collected.values()];
  return {
    schema: "nnanything.l2-detail-comments.v1",
    status: finalStatus,
    detailUrl: input.detailUrl,
    finalUrl,
    mainContent,
    totalCommentsCollected: comments.length,
    topLevelCount: comments.filter((c) => c.level === 1).length,
    nestedReplyCount: comments.filter((c) => c.level === 2).length,
    opReplyCount: comments.filter((c) => c.isOpReply).length,
    comments,
    commentProgress: {
      stepsVisited,
      expandedReplyCount,
      paginationOrLoadMoreClicks,
      atCommentBottom,
    },
    obstacle: obstacleReason ? { detected: true, reason: obstacleReason } : { detected: false },
  };
}

// ---------------------------------------------------------------------------
// 6) Detail Main Content Block Classifier (`browser / R`)
// ---------------------------------------------------------------------------

export const L2_DETAIL_CONTENT_BLOCK_ROLES = Object.freeze([
  "post_title",
  "post_author",
  "post_body",
  "non_post_chrome",
] as const);

export type L2DetailContentBlockRole = (typeof L2_DETAIL_CONTENT_BLOCK_ROLES)[number];

export interface L2DetailContentBlockInput {
  readonly foregroundVisible: boolean | null;
  readonly inMainContentRegion: boolean | null;
  readonly inNavOrHeaderOrChrome: boolean | null;
  readonly inCommentOrRecommend: boolean | null;
  readonly isHeadingOrTitleTag: boolean | null;
  readonly isAuthorLinkOrNameNode: boolean | null;
  readonly isParagraphOrArticleText: boolean | null;
  readonly beforeCommentRegion: boolean | null;
  readonly textLenBand: 0 | 1 | 2 | null;
  readonly hasChromeControlWords: boolean | null;
}

export function encodeL2DetailContentBlockVector(
  input: L2DetailContentBlockInput,
  option: L2DetailContentBlockRole,
): readonly number[] {
  const x = new Array<number>(64).fill(0);
  x[L2_DETAIL_CONTENT_BLOCK_ROLES.indexOf(option)] = 1;

  x[4] = boolVal(input.foregroundVisible);
  x[5] = boolVal(input.inMainContentRegion);
  x[6] = boolVal(input.inNavOrHeaderOrChrome);
  x[7] = boolVal(input.inCommentOrRecommend);
  x[8] = boolVal(input.isHeadingOrTitleTag);
  x[9] = boolVal(input.isAuthorLinkOrNameNode);
  x[10] = boolVal(input.isParagraphOrArticleText);
  x[11] = boolVal(input.beforeCommentRegion);
  x[12] = input.textLenBand === 0 ? 1 : 0;
  x[13] = input.textLenBand === 1 ? 1 : 0;
  x[14] = input.textLenBand === 2 ? 1 : 0;
  x[15] = boolVal(input.hasChromeControlWords);

  x[18] = isUnmeasured(input.foregroundVisible);
  x[19] = isUnmeasured(input.inMainContentRegion);
  x[20] = isUnmeasured(input.inNavOrHeaderOrChrome);
  x[21] = isUnmeasured(input.inCommentOrRecommend);
  x[22] = isUnmeasured(input.isHeadingOrTitleTag);
  x[23] = isUnmeasured(input.isAuthorLinkOrNameNode);
  x[24] = isUnmeasured(input.isParagraphOrArticleText);
  x[25] = isUnmeasured(input.beforeCommentRegion);
  x[26] = isUnmeasured(input.textLenBand);
  x[27] = isUnmeasured(input.hasChromeControlWords);

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2DetailContentBlockGroup(
  groupRef: string,
  input: L2DetailContentBlockInput,
  expectedRole: L2DetailContentBlockRole,
): EncodedGroup {
  return {
    groupRef,
    candidates: L2_DETAIL_CONTENT_BLOCK_ROLES.map((opt) => ({
      candidateRef: `${groupRef}::${opt}`,
      input: encodeL2DetailContentBlockVector(input, opt),
      optionSemantics: `judge=${opt}`,
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [`${groupRef}::${expectedRole}`],
  };
}
