import type { EncodedGroup } from "./group-loss.js";
import {
  L2_AUTH_ACTION_ENCODER_VERSION,
  L2_AUTH_CONTROL_ENCODER_VERSION,
} from "./unified-model-package.js";

export { L2_AUTH_ACTION_ENCODER_VERSION, L2_AUTH_CONTROL_ENCODER_VERSION };

function boolVal(v: boolean | null): number {
  return v === true ? 1 : 0;
}

function isUnmeasured(v: unknown): number {
  return v === null || v === undefined ? 1 : 0;
}

// ---------------------------------------------------------------------------
// 1) Auth / Sign-in / Sign-up / Check-in Control Classifier (`browser / R`)
// ---------------------------------------------------------------------------

export const L2_AUTH_CONTROL_KINDS = Object.freeze([
  "account_input",
  "password_input",
  "code_input",
  "send_code_button",
  "submit_auth_button",
  "checkin_button",
  "dismiss_modal_button",
  "non_auth_control",
] as const);

export type L2AuthControlKind = (typeof L2_AUTH_CONTROL_KINDS)[number];

export interface L2AuthControlInput {
  readonly foregroundVisible: boolean | null;
  readonly isInputElement: boolean | null;
  readonly isPasswordType: boolean | null;
  readonly isButtonOrSubmit: boolean | null;
  readonly insideDialogOrModal: boolean | null;
  readonly hasAccountOrEmailOrPhoneCue: boolean | null;
  readonly hasPasswordCue: boolean | null;
  readonly hasVerifyCodeCue: boolean | null;
  readonly hasSendCodeCue: boolean | null;
  readonly hasLoginOrRegisterCue: boolean | null;
  readonly hasCheckinCue: boolean | null;
  readonly hasDismissCue: boolean | null;
}

export function encodeL2AuthControlVector(
  input: L2AuthControlInput,
  option: L2AuthControlKind,
): readonly number[] {
  const x = new Array<number>(64).fill(0);
  x[L2_AUTH_CONTROL_KINDS.indexOf(option)] = 1;

  x[8] = boolVal(input.foregroundVisible);
  x[9] = boolVal(input.isInputElement);
  x[10] = boolVal(input.isPasswordType);
  x[11] = boolVal(input.isButtonOrSubmit);
  x[12] = boolVal(input.insideDialogOrModal);
  x[13] = boolVal(input.hasAccountOrEmailOrPhoneCue);
  x[14] = boolVal(input.hasPasswordCue);
  x[15] = boolVal(input.hasVerifyCodeCue);
  x[16] = boolVal(input.hasSendCodeCue);
  x[17] = boolVal(input.hasLoginOrRegisterCue);
  x[18] = boolVal(input.hasCheckinCue);
  x[19] = boolVal(input.hasDismissCue);

  x[24] = isUnmeasured(input.foregroundVisible);
  x[25] = isUnmeasured(input.isInputElement);
  x[26] = isUnmeasured(input.isPasswordType);
  x[27] = isUnmeasured(input.isButtonOrSubmit);
  x[28] = isUnmeasured(input.insideDialogOrModal);
  x[29] = isUnmeasured(input.hasAccountOrEmailOrPhoneCue);
  x[30] = isUnmeasured(input.hasPasswordCue);
  x[31] = isUnmeasured(input.hasVerifyCodeCue);
  x[32] = isUnmeasured(input.hasSendCodeCue);
  x[33] = isUnmeasured(input.hasLoginOrRegisterCue);
  x[34] = isUnmeasured(input.hasCheckinCue);
  x[35] = isUnmeasured(input.hasDismissCue);

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2AuthControlGroup(
  groupRef: string,
  input: L2AuthControlInput,
  expectedKind: L2AuthControlKind,
): EncodedGroup {
  return {
    groupRef,
    candidates: L2_AUTH_CONTROL_KINDS.map((opt) => ({
      candidateRef: `${groupRef}::${opt}`,
      input: encodeL2AuthControlVector(input, opt),
      optionSemantics: `judge=${opt}`,
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [`${groupRef}::${expectedKind}`],
  };
}

// ---------------------------------------------------------------------------
// 2) Auth / Check-in Page Action Policy (`browser / A`)
// ---------------------------------------------------------------------------

export const L2_AUTH_ACTIONS = Object.freeze([
  "dismiss_modal",
  "fill_credentials_and_submit",
  "click_checkin",
  "stop_already_done",
  "pause_needs_human",
] as const);

export type L2AuthAction = (typeof L2_AUTH_ACTIONS)[number];

export interface L2AuthActionStateInput {
  readonly hasActiveChallengeOrQr: boolean | null;
  readonly hasAnnouncementModal: boolean | null;
  readonly onAuthenticatedDashboard: boolean | null;
  readonly claimedToday: boolean | null;
  readonly hasCheckinControl: boolean | null;
  readonly hasAuthFormControls: boolean | null;
}

export function encodeL2AuthActionVector(
  state: L2AuthActionStateInput,
  action: L2AuthAction,
): readonly number[] {
  const x = new Array<number>(64).fill(0);
  x[L2_AUTH_ACTIONS.indexOf(action)] = 1;

  x[6] = boolVal(state.hasActiveChallengeOrQr);
  x[7] = boolVal(state.hasAnnouncementModal);
  x[8] = boolVal(state.onAuthenticatedDashboard);
  x[9] = boolVal(state.claimedToday);
  x[10] = boolVal(state.hasCheckinControl);
  x[11] = boolVal(state.hasAuthFormControls);

  x[18] = isUnmeasured(state.hasActiveChallengeOrQr);
  x[19] = isUnmeasured(state.hasAnnouncementModal);
  x[20] = isUnmeasured(state.onAuthenticatedDashboard);
  x[21] = isUnmeasured(state.claimedToday);
  x[22] = isUnmeasured(state.hasCheckinControl);
  x[23] = isUnmeasured(state.hasAuthFormControls);

  x[56] = 1;
  x[57] = 1;
  return x;
}

export function buildL2AuthActionGroup(
  groupRef: string,
  state: L2AuthActionStateInput,
  expectedAction: L2AuthAction,
): EncodedGroup {
  return {
    groupRef,
    candidates: L2_AUTH_ACTIONS.map((opt) => ({
      candidateRef: `${groupRef}::${opt}`,
      input: encodeL2AuthActionVector(state, opt),
      optionSemantics: `judge=${opt}`,
      candidateKind: "relation",
    })),
    allowedCandidateRefs: [`${groupRef}::${expectedAction}`],
  };
}
