import { mkdir, open, readFile, rename, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  UNIFIED_PARAMETER_COUNTS,
  type UnifiedTensors,
} from "./unified-forward.js";
import { UNIFIED_INPUT_SCHEMA, UNIFIED_ENCODER_VERSION } from "./unified-encoder.js";
import { BA1_ENCODER_VERSION } from "./b-a1-route-encoder.js";
import { CLI_ENCODER_VERSION, CLI_RAW_ENCODER_VERSION } from "./cli-route-encoder.js";
import { isLiteralSearchEncoder, LITERAL_SEARCH_RESOURCE_SCHEMAS } from "./literal-search-encoder.js";
import {
  isValueFlowBranchEncoder, isValueFlowLocalParameterEncoder, valueFlowBranchModelId,
  VALUE_FLOW_LOCAL_PARAMETER_EXPERIMENT_ID, VALUE_FLOW_LOCAL_PARAMETER_WIDE_EXPERIMENT_ID,
  VALUE_FLOW_PROPERTY_ORIGIN_ENCODER_VERSION, VALUE_FLOW_PROPERTY_ORIGIN_EXPERIMENT_ID,
  VALUE_FLOW_RETURN_ORIGIN_ENCODER_VERSION, VALUE_FLOW_RETURN_ORIGIN_EXPERIMENT_ID,
} from "./value-flow-branch-encoder.js";

