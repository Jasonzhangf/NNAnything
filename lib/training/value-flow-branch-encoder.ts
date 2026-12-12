import type { EncoderResult } from "./unified-encoder.js";
import type {
  ValueFlowRawObservation, ValueFlowRelationshipCandidate, ValueFlowSpan,
} from "./value-flow-relationship-adapter.js";

export const VALUE_FLOW_BRANCH_ENCODER_VERSION = "nnanything.value-flow.branch.encoder.v1";
export const VALUE_FLOW_BRANCH_EXPERIMENT_ID = "tsjs.value-flow.reaching-def.single-ts.branch.v1";
export const VALUE_FLOW_MIRRORED_ENCODER_VERSION = "nnanything.value-flow.mirrored-branch.encoder.v1";
export const VALUE_FLOW_MIRRORED_EXPERIMENT_ID = "tsjs.value-flow.reaching-def.single-ts.mirrored-branch.v1";
export const VALUE_FLOW_SINGLE_SOURCE_ENCODER_VERSION = "nnanything.value-flow.single-source.mirrored-branch.encoder.v1";
export const VALUE_FLOW_SINGLE_SOURCE_EXPERIMENT_ID = "tsjs.value-flow.reaching-def.single-source.mirrored-branch.v1";
export const VALUE_FLOW_LOCAL_PARAMETER_ENCODER_VERSION = "nnanything.value-flow.local-parameter.encoder.v2";
export const VALUE_FLOW_LOCAL_PARAMETER_EXPERIMENT_ID = "tsjs.value-flow.local-parameter.v2";
export const VALUE_FLOW_LOCAL_PARAMETER_WIDE_ENCODER_VERSION = "nnanything.value-flow.local-parameter.encoder.v3";
export const VALUE_FLOW_LOCAL_PARAMETER_WIDE_EXPERIMENT_ID = "tsjs.value-flow.local-parameter.v3";
export const VALUE_FLOW_PROPERTY_ORIGIN_ENCODER_VERSION = "nnanything.value-flow.property-origin.encoder.v1";
export const VALUE_FLOW_PROPERTY_ORIGIN_EXPERIMENT_ID = "tsjs.value-flow.property-origin.v1";
export const VALUE_FLOW_RETURN_ORIGIN_ENCODER_VERSION = "nnanything.value-flow.return-origin.encoder.v2";
export const VALUE_FLOW_RETURN_ORIGIN_EXPERIMENT_ID = "tsjs.value-flow.return-origin.v2";

const branchModelIds = {
  [VALUE_FLOW_BRANCH_ENCODER_VERSION]: VALUE_FLOW_BRANCH_EXPERIMENT_ID,
  [VALUE_FLOW_MIRRORED_ENCODER_VERSION]: VALUE_FLOW_MIRRORED_EXPERIMENT_ID,
  [VALUE_FLOW_SINGLE_SOURCE_ENCODER_VERSION]: VALUE_FLOW_SINGLE_SOURCE_EXPERIMENT_ID,
  [VALUE_FLOW_LOCAL_PARAMETER_ENCODER_VERSION]: VALUE_FLOW_LOCAL_PARAMETER_EXPERIMENT_ID,
  [VALUE_FLOW_LOCAL_PARAMETER_WIDE_ENCODER_VERSION]: VALUE_FLOW_LOCAL_PARAMETER_WIDE_EXPERIMENT_ID,
  [VALUE_FLOW_PROPERTY_ORIGIN_ENCODER_VERSION]: VALUE_FLOW_PROPERTY_ORIGIN_EXPERIMENT_ID,
  [VALUE_FLOW_RETURN_ORIGIN_ENCODER_VERSION]: VALUE_FLOW_RETURN_ORIGIN_EXPERIMENT_ID,
} as const;
export type ValueFlowBranchEncoderVersion = keyof typeof branchModelIds;

export function isValueFlowBranchEncoder(version: string): version is ValueFlowBranchEncoderVersion {
  return Object.hasOwn(branchModelIds, version);
}

