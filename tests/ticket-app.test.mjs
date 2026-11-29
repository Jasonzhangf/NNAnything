import test from "node:test";
import assert from "node:assert/strict";
import { openAppInferClient } from "../application/sdk/app-runtime.mjs";
import { computeJitteredIntervalMs, createStateBarrierWatcher, evaluateWatchers } from "../application/sdk/event-runtime.mjs";
import { runTicketMonitorCycle } from "../application/ticket-app/ticket-monitor.mjs";

const RELEASE_BIN_DIR = "/Volumes/extension/playground/nnanything-runs/browser-training-20261127/release-models-bin";

test("l2-ticket-control + l2-ticket-action drive state-machine query, waitlist refresh, and dry-run prefill", async () => {
  const client = await openAppInferClient(RELEASE_BIN_DIR);
  try {
    const mk = (o = {}) => ({
      foregroundVisible: true,
      isEnabled: true,
      isInputOrSelect: false,
      isCheckbox: false,
      isSelectElement: false,
      isButtonOrLink: false,
      insideDialogOrModal: false,
      hasFromStationCue: false,
      hasToStationCue: false,
      hasDateCue: false,
      hasTrainTypeCue: false,
      hasQueryCue: false,
      hasBookCue: false,
      hasPassengerCue: false,
      hasSeatTypeCue: false,
      hasSubmitOrderCue: false,
      hasDismissCue: false,
      ...o,
    });

    const fromCtrl = mk({ controlRef: "from", isInputOrSelect: true, hasFromStationCue: true });
    const toCtrl = mk({ controlRef: "to", isInputOrSelect: true, hasToStationCue: true });
    const dateCtrl = mk({ controlRef: "date", isInputOrSelect: true, hasDateCue: true });
    const queryCtrl = mk({ controlRef: "query", isButtonOrLink: true, hasQueryCue: true });
    const bookDisCtrl = mk({ controlRef: "book-G6018", isButtonOrLink: true, isEnabled: false, hasBookCue: true });
    const bookEnCtrl = mk({ controlRef: "book-G6018", isButtonOrLink: true, isEnabled: true, hasBookCue: true });
    const paxCtrl = mk({ controlRef: "pax-0", isInputOrSelect: true, isCheckbox: true, hasPassengerCue: true });
    const seatCtrl = mk({ controlRef: "seat-0", isInputOrSelect: true, isSelectElement: true, hasSeatTypeCue: true });
    const submitCtrl = mk({ controlRef: "submit", isButtonOrLink: true, hasSubmitOrderCue: true });

    // Verify barrier watcher requires all parallel steps + anchor present
    const barrier = createStateBarrierWatcher({
      id: "b1",
      requiredCompleted: ["fromStation", "toStation", "trainDate"],
      mustKeepPresent: ["queryButton"],
      transitionEvent: "ticket.execute_search",
    });
    const notReady = await evaluateWatchers([barrier], null, {
      completedSteps: { fromStation: true, toStation: true, trainDate: false },
      presentAnchors: { queryButton: true },
    });
    assert.equal(notReady.length, 0);
    const ready = await evaluateWatchers([barrier], null, {
      completedSteps: { fromStation: true, toStation: true, trainDate: true },
      presentAnchors: { queryButton: true },
    });
    assert.equal(ready.length, 1);
    assert.equal(ready[0].type, "ticket.execute_search");

    // Full dry-run flow: query -> disabled waitlist (refresh 1x -> enabled) -> click book -> prefill -> dryrun_stop_before_pay
    let step = 0;
    let submittedOrder = false;
    let prefilledCalled = false;
    const receipt = await runTicketMonitorCycle(
      {
        fromStation: "深圳北",
        fromCode: "IOQ",
        toStation: "广州南",
        toCode: "IZQ",
        trainDate: "2026-11-29",
        trainTypes: ["G"],
        targetTrains: ["G6018"],
        seatPreference: "二等座",
        passengers: ["Tester"],
      },
      {
        goto: async () => {},
        observeTicketPage: async () => {
          if (step === 0) return { url: "https://kyfw.12306.cn/otn/leftTicket/init", onConfirmPassengerPage: false, controls: [fromCtrl, toCtrl, dateCtrl, queryCtrl], rowSummary: 0 };
          if (step === 1) return { url: "https://kyfw.12306.cn/otn/leftTicket/init", onConfirmPassengerPage: false, controls: [fromCtrl, toCtrl, dateCtrl, queryCtrl, bookDisCtrl], rowSummary: 1 };
          if (step === 2) return { url: "https://kyfw.12306.cn/otn/leftTicket/init", onConfirmPassengerPage: false, controls: [fromCtrl, toCtrl, dateCtrl, queryCtrl, bookEnCtrl], rowSummary: 2 };
          if (step === 3) return { url: "https://kyfw.12306.cn/otn/confirmPassenger/initDc", onConfirmPassengerPage: true, controls: [paxCtrl, seatCtrl, submitCtrl], rowSummary: 0 };
          return { url: "https://kyfw.12306.cn/otn/confirmPassenger/initDc", onConfirmPassengerPage: true, controls: [paxCtrl, seatCtrl, submitCtrl], rowSummary: 0 };
        },
        fillQueryFields: async () => ({ fromStation: true, toStation: true, trainDate: true }),
        clickControl: async (ref) => {
          if (ref === "query") step = step === 0 ? 1 : 2;
          else if (ref === "book-G6018") step = 3;
          else if (ref === "submit") submittedOrder = true;
        },
        prefillConfirmPage: async () => {
          prefilledCalled = true;
          step = 4;
        },
      },
      client,
      { dryRun: true, maxRefreshes: 2, refreshIntervalMs: 0, minRefreshMs: 0 },
    );

    assert.equal(receipt.status, "dryrun_ready_to_submit");
    assert.equal(receipt.inferredAction, "dryrun_stop_before_pay");
    assert.equal(prefilledCalled, true);
    assert.equal(submittedOrder, false);

    // Verify jittered interval enforces minMs floor and varies across calls
    const low = computeJitteredIntervalMs({ baseMs: 5000, jitterRatio: 0.4, minMs: 2500, randomFn: () => 0 });
    const high = computeJitteredIntervalMs({ baseMs: 5000, jitterRatio: 0.4, minMs: 2500, randomFn: () => 1 });
    const floored = computeJitteredIntervalMs({ baseMs: 1000, jitterRatio: 0.4, minMs: 2500, randomFn: () => 0 });
    assert.equal(low, 3000);
    assert.equal(high, 7000);
    assert.equal(floored, 2500);
  } finally {
    await client.close();
  }
});