export const SYMBOL_SELECTOR_ENCODER_VERSION = "nnanything.tsjs.symbol-selector.encoder.v1";
export const SYMBOL_SELECTOR_MODEL_ID = "nn-code.tsjs.symbol-selector.r";
export const NAMED_DECLARATION_ENCODER_VERSION = "nnanything.tsjs.symbol-selector.named-declaration.encoder.v2";
export const NAMED_DECLARATION_MODEL_ID = "tsjs.symbol-selector.named-declaration.v2";
export const NAMED_REEXPORT_ENCODER_VERSION = "nnanything.tsjs.symbol-selector.named-reexport.encoder.v3";
export const NAMED_REEXPORT_MODEL_ID = "tsjs.symbol-selector.named-reexport.v3";
export const RUST_DECLARATION_ENCODER_VERSION = "nnanything.rust.declaration.encoder.v1";
export const RUST_DECLARATION_DOC_ENCODER_VERSION = "nnanything.rust.declaration.encoder.v2";
export const RUST_DECLARATION_INNER_DOC_ENCODER_VERSION = "nnanything.rust.declaration.encoder.v3";
export const RUST_DECLARATION_MODEL_ID = "nn-code.rust.declarations.r";
export const CPP_DECLARATION_ENCODER_VERSION = "nnanything.cpp.declaration.encoder.v1";
export const CPP_DECLARATION_MODEL_ID = "nn-code.cpp.declarations.r";
export const SWIFT_QUERY_MODEL_ID = "nn-code.swift.source-query.r";
export const SWIFT_QUERY_ENCODER_VERSION = "nnanything.swift.source-query.encoder.v1";
export const SWIFT_QUERY_DIAGNOSTIC_VERSION = "0.1.0-swift-source-query-diagnostic";
export const SWIFT_QUERY_TRAINED_VERSION = "0.1.0-swift-source-query-candidate";
export const SWIFT_QUERY_AMBIGUITY_VERSION = "0.1.1-swift-source-query-candidate";
export const SWIFT_QUERY_CONTRAST_ENCODER_VERSION = "nnanything.swift.source-query.encoder.v2";
export const SWIFT_QUERY_CONTRAST_TRAINED_VERSION = "0.2.0-swift-source-query-candidate";
export const CPP_DECLARATION_FROZEN_VERSION = "0.1.0-cpp-declaration-frozen-candidate";
export const CPP_DECLARATION_DIAGNOSTIC_VERSION = "0.1.0-cpp-declaration-diagnostic";
export const CPP_DECLARATION_TRAINED_VERSION = "0.2.0-cpp-declaration-candidate";
export const CPP_DECLARATION_REPLAY_VERSION = "0.3.0-cpp-declaration-replay-candidate";
export const CPP_DIRECT_CALL_ENCODER_VERSION = "nnanything.cpp.direct-call.encoder.v1";
export const CPP_DIRECT_CALL_MODEL_ID = "nn-code.cpp.direct-call.r";
export const CPP_DIRECT_CALL_DIAGNOSTIC_VERSION = "0.1.0-cpp-direct-call-diagnostic";
export const CPP_DIRECT_CALL_FROZEN_VERSION = "0.1.0-cpp-direct-call-frozen-candidate";
export const CPP_DIRECT_CALL_TRAINED_VERSION = "0.2.0-cpp-direct-call-candidate";
export const CPP_TWO_HOP_ENCODER_VERSION = "nnanything.cpp.direct-call-two-hop.encoder.v1";
export const CPP_TWO_HOP_MODEL_ID = "nn-code.cpp.direct-call-two-hop.r";
export const CPP_TWO_HOP_DIAGNOSTIC_VERSION = "0.1.0-cpp-direct-call-two-hop-diagnostic";
export const CPP_TWO_HOP_FROZEN_VERSION = "0.1.0-cpp-direct-call-two-hop-frozen-candidate";
export const CPP_TWO_HOP_TRAINED_VERSION = "0.2.0-cpp-direct-call-two-hop-candidate";
export const CPP_NAMED_CALL_REFS_ENCODER_VERSION = "nnanything.cpp.named-direct-references.encoder.v2";
export const CPP_NAMED_CALL_REFS_MODEL_ID = "nn-code.cpp.named-direct-references.r";
export const CPP_NAMED_CALL_REFS_DIAGNOSTIC_VERSION = "0.1.1-cpp-named-direct-references-diagnostic";
export const CPP_NAMED_CALL_REFS_FROZEN_VERSION = "0.1.0-cpp-named-direct-references-frozen-candidate";
export const CPP_NAMED_CALL_REFS_TRAINED_VERSION = "0.2.0-cpp-named-direct-references-candidate";
export const CPP_LOCAL_ORIGIN_ENCODER_VERSION = "nnanything.cpp.local-origin.encoder.v2";
export const CPP_LOCAL_ORIGIN_MODEL_ID = "nn-code.cpp.local-origin.r";
export const CPP_LOCAL_ORIGIN_DIAGNOSTIC_VERSION = "0.1.1-cpp-local-origin-diagnostic";
export const CPP_LOCAL_ORIGIN_FROZEN_VERSION = "0.1.0-cpp-local-origin-frozen-candidate";
export const CPP_LOCAL_ORIGIN_TRAINED_VERSION = "0.2.0-cpp-local-origin-candidate";
export const CPP_LOCAL_ORIGIN_SCOPE_REPLAY_VERSION = "0.3.0-cpp-local-origin-scope-replay-candidate";
export const CPP_LOCAL_ORIGIN_TEMPORAL_REPLAY_VERSION = "0.4.0-cpp-local-origin-temporal-replay-candidate";
export const CPP_LOCAL_ORIGIN_ORDER_ENCODER_VERSION = "nnanything.cpp.local-origin.encoder.v3";
export const CPP_LOCAL_ORIGIN_ORDER_DIAGNOSTIC_VERSION = "0.1.2-cpp-local-origin-order-diagnostic";
export const CPP_LOCAL_ORIGIN_ORDER_FROZEN_VERSION = "0.1.0-cpp-local-origin-order-frozen-candidate";
export const CPP_LOCAL_ORIGIN_ORDER_TRAINED_VERSION = "0.5.0-cpp-local-origin-order-candidate";
export const CPP_LOCAL_SINK_ENCODER_VERSION = "nnanything.cpp.local-sink.encoder.v1";
export const CPP_LOCAL_SINK_MODEL_ID = "nn-code.cpp.local-sink.r";
export const CPP_LOCAL_SINK_DIAGNOSTIC_VERSION = "0.1.0-cpp-local-sink-diagnostic";
export const CPP_LOCAL_SINK_FROZEN_VERSION = "0.1.0-cpp-local-sink-frozen-candidate";
export const CPP_LOCAL_SINK_TRAINED_VERSION = "0.2.0-cpp-local-sink-candidate";
export const CPP_LOCAL_SINK_ORDER_ENCODER_VERSION = "nnanything.cpp.local-sink.encoder.v2";
export const CPP_LOCAL_SINK_ORDER_DIAGNOSTIC_VERSION = "0.1.1-cpp-local-sink-order-diagnostic";
export const CPP_LOCAL_SINK_ORDER_FROZEN_VERSION = "0.1.0-cpp-local-sink-order-frozen-candidate";
export const CPP_LOCAL_SINK_ORDER_TRAINED_VERSION = "0.3.0-cpp-local-sink-order-candidate";
export const CPP_LOCAL_SINK_ORDER_BALANCED_VERSION = "0.3.1-cpp-local-sink-order-balanced-candidate";
export const CPP_LOCAL_SINK_SCOPE_REPLAY_VERSION = "0.4.0-cpp-local-sink-scope-replay-candidate";
export const CPP_LOCAL_SINK_COMPETITION_REPLAY_VERSION = "0.5.0-cpp-local-sink-competition-replay-candidate";
export const CPP_LOCAL_SINK_BLOCK_ORDER_REPLAY_VERSION = "0.6.0-cpp-local-sink-block-order-replay-candidate";
export const CPP_LOCAL_SINK_INVARIANT_ENCODER_VERSION = "nnanything.cpp.local-sink.encoder.v3";
export const CPP_LOCAL_SINK_INVARIANT_DIAGNOSTIC_VERSION = "0.1.2-cpp-local-sink-invariant-diagnostic";
export const CPP_LOCAL_SINK_INVARIANT_FROZEN_VERSION = "0.1.0-cpp-local-sink-invariant-frozen-candidate";
export const CPP_LOCAL_SINK_INVARIANT_TRAINED_VERSION = "0.7.0-cpp-local-sink-invariant-candidate";
export const RUST_CALL_RELATION_ENCODER_VERSION = "nnanything.rust.call-relation.encoder.v1";
export const RUST_CALL_RELATION_LEXICAL_ENCODER_VERSION = "nnanything.rust.call-relation.encoder.v2";
export const RUST_CALL_RELATION_MODEL_ID = "nn-code.rust.call-relation.r";
export const RUST_CALL_RELATION_FROZEN_VERSION = "0.1.0-rust-call-relation-frozen-candidate";
export const RUST_CALL_RELATION_LEXICAL_FROZEN_VERSION = "0.1.1-rust-call-relation-frozen-candidate";
export const RUST_CALL_RELATION_LEXICAL_TRAINED_VERSION = "0.2.2-rust-call-relation-candidate";
export const RUST_CALL_RELATION_PAIRED_VERSION = "0.2.3-rust-call-relation-candidate";
export const RUST_CALL_RELATION_DIAGNOSTIC_VERSION = "0.1.0-rust-call-relation-diagnostic";
export const RUST_CALL_RELATION_TRAINED_VERSION = "0.2.0-rust-call-relation-candidate";
export const RUST_CALL_RELATION_BALANCED_VERSION = "0.2.1-rust-call-relation-candidate";
export const RUST_PINNED_CALL_ENCODER_VERSION = "nnanything.rust.pinned-call.encoder.v1";
export const RUST_PINNED_CALL_MODEL_ID = "nn-code.rust.pinned-call.r";
export const RUST_PINNED_CALL_FROZEN_VERSION = "0.1.0-rust-pinned-call-frozen-candidate";
export const RUST_PINNED_CALL_DIAGNOSTIC_VERSION = "0.1.0-rust-pinned-call-diagnostic";
export const RUST_PINNED_CALL_TRAINED_VERSION = "0.2.0-rust-pinned-call-candidate";
export const RUST_PINNED_CALL_BALANCED_VERSION = "0.2.1-rust-pinned-call-candidate";
export const RUST_PINNED_CALL_REFINED_VERSION = "0.2.2-rust-pinned-call-candidate";
export const RUST_PINNED_CALL_STATE_ENCODER_VERSION = "nnanything.rust.pinned-call.encoder.v2";
export const RUST_PINNED_CALL_STATE_FROZEN_VERSION = "0.1.1-rust-pinned-call-frozen-candidate";
export const RUST_PINNED_CALL_STATE_DIAGNOSTIC_VERSION = "0.1.1-rust-pinned-call-diagnostic";
export const RUST_PINNED_CALL_STATE_TRAINED_VERSION = "0.2.3-rust-pinned-call-candidate";
export const RUST_VALUE_RELATION_ENCODER_VERSION = "nnanything.rust.local-value.encoder.v1";
export const RUST_VALUE_SCOPE_ENCODER_VERSION = "nnanything.rust.local-value.encoder.v2";
export const RUST_VALUE_RELATION_MODEL_ID = "nn-code.rust.local-value.r";
export const RUST_VALUE_RELATION_FROZEN_VERSION = "0.1.0-rust-local-value-frozen-candidate";
export const RUST_VALUE_SCOPE_FROZEN_VERSION = "0.1.1-rust-local-value-frozen-candidate";
export const RUST_VALUE_RELATION_TRAINED_VERSION = "0.2.0-rust-local-value-candidate";
export const RUST_VALUE_RELATION_COVERAGE_VERSION = "0.2.1-rust-local-value-candidate";
export const RUST_VALUE_SCOPE_TRAINED_VERSION = "0.2.2-rust-local-value-candidate";
export const RUST_VALUE_SINK_ENCODER_VERSION = "nnanything.rust.local-sink.encoder.v1";
export const RUST_VALUE_SINK_SCOPE_ENCODER_VERSION = "nnanything.rust.local-sink.encoder.v2";
export const RUST_VALUE_SINK_MODEL_ID = "nn-code.rust.local-sink.r";
export const RUST_VALUE_SINK_FROZEN_VERSION = "0.1.0-rust-local-sink-frozen-candidate";
export const RUST_VALUE_SINK_DIAGNOSTIC_VERSION = "0.1.0-rust-local-sink-diagnostic";
export const RUST_VALUE_SINK_TRAINED_VERSION = "0.2.0-rust-local-sink-candidate";
export const RUST_VALUE_SINK_ORDINAL_VERSION = "0.2.1-rust-local-sink-candidate";
export const RUST_VALUE_SINK_SCOPE_FROZEN_VERSION = "0.1.1-rust-local-sink-frozen-candidate";
export const RUST_VALUE_SINK_SCOPE_DIAGNOSTIC_VERSION = "0.1.1-rust-local-sink-diagnostic";
export const RUST_VALUE_SINK_SCOPE_TRAINED_VERSION = "0.2.2-rust-local-sink-candidate";
export const RUST_MODULE_LAYOUT_ENCODER_VERSION = "nnanything.rust.module-layout.encoder.v1";
export const RUST_MODULE_LAYOUT_MODEL_ID = "nn-code.rust.module-layout.r";
export const RUST_MODULE_LAYOUT_FROZEN_VERSION = "0.1.0-rust-module-layout-frozen-candidate";
export const RUST_MODULE_LAYOUT_DIAGNOSTIC_VERSION = "0.1.0-rust-module-layout-diagnostic";
export const RUST_MODULE_LAYOUT_TRAINED_VERSION = "0.2.0-rust-module-layout-candidate";
export const RUST_MODULE_LAYOUT_BALANCED_VERSION = "0.2.1-rust-module-layout-candidate";
export const RUST_VALUE_RELATION_DIAGNOSTIC_VERSION = "0.1.0-rust-local-value-diagnostic";
export const RUST_DECLARATION_FROZEN_VERSION = "0.1.0-rust-declarations-r6-frozen-candidate";
export const RUST_DECLARATION_BALANCED_VERSION = "0.2.2-rust-declarations-candidate";
export const RUST_DECLARATION_HEADER_CONTRAST_VERSION = "0.2.3-rust-declarations-candidate";
export const RUST_DECLARATION_DOC_FROZEN_VERSION = "0.2.3-rust-declarations-doc-frozen-candidate";
export const RUST_DECLARATION_DOC_TRAINED_VERSION = "0.2.4-rust-declarations-doc-candidate";
export const RUST_DECLARATION_MACRO_REPLAY_VERSION = "0.2.5-rust-declarations-macro-candidate";
export const RUST_DECLARATION_INNER_DOC_FROZEN_VERSION = "0.2.6-rust-declarations-inner-doc-frozen";
export const RUST_DECLARATION_INNER_DOC_TRAINED_VERSION = "0.2.6-rust-declarations-inner-doc-candidate";
export const RUST_DECLARATION_INNER_DOC_BALANCED_VERSION = "0.2.7-rust-declarations-inner-doc-balanced-candidate";
export const RUST_DECLARATION_TRAINED_VERSIONS: readonly string[] = [
  "0.2.0-rust-declarations-candidate", "0.2.1-rust-declarations-candidate",
  RUST_DECLARATION_BALANCED_VERSION, RUST_DECLARATION_HEADER_CONTRAST_VERSION,
];
export const PYTHON_SYMBOL_ENCODER_VERSION = "nnanything.python.symbol-selector.encoder.v1";
export const PYTHON_SYMBOL_MODEL_ID = "python.symbol-selector.v1";
export const PYTHON_SYMBOL_FROZEN_VERSION = "0.1.0-frozen-candidate";
export const PYTHON_SYMBOL_TRAINED_VERSION = "0.2.0-python-binding-candidate";
export const PYTHON_SYMBOL_CONTEXT_ENCODER_VERSION = "nnanything.python.symbol-selector.encoder.v2";
export const PYTHON_SYMBOL_CONTEXT_MODEL_ID = "python.symbol-selector.v2";
export const PYTHON_SYMBOL_CONTEXT_FROZEN_VERSION = "0.1.0-lexical-context-frozen-candidate";
export const PYTHON_SYMBOL_CONTEXT_TRAINED_VERSION = "0.2.0-lexical-context-candidate";
export const PYTHON_SYMBOL_CONTEXT_ORDER_REPLAY_VERSION = "0.2.1-lexical-context-candidate";
export const PYTHON_STATIC_ALIAS_ENCODER_VERSION = "nnanything.python.static-alias-selector.encoder.v1";
export const PYTHON_STATIC_ALIAS_MODEL_ID = "python.static-alias-selector.v1";
export const PYTHON_STATIC_ALIAS_FROZEN_VERSION = "0.1.0-static-alias-frozen-candidate";
export const PYTHON_STATIC_ALIAS_CONTEXT_ENCODER_VERSION = "nnanything.python.static-alias-selector.encoder.v2";
export const PYTHON_STATIC_ALIAS_CONTEXT_MODEL_ID = "python.static-alias-selector.v2";
export const PYTHON_STATIC_ALIAS_CONTEXT_FROZEN_VERSION = "0.1.0-header-static-alias-frozen-candidate";
export const PYTHON_STATIC_ALIAS_TRAINED_VERSION = "0.2.0-static-alias-candidate";
export const PYTHON_LOCAL_VALUE_MODEL_ID = "python.local-value-flow.v1";
export const PYTHON_LOCAL_VALUE_ENCODER_VERSION = "nnanything.python.local-value-flow.encoder.v1";
export const PYTHON_LOCAL_VALUE_FROZEN_VERSION = "0.1.0-local-value-flow-frozen-candidate";
export const PYTHON_LOCAL_VALUE_TRAINED_VERSION = "0.2.0-local-value-flow-candidate";
export const PYTHON_CALL_MODEL_ID = "python.call-frontier.v1";
export const PYTHON_CALL_ENCODER_VERSION = "nnanything.python.call-frontier.encoder.v1";
export const PYTHON_CALL_FROZEN_VERSION = "0.1.0-two-hop-frozen-candidate";
export const PYTHON_CALL_TRAINED_VERSION = "0.2.0-two-hop-call-candidate";