export function valueFlowBranchModelId(version: string) {
  return isValueFlowBranchEncoder(version) ? branchModelIds[version] : undefined;
}

export function isValueFlowLocalParameterEncoder(version: string): version is
  typeof VALUE_FLOW_LOCAL_PARAMETER_ENCODER_VERSION | typeof VALUE_FLOW_LOCAL_PARAMETER_WIDE_ENCODER_VERSION {
  return version === VALUE_FLOW_LOCAL_PARAMETER_ENCODER_VERSION || version === VALUE_FLOW_LOCAL_PARAMETER_WIDE_ENCODER_VERSION;
}

function atMost(line: number, col: number, otherLine: number, otherCol: number): boolean {
  return line < otherLine || (line === otherLine && col <= otherCol);
}

function endsBefore(a: ValueFlowSpan, b: ValueFlowSpan): boolean {
  return atMost(a.endLine, a.endColumn, b.startLine, b.startColumn);
}

function contains(container: ValueFlowSpan | null, span: ValueFlowSpan): boolean {
  return container !== null
    && atMost(container.startLine, container.startColumn, span.startLine, span.startColumn)
    && atMost(span.endLine, span.endColumn, container.endLine, container.endColumn);
}

/** Encode source positions and write counts for an admitted reaching-definition group. */
export function encodeValueFlowBranchGroup(
  candidate: ValueFlowRelationshipCandidate,
  observation: ValueFlowRawObservation,
  base: readonly EncoderResult[],
  version: ValueFlowBranchEncoderVersion = VALUE_FLOW_BRANCH_ENCODER_VERSION,
): readonly EncoderResult[] {
  const source = observation.sites.find(site => site.siteRef === candidate.source.siteRef);
  const sink = observation.sites.find(site => site.siteRef === candidate.sink.siteRef);
  if (candidate.relationKind !== "reaching_def" || source?.declRef == null || sink === undefined
    || source.declRef !== sink.declRef || source.executionRef !== sink.executionRef) {
    throw new TypeError("value-flow branch encoder requires an admitted same-binding reaching-definition group");
  }
  const controls = observation.controlRecords.filter(control => control.kind === "if"
    && control.executionRef === sink.executionRef && endsBefore(control.conditionSpan, sink.span));
  if (controls.length > 1) throw new TypeError("value-flow branch encoder requires at most one observed if");
  const branch = controls[0];
  const arm = (span: ValueFlowSpan) => branch && contains(branch.trueBranchSpan, span) ? "then"
    : branch && contains(branch.falseBranchSpan, span) ? "else" : "outside";
  const counts = { outside: 0, then: 0, else: 0 };
  for (const write of observation.sites) {
    if (write.kind === "write" && write.siteRef !== source.siteRef && write.declRef === source.declRef
      && write.executionRef === sink.executionRef && endsBefore(source.orderSpan, write.span) && endsBefore(write.orderSpan, sink.span)) {
      counts[arm(write.span)]++;
    }
  }
  const sourceArm = { outside: 0, then: 0.5, else: 1 };
  const slots = new Map([
    [45, counts.outside / (1 + counts.outside)],
    [46, branch ? 1 - 1 / (2 + counts.then) : 0],
    [47, sourceArm[arm(source.span)]],
    [51, 0],
    [61, branch?.hasElse ? 1 - 1 / (2 + counts.else) : 0],
    [62, branch ? branch.hasElse ? 1 : 0.5 : 0],
  ]);
  if (version !== VALUE_FLOW_BRANCH_ENCODER_VERSION) {
    slots.set(46, counts.then / (1 + counts.then));
    slots.set(47, Number(arm(source.span) === "then"));
    slots.set(48, Number(arm(source.span) === "else"));
    slots.set(61, counts.else / (1 + counts.else));
  }
  return base.map(action => ({
    candidateRef: action.candidateRef,
    vector: Object.freeze(action.vector.map((value, index) => slots.get(index) ?? value)),
    missingMode: Object.freeze(action.missingMode.filter(mode => !slots.has(mode.slotIndex))),
  }));
}
