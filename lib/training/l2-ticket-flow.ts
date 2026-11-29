import type { EncodedGroup } from "./group-loss.js";
import {
  L2_TICKET_ACTION_ENCODER_VERSION,
  L2_TICKET_CONTROL_ENCODER_VERSION,
} from "./unified-model-package.js";

export { L2_TICKET_ACTION_ENCODER_VERSION, L2_TICKET_CONTROL_ENCODER_VERSION };

function boolVal(v: boolean | null): number {
  return v === true ? 1 : 0;
}

function isUnmeasured(v: unknown): number {
  return v === null || v === undefined ? 1 : 0;
}

// ---------------------------------------------------------------------------
// 1) 12306 Ticket Query & Booking Control Classifier (`browser / R`)
// ---------------------------------------------------------------------------

export const L2_TICKET_CONTROL_KINDS = Object.freeze([
  "from_station_input",
  "to_station_input",
  "train_date_input",
  "train_type_filter",
  "query_button",
  "book_enabled_button",
  "book_disabled_button",
  "passenger_checkbox",
  "seat_type_select",
  "submit_order_button",
  "dismiss_modal_button",
  "non_ticket_control",
] as const);

export type L2TicketControlKind = (typeof L2_TICKET_CONTROL_KINDS)[number];

export interface L2TicketControlInput {
  readonly foregroundVisible: boolean | null;
  readonly isEnabled: boolean | null;
  readonly isInputOrSelect: boolean | null;
  readonly isCheckbox: boolean | null;
  readonly isSelectElement: boolean | null;
  readonly isButtonOrLink: boolean | null;
  readonly insideDialogOrModal: boolean | null;
  readonly hasFromStationCue: boolean | null;
  readonly hasToStationCue: boolean | null;
  readonly hasDateCue: boolean | null;
  readonly hasTrainTypeCue: boolean | null;
  readonly hasQueryCue: boolean | null;
  readonly hasBookCue: boolean | null;
  readonly hasPassengerCue: boolean | null;
  readonly hasSeatTypeCue: boolean | null;
  readonly hasSubmitOrderCue: boolean | null;
  readonly hasDismissCue: boolean | null;
}

export function encodeL2TicketControlVector(
  input: L2TicketControlInput,
  option: L2TicketControlKind,
): readonly number[] {
  const x = new Array<number>(64).fill(0);
  x[L2_TICKET_CONTROL_KINDS.indexOf(option)] = 1;

  const vals: readonly (boolean | null)[] = [
    input.foregroundVisible,
    input.isEnabled,
    input.isInputOrSelect,
    input.isCheckbox,
    input.isSelectElement,
    input.isButtonOrLink,
    input.insideDialogOrModal,
    input.hasFromStationCue,
    input.hasToStationCue,
    input.hasDateCue,
    input.hasTrainTypeCue,
    input.hasQueryCue,
    input.hasBookCue,
    input.hasPassengerCue,
    input.hasSeatTypeCue,
    input.hasSubmitOrderCue,
    input.hasDismissCue,
  ];
  for (let i = 0; i < vals.length; i += 1) {
    const v = vals[i] ?? null;
    x[12 + i] = boolVal(v);
    x[30 + i] = isUnmeasured(v);
  }

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2TicketControlGroup(
  groupRef: string,
  input: L2TicketControlInput,
  expectedKind: L2TicketControlKind,
): EncodedGroup {
  return {
    groupRef,
    candidates: L2_TICKET_CONTROL_KINDS.map((opt) => ({
      candidateRef: `${groupRef}::${opt}`,
      input: encodeL2TicketControlVector(input, opt),
      optionSemantics: `judge=${opt}`,
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [`${groupRef}::${expectedKind}`],
  };
}

// ---------------------------------------------------------------------------
// 2) 12306 State-Machine Transition Policy (`browser / A`)
//    Encodes appear/disappear anchor validity + dry-run stop before payment.
// ---------------------------------------------------------------------------

export const L2_TICKET_ACTIONS = Object.freeze([
  "dismiss_modal",
  "fill_query_and_search",
  "refresh_monitor_wait",
  "click_book",
  "prefill_passenger_and_seat",
  "dryrun_stop_before_pay",
  "pause_needs_human",
] as const);

export type L2TicketAction = (typeof L2_TICKET_ACTIONS)[number];

export interface L2TicketActionStateInput {
  readonly hasBlockingModal: boolean | null;
  readonly hasQueryFormControls: boolean | null;
  readonly queryExecutedForTarget: boolean | null;
  readonly previousAnchorStillValid: boolean | null;
  readonly targetRowBookEnabled: boolean | null;
  readonly targetRowBookDisabled: boolean | null;
  readonly onConfirmPassengerPage: boolean | null;
  readonly passengerAndSeatPrefilled: boolean | null;
  readonly hasSubmitOrderButton: boolean | null;
  readonly hasPaymentOrHumanGate: boolean | null;
}

export function encodeL2TicketActionVector(
  state: L2TicketActionStateInput,
  action: L2TicketAction,
): readonly number[] {
  const x = new Array<number>(64).fill(0);
  x[L2_TICKET_ACTIONS.indexOf(action)] = 1;

  const vals: readonly (boolean | null)[] = [
    state.hasBlockingModal,
    state.hasQueryFormControls,
    state.queryExecutedForTarget,
    state.previousAnchorStillValid,
    state.targetRowBookEnabled,
    state.targetRowBookDisabled,
    state.onConfirmPassengerPage,
    state.passengerAndSeatPrefilled,
    state.hasSubmitOrderButton,
    state.hasPaymentOrHumanGate,
  ];
  for (let i = 0; i < vals.length; i += 1) {
    const v = vals[i] ?? null;
    x[8 + i] = boolVal(v);
    x[24 + i] = isUnmeasured(v);
  }

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2TicketActionGroup(
  groupRef: string,
  state: L2TicketActionStateInput,
  expectedAction: L2TicketAction,
): EncodedGroup {
  return {
    groupRef,
    candidates: L2_TICKET_ACTIONS.map((opt) => ({
      candidateRef: `${groupRef}::${opt}`,
      input: encodeL2TicketActionVector(state, opt),
      optionSemantics: `judge=${opt}`,
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [`${groupRef}::${expectedAction}`],
  };
}