export function pythonAnalysisModel(encoderVersion: string) {
  if (encoderVersion === PYTHON_CALL_ENCODER_VERSION) {
    return { id: PYTHON_CALL_MODEL_ID, initial: PYTHON_CALL_FROZEN_VERSION, trained: PYTHON_CALL_TRAINED_VERSION };
  }
  if (encoderVersion === PYTHON_LOCAL_VALUE_ENCODER_VERSION) {
    return { id: PYTHON_LOCAL_VALUE_MODEL_ID, initial: PYTHON_LOCAL_VALUE_FROZEN_VERSION, trained: PYTHON_LOCAL_VALUE_TRAINED_VERSION };
  }
  return undefined;
}

export const BR_ENCODER_VERSION = "nnanything.browser.b-r-basic-kind.encoder.v1";
export const L2_SEARCH_LINKS_ENCODER_VERSION = "nnanything.browser.l2-search-result-links.encoder.v1";
export const L2_PAGINATION_ENCODER_VERSION = "nnanything.browser.l2-pagination-control.encoder.v1";
export const L2_PAGE_ACTION_ENCODER_VERSION = "nnanything.browser.l2-page-action.encoder.v1";
export const L2_PAGE_BOTTOM_ENCODER_VERSION = "nnanything.browser.l2-page-bottom.encoder.v1";
export const L2_DEDUP_ENCODER_VERSION = "nnanything.browser.l2-dedup-relation.encoder.v1";
export const L2_COUNT_SATISFACTION_ENCODER_VERSION = "nnanything.browser.l2-count-satisfaction.encoder.v1";
export const L2_COMMENT_BLOCK_ENCODER_VERSION = "nnanything.browser.l2-comment-block.encoder.v1";
export const L2_COMMENT_ROLE_ENCODER_VERSION = "nnanything.browser.l2-comment-role.encoder.v1";
export const L2_COMMENT_CONTROL_ENCODER_VERSION = "nnanything.browser.l2-comment-control.encoder.v1";
export const L2_COMMENT_BOTTOM_ENCODER_VERSION = "nnanything.browser.l2-comment-bottom.encoder.v1";
export const L2_COMMENT_ACTION_ENCODER_VERSION = "nnanything.browser.l2-comment-action.encoder.v1";
export const L2_DETAIL_CONTENT_BLOCK_ENCODER_VERSION = "nnanything.browser.l2-detail-content-block.encoder.v1";
export const L2_AUTH_CONTROL_ENCODER_VERSION = "nnanything.browser.l2-auth-control.encoder.v1";
export const L2_AUTH_ACTION_ENCODER_VERSION = "nnanything.browser.l2-auth-action.encoder.v1";
export const L2_TICKET_CONTROL_ENCODER_VERSION = "nnanything.browser.l2-ticket-control.encoder.v1";
export const L2_TICKET_ACTION_ENCODER_VERSION = "nnanything.browser.l2-ticket-action.encoder.v1";

export const UNIFIED_MODEL_PACKAGE_SCHEMA = "nnanything.unified.model-package.v1";
export const MODEL_NOT_FOUND = "MODEL_NOT_FOUND" as const;
export const MODEL_INCOMPATIBLE = "MODEL_INCOMPATIBLE" as const;

export type ModelRouteDecisionKind = "R" | "D" | "E" | "A";

export interface ModelRoute {
  readonly domain: string;
  readonly decisionKind: ModelRouteDecisionKind;
}

export interface UnifiedModelPackageResources {
  readonly thresholdsRef: string;
  readonly thresholdsSchema: string;
  readonly missingModeTableRef: string;
  readonly missingModeSchema: string;
  readonly slotMapRef?: string;
}

export function unifiedTrainingResourceSchemas(encoderVersion: string) {
  return isLiteralSearchEncoder(encoderVersion) ? LITERAL_SEARCH_RESOURCE_SCHEMAS : {
    thresholdsSchema: "nnanything.feature-thresholds.v1",
    missingModeSchema: "nnanything.unified.missing-mode.v1",
  };
}

export interface UnifiedModelPackage {
  readonly schema: typeof UNIFIED_MODEL_PACKAGE_SCHEMA;
  readonly modelId: string;
  readonly version: string;
  readonly route: ModelRoute;
  readonly inputSchema: typeof UNIFIED_INPUT_SCHEMA;
  readonly encoderVersion: string;
  readonly architecture: {
    readonly input: 64;
    readonly hidden: readonly [64, 64];
    readonly output: 1;
    readonly activation: "relu";
  };
  readonly tensors: UnifiedTensors;
  readonly outputContract: {
    readonly kind: "scalar-score";
    readonly groupNormalization: "outside-model";
  };
  readonly resources: UnifiedModelPackageResources;
  readonly fixedStages: readonly string[];
  readonly calibration?: "uncalibrated";
  readonly adoption?: "not_applied";
}

export interface ResolvedPackageResources {
  readonly thresholdsPath: string;
  readonly missingModeTablePath: string;
  readonly slotMapPath: string | null;
}

export interface UnifiedModelPackageBinding {
  readonly packageRef: string;
  readonly modelId: string;
  readonly version: string;
  readonly route: ModelRoute;
  readonly tensors: UnifiedTensors;
  readonly resources: ResolvedPackageResources;
}

export interface UnifiedModelPackageResource {
  readonly packagePath: string;
  readonly package: UnifiedModelPackage;
  readonly resolvedResources: ResolvedPackageResources;
  bind(): UnifiedModelPackageBinding;
}

export class UnifiedModelPackageError extends Error {
  readonly code: typeof MODEL_NOT_FOUND | typeof MODEL_INCOMPATIBLE;
  readonly detail: Readonly<Record<string, unknown>>;

  constructor(
    code: typeof MODEL_NOT_FOUND | typeof MODEL_INCOMPATIBLE,
    message: string,
    detail: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = "UnifiedModelPackageError";
    this.code = code;
    this.detail = { ...detail, code };
  }
}

function incompatible(message: string, detail: Readonly<Record<string, unknown>> = {}): UnifiedModelPackageError {
  return new UnifiedModelPackageError(MODEL_INCOMPATIBLE, message, detail);
}

function notFound(message: string, detail: Readonly<Record<string, unknown>> = {}): UnifiedModelPackageError {
  return new UnifiedModelPackageError(MODEL_NOT_FOUND, message, detail);
}

function assertObject(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw incompatible(`${label} must be an object`, { label });
  }
  return value as Record<string, unknown>;
}

function assertString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw incompatible(`${label} must be a non-empty string`, { label });
  }
  return value;
}

function assertExactNumber(value: unknown, expected: number, label: string): void {
  if (value !== expected) {
    throw incompatible(`${label} must be ${expected}`, { label, expected, actual: value });
  }
}

function assertFiniteArray(value: unknown, label: string, expectedLength: number): number[] {
  if (!Array.isArray(value) || value.length !== expectedLength) {
    throw incompatible(`${label} must have ${expectedLength} entries`, {
      label,
      expectedLength,
      actualLength: Array.isArray(value) ? value.length : null,
    });
  }
  return value.map((entry, index) => {
    if (typeof entry !== "number" || !Number.isFinite(entry)) {
      throw incompatible(`${label}[${index}] must be finite`, { label });
    }
    return entry;
  });
}

function validateTensors(raw: unknown): UnifiedTensors {
  const tensors = assertObject(raw, "tensors");
  return {
    W1: assertFiniteArray(tensors.W1, "tensors.W1", UNIFIED_PARAMETER_COUNTS.W1),
    b1: assertFiniteArray(tensors.b1, "tensors.b1", UNIFIED_PARAMETER_COUNTS.b1),
    W2: assertFiniteArray(tensors.W2, "tensors.W2", UNIFIED_PARAMETER_COUNTS.W2),
    b2: assertFiniteArray(tensors.b2, "tensors.b2", UNIFIED_PARAMETER_COUNTS.b2),
    W3: assertFiniteArray(tensors.W3, "tensors.W3", UNIFIED_PARAMETER_COUNTS.W3),
    b3: assertFiniteArray(tensors.b3, "tensors.b3", UNIFIED_PARAMETER_COUNTS.b3),
  };
}

function validateArchitecture(raw: unknown): UnifiedModelPackage["architecture"] {
  const architecture = assertObject(raw, "architecture");
  assertExactNumber(architecture.input, 64, "architecture.input");
  assertExactNumber(architecture.output, 1, "architecture.output");
  if (architecture.activation !== "relu") {
    throw incompatible("architecture.activation must be relu", { actual: architecture.activation });
  }
  if (!Array.isArray(architecture.hidden) || architecture.hidden.length !== 2) {
    throw incompatible("architecture.hidden must have two entries", { actual: architecture.hidden });
  }
  assertExactNumber(architecture.hidden[0], 64, "architecture.hidden[0]");
  assertExactNumber(architecture.hidden[1], 64, "architecture.hidden[1]");
  return { input: 64, hidden: [64, 64], output: 1, activation: "relu" };
}

function validateRoute(raw: unknown): ModelRoute {
  const route = assertObject(raw, "route");
  const domain = assertString(route.domain, "route.domain");
  const decisionKind = route.decisionKind;
  if (decisionKind !== "R" && decisionKind !== "D" && decisionKind !== "E" && decisionKind !== "A") {
    throw incompatible("route.decisionKind must be one of R/D/E/A", { actual: decisionKind });
  }
  return { domain, decisionKind };
}

export function rustCallRelationFrozenVersion(encoderVersion: string): string | undefined {
  if (encoderVersion === RUST_CALL_RELATION_ENCODER_VERSION) return RUST_CALL_RELATION_FROZEN_VERSION;
  if (encoderVersion === RUST_CALL_RELATION_LEXICAL_ENCODER_VERSION) return RUST_CALL_RELATION_LEXICAL_FROZEN_VERSION;
  return undefined;
}

export function rustValueRelationFrozenVersion(encoderVersion: string): string | undefined {
  if (encoderVersion === RUST_VALUE_RELATION_ENCODER_VERSION) return RUST_VALUE_RELATION_FROZEN_VERSION;
  if (encoderVersion === RUST_VALUE_SCOPE_ENCODER_VERSION) return RUST_VALUE_SCOPE_FROZEN_VERSION;
  return undefined;
}

export function isTrainedRustValueRelationVersion(encoderVersion: string, version: string | undefined): boolean {
  if (encoderVersion === RUST_VALUE_RELATION_ENCODER_VERSION) {
    return version === RUST_VALUE_RELATION_TRAINED_VERSION || version === RUST_VALUE_RELATION_COVERAGE_VERSION;
  }
  return encoderVersion === RUST_VALUE_SCOPE_ENCODER_VERSION && version === RUST_VALUE_SCOPE_TRAINED_VERSION;
}

function validateRouteEncoderPair(route: ModelRoute, encoderVersion: string): void {
  if (encoderVersion === UNIFIED_ENCODER_VERSION) return;
  if ([SWIFT_QUERY_ENCODER_VERSION, SWIFT_QUERY_CONTRAST_ENCODER_VERSION].includes(encoderVersion)
    && route.domain === "swift" && route.decisionKind === "R") return;
  if ([CPP_DECLARATION_ENCODER_VERSION, CPP_DIRECT_CALL_ENCODER_VERSION, CPP_TWO_HOP_ENCODER_VERSION,
    CPP_NAMED_CALL_REFS_ENCODER_VERSION, CPP_LOCAL_ORIGIN_ENCODER_VERSION, CPP_LOCAL_SINK_ENCODER_VERSION,
    CPP_LOCAL_ORIGIN_ORDER_ENCODER_VERSION, CPP_LOCAL_SINK_ORDER_ENCODER_VERSION,
    CPP_LOCAL_SINK_INVARIANT_ENCODER_VERSION].includes(encoderVersion)
    && route.domain === "cpp" && route.decisionKind === "R") return;
  if ((encoderVersion === RUST_DECLARATION_ENCODER_VERSION || encoderVersion === RUST_DECLARATION_DOC_ENCODER_VERSION
    || encoderVersion === RUST_DECLARATION_INNER_DOC_ENCODER_VERSION
    || rustCallRelationFrozenVersion(encoderVersion)
    || rustValueRelationFrozenVersion(encoderVersion) || encoderVersion === RUST_MODULE_LAYOUT_ENCODER_VERSION
    || encoderVersion === RUST_VALUE_SINK_ENCODER_VERSION || encoderVersion === RUST_VALUE_SINK_SCOPE_ENCODER_VERSION
    || encoderVersion === RUST_PINNED_CALL_ENCODER_VERSION || encoderVersion === RUST_PINNED_CALL_STATE_ENCODER_VERSION)
    && route.domain === "rust" && route.decisionKind === "R") return;
  if ((encoderVersion === PYTHON_SYMBOL_ENCODER_VERSION || encoderVersion === PYTHON_SYMBOL_CONTEXT_ENCODER_VERSION
    || encoderVersion === PYTHON_STATIC_ALIAS_ENCODER_VERSION || encoderVersion === PYTHON_STATIC_ALIAS_CONTEXT_ENCODER_VERSION
    || encoderVersion === PYTHON_LOCAL_VALUE_ENCODER_VERSION || encoderVersion === PYTHON_CALL_ENCODER_VERSION)
    && route.domain === "python" && route.decisionKind === "R") return;
  if ((isValueFlowBranchEncoder(encoderVersion) || encoderVersion === SYMBOL_SELECTOR_ENCODER_VERSION
    || encoderVersion === NAMED_DECLARATION_ENCODER_VERSION || encoderVersion === NAMED_REEXPORT_ENCODER_VERSION)
    && route.domain === "tsjs" && route.decisionKind === "R") return;
  if (
    (encoderVersion === BA1_ENCODER_VERSION
      || encoderVersion === BR_ENCODER_VERSION
      || encoderVersion === L2_SEARCH_LINKS_ENCODER_VERSION
      || encoderVersion === L2_PAGINATION_ENCODER_VERSION
      || encoderVersion === L2_DEDUP_ENCODER_VERSION)
    && route.domain === "browser"
    && route.decisionKind === "R"
  ) {
    return;
  }
  if (
    (encoderVersion === CLI_ENCODER_VERSION || encoderVersion === CLI_RAW_ENCODER_VERSION
      || isLiteralSearchEncoder(encoderVersion))
    && route.domain === "cli"
    && route.decisionKind === "A"
  ) {
    return;
  }
  if (
    (encoderVersion === L2_PAGE_BOTTOM_ENCODER_VERSION
      || encoderVersion === L2_COUNT_SATISFACTION_ENCODER_VERSION)
    && route.domain === "browser"
    && route.decisionKind === "E"
  ) {
    return;
  }
  if (
    encoderVersion === L2_PAGE_ACTION_ENCODER_VERSION
    && route.domain === "browser"
    && route.decisionKind === "A"
  ) {
    return;
  }
  if (
    (encoderVersion === L2_COMMENT_BLOCK_ENCODER_VERSION
      || encoderVersion === L2_COMMENT_ROLE_ENCODER_VERSION
      || encoderVersion === L2_COMMENT_CONTROL_ENCODER_VERSION
      || encoderVersion === L2_DETAIL_CONTENT_BLOCK_ENCODER_VERSION
      || encoderVersion === L2_AUTH_CONTROL_ENCODER_VERSION
      || encoderVersion === L2_TICKET_CONTROL_ENCODER_VERSION)
    && route.domain === "browser"
    && route.decisionKind === "R"
  ) {
    return;
  }
  if (
    (encoderVersion === L2_AUTH_ACTION_ENCODER_VERSION
      || encoderVersion === L2_TICKET_ACTION_ENCODER_VERSION)
    && route.domain === "browser"
    && route.decisionKind === "A"
  ) {
    return;
  }
  if (
    encoderVersion === L2_COMMENT_BOTTOM_ENCODER_VERSION
    && route.domain === "browser"
    && route.decisionKind === "E"
  ) {
    return;
  }
  if (
    encoderVersion === L2_COMMENT_ACTION_ENCODER_VERSION
    && route.domain === "browser"
    && route.decisionKind === "A"
  ) {
    return;
  }
  throw incompatible("model package route/encoder pair is not supported", {
    route,
    encoderVersion,
  });
}

function validateOutputContract(raw: unknown): UnifiedModelPackage["outputContract"] {
  const contract = assertObject(raw, "outputContract");
  if (contract.kind !== "scalar-score") {
    throw incompatible("outputContract.kind must be scalar-score", { actual: contract.kind });
  }
  if (contract.groupNormalization !== "outside-model") {
    throw incompatible("outputContract.groupNormalization must be outside-model", {
      actual: contract.groupNormalization,
    });
  }
  return { kind: "scalar-score", groupNormalization: "outside-model" };
}

function validateResources(raw: unknown): UnifiedModelPackageResources {
  const resources = assertObject(raw, "resources");
  const validated = {
    thresholdsRef: assertString(resources.thresholdsRef, "resources.thresholdsRef"),
    thresholdsSchema: assertString(resources.thresholdsSchema, "resources.thresholdsSchema"),
    missingModeTableRef: assertString(resources.missingModeTableRef, "resources.missingModeTableRef"),
    missingModeSchema: assertString(resources.missingModeSchema, "resources.missingModeSchema"),
  };
  if (resources.slotMapRef === undefined) return validated;
  return {
    ...validated,
    slotMapRef: assertString(resources.slotMapRef, "resources.slotMapRef"),
  };
}

function validateFixedStages(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) {
    throw incompatible("fixedStages must be an array", { actual: raw });
  }
  return raw.map((entry, index) => {
    if (typeof entry !== "string") {
      throw incompatible(`fixedStages[${index}] must be a string`, { index });
    }
    return entry;
  });
}

export function validateUnifiedModelPackage(raw: unknown): UnifiedModelPackage {
  const pkg = assertObject(raw, "modelPackage");
  if (pkg.schema !== UNIFIED_MODEL_PACKAGE_SCHEMA) {
    throw incompatible("model package schema mismatch", {
      expected: UNIFIED_MODEL_PACKAGE_SCHEMA,
      actual: pkg.schema,
    });
  }
  if (pkg.inputSchema !== UNIFIED_INPUT_SCHEMA) {
    throw incompatible("model package inputSchema mismatch", {
      expected: UNIFIED_INPUT_SCHEMA,
      actual: pkg.inputSchema,
    });
  }
  const route = validateRoute(pkg.route);
  const encoderVersion = assertString(pkg.encoderVersion, "encoderVersion");
  const modelId = assertString(pkg.modelId, "modelId");
  const version = assertString(pkg.version, "version");
  const model = { modelId, version, encoderVersion, route };
  try {
    validateRouteEncoderPair(route, encoderVersion);
    if ((encoderVersion === NAMED_DECLARATION_ENCODER_VERSION) !== (modelId === NAMED_DECLARATION_MODEL_ID)) {
      throw incompatible("named declaration model ID requires its paired encoder");
    }
    if ((encoderVersion === NAMED_REEXPORT_ENCODER_VERSION) !== (modelId === NAMED_REEXPORT_MODEL_ID)) {
      throw incompatible("named re-export model ID requires its paired encoder");
    }
    if ((encoderVersion === PYTHON_SYMBOL_ENCODER_VERSION) !== (modelId === PYTHON_SYMBOL_MODEL_ID)) {
      throw incompatible("Python symbol model ID requires its paired encoder");
    }
    if ((encoderVersion === PYTHON_SYMBOL_CONTEXT_ENCODER_VERSION) !== (modelId === PYTHON_SYMBOL_CONTEXT_MODEL_ID)) {
      throw incompatible("Python contextual symbol model ID requires its paired encoder");
    }
    if ((encoderVersion === PYTHON_STATIC_ALIAS_ENCODER_VERSION) !== (modelId === PYTHON_STATIC_ALIAS_MODEL_ID)) {
      throw incompatible("Python static alias model ID requires its paired encoder");
    }
    if ((encoderVersion === PYTHON_STATIC_ALIAS_CONTEXT_ENCODER_VERSION) !== (modelId === PYTHON_STATIC_ALIAS_CONTEXT_MODEL_ID)) {
      throw incompatible("Python contextual static alias model ID requires its paired encoder");
    }
    const pythonAnalysis = pythonAnalysisModel(encoderVersion);
    if ((pythonAnalysis !== undefined || modelId === PYTHON_CALL_MODEL_ID || modelId === PYTHON_LOCAL_VALUE_MODEL_ID)
      && modelId !== pythonAnalysis?.id) {
      throw incompatible("Python call and value-flow models require their paired encoders");
    }
    if ((encoderVersion === VALUE_FLOW_PROPERTY_ORIGIN_ENCODER_VERSION) !== (modelId === VALUE_FLOW_PROPERTY_ORIGIN_EXPERIMENT_ID)) {
      throw incompatible("property origin model ID requires its paired encoder");
    }
    if ((encoderVersion === VALUE_FLOW_RETURN_ORIGIN_ENCODER_VERSION) !== (modelId === VALUE_FLOW_RETURN_ORIGIN_EXPERIMENT_ID)) {
      throw incompatible("return origin model ID requires its paired encoder");
    }
    const localParameterEncoder = isValueFlowLocalParameterEncoder(encoderVersion);
    const localParameterModel = modelId === VALUE_FLOW_LOCAL_PARAMETER_EXPERIMENT_ID || modelId === VALUE_FLOW_LOCAL_PARAMETER_WIDE_EXPERIMENT_ID;
    if ((localParameterEncoder || localParameterModel) && modelId !== valueFlowBranchModelId(encoderVersion)) {
      throw incompatible("local parameter model ID requires its paired encoder");
    }
    if (pkg.calibration !== undefined && pkg.calibration !== "uncalibrated") {
      throw incompatible("calibration must be uncalibrated", { actual: pkg.calibration });
    }
    if (pkg.adoption !== undefined && pkg.adoption !== "not_applied") {
      throw incompatible("adoption must be not_applied", { actual: pkg.adoption });
    }
    return {
      schema: UNIFIED_MODEL_PACKAGE_SCHEMA,
      modelId,
      version,
      route,
      inputSchema: UNIFIED_INPUT_SCHEMA,
      encoderVersion,
      architecture: validateArchitecture(pkg.architecture),
      tensors: validateTensors(pkg.tensors),
      outputContract: validateOutputContract(pkg.outputContract),
      resources: validateResources(pkg.resources),
      fixedStages: validateFixedStages(pkg.fixedStages),
      ...(pkg.calibration === undefined ? {} : { calibration: "uncalibrated" as const }),
      ...(pkg.adoption === undefined ? {} : { adoption: "not_applied" as const }),
    };
  } catch (error) {
    if (!(error instanceof UnifiedModelPackageError)) throw error;
    throw new UnifiedModelPackageError(error.code, error.message, { ...error.detail, model });
  }
}

export function createUnifiedModelPackage(input: {
  readonly modelId: string;
  readonly version: string;
  readonly route: ModelRoute;
  readonly encoderVersion?: string;
  readonly tensors: UnifiedTensors;
  readonly resources: UnifiedModelPackageResources;
  readonly fixedStages?: readonly string[];
  readonly calibration?: "uncalibrated";
  readonly adoption?: "not_applied";
}): UnifiedModelPackage {
  const encoderVersion = input.encoderVersion ?? UNIFIED_ENCODER_VERSION;
  return validateUnifiedModelPackage({
    schema: UNIFIED_MODEL_PACKAGE_SCHEMA,
    modelId: input.modelId,
    version: input.version,
    route: input.route,
    inputSchema: UNIFIED_INPUT_SCHEMA,
    encoderVersion,
    architecture: { input: 64, hidden: [64, 64], output: 1, activation: "relu" },
    tensors: input.tensors,
    outputContract: { kind: "scalar-score", groupNormalization: "outside-model" },
    resources: input.resources,
    fixedStages: input.fixedStages ?? [],
    ...(input.calibration === undefined ? {} : { calibration: input.calibration }),
    ...(input.adoption === undefined ? {} : { adoption: input.adoption }),
  });
}

export async function saveUnifiedModelPackageAtomic(
  packagePath: string,
  pkg: UnifiedModelPackage,
): Promise<string> {
  const validated = validateUnifiedModelPackage(pkg);
  const resolved = resolve(packagePath);
  await mkdir(dirname(resolved), { recursive: true });
  const tempPath = `${resolved}.${process.pid}.${Date.now()}.tmp`;
  const handle = await open(tempPath, "w");
  try {
    await handle.writeFile(`${JSON.stringify(validated, null, 2)}\n`, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tempPath, resolved);
  return resolved;
}

function resolveResourcePath(packagePath: string, ref: string): string {
  return isAbsolute(ref) ? ref : resolve(dirname(packagePath), ref);
}

async function assertResourceExists(
  path: string,
  kind: "thresholds" | "missingModeTable" | "slotMap",
): Promise<void> {
  try {
    await stat(path);
  } catch (error) {
    throw notFound(`model package ${kind} resource is missing`, {
      resource: kind,
      path,
      cause: (error as NodeJS.ErrnoException).code ?? String(error),
    });
  }
}

export async function loadUnifiedModelPackageFromFile(
  packagePath: string,
  options: { readonly verifyResources?: boolean } = {},
): Promise<UnifiedModelPackageResource> {
  const resolvedPath = resolve(packagePath);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(resolvedPath, "utf8")) as unknown;
  } catch (error) {
    const cause = (error as NodeJS.ErrnoException).code ?? String(error);
    throw notFound("model package file is missing or unreadable", { path: resolvedPath, cause });
  }
  const pkg = validateUnifiedModelPackage(raw);
  const resolvedResources: ResolvedPackageResources = {
    thresholdsPath: resolveResourcePath(resolvedPath, pkg.resources.thresholdsRef),
    missingModeTablePath: resolveResourcePath(resolvedPath, pkg.resources.missingModeTableRef),
    slotMapPath: pkg.resources.slotMapRef === undefined
      ? null
      : resolveResourcePath(resolvedPath, pkg.resources.slotMapRef),
  };
  if (options.verifyResources !== false) {
    try {
      await assertResourceExists(resolvedResources.thresholdsPath, "thresholds");
      await assertResourceExists(resolvedResources.missingModeTablePath, "missingModeTable");
      if (resolvedResources.slotMapPath !== null) {
        await assertResourceExists(resolvedResources.slotMapPath, "slotMap");
      }
    } catch (error) {
      if (!(error instanceof UnifiedModelPackageError)) throw error;
      const { modelId, version, encoderVersion, route } = pkg;
      throw new UnifiedModelPackageError(error.code, error.message,
        { ...error.detail, model: { modelId, version, encoderVersion, route, packageRef: resolvedPath } });
    }
  }
  const bind = (): UnifiedModelPackageBinding => Object.freeze({
    packageRef: resolvedPath,
    modelId: pkg.modelId,
    version: pkg.version,
    route: Object.freeze({ ...pkg.route }),
    tensors: deepFreezeTensors(pkg.tensors),
    resources: Object.freeze({ ...resolvedResources }),
  });
  return { packagePath: resolvedPath, package: pkg, resolvedResources, bind };
}

function deepFreezeTensors(tensors: UnifiedTensors): UnifiedTensors {
  const freeze = (values: readonly number[]): readonly number[] => Object.freeze([...values]);
  return Object.freeze({
    W1: freeze(tensors.W1),
    b1: freeze(tensors.b1),
    W2: freeze(tensors.W2),
    b2: freeze(tensors.b2),
    W3: freeze(tensors.W3),
    b3: freeze(tensors.b3),
  });
}
