#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  openAppInferClient,
  registerAppCleanup,
  runWithEgoBrowser,
  writeStageJson,
} from "../sdk/app-runtime.mjs";
import {
  createEventDrivenApp,
  createSnapshotDiffWatcher,
  createStateBarrierWatcher,
  createTimeReachedWatcher,
  evaluateWatchers,
} from "../sdk/event-runtime.mjs";

const TICKET_URL = "https://kyfw.12306.cn/otn/leftTicket/init?linktypeid=dc";
const DEFAULT_MODEL_DIR = "/Volumes/extension/playground/nnanything-runs/browser-training-20261127/release-models-bin";

/**
 * Event-driven 12306 ticket query, availability monitor, and dry-run pre-fill node.
 * Driven by `l2-ticket-control` (R) + `l2-ticket-action` (A) via `nn-infer` REST,
 * using state-machine barrier & appear/disappear anchor checks.
 * Always stops before payment (`dryrun_stop_before_pay`) or human gate (`pause_needs_human`).
 */
export async function runTicketMonitorCycle(querySpec, driver, inferClient, options = {}) {
  const dryRun = options.dryRun !== false;
  let modalDismissed = false;
  let queryExecuted = false;
  let prefilled = false;
  let finalReceipt = null;

  const stateMachineAnchors = {
    queryFormAppeared: false,
    queryButtonDisappeared: false,
    targetRowAppeared: false,
    confirmPageAppeared: false,
  };

  async function evaluateControlsAndAction(snap) {
    const controls = Array.isArray(snap.controls) ? snap.controls : [];
    let refs = {
      dismissRef: null,
      fromRef: null,
      toRef: null,
      dateRef: null,
      queryRef: null,
      bookEnabledRef: null,
      bookDisabledRef: null,
      passengerRefs: [],
      seatRef: null,
      submitOrderRef: null,
    };

    if (inferClient && controls.length > 0) {
      const ctrlRes = await inferClient.decide("l2-ticket-control", { controls });
      const list = Array.isArray(ctrlRes?.controls) ? ctrlRes.controls : [];
      refs.dismissRef = list.find((c) => c.kind === "dismiss_modal_button")?.controlRef || null;
      refs.fromRef = list.find((c) => c.kind === "from_station_input")?.controlRef || null;
      refs.toRef = list.find((c) => c.kind === "to_station_input")?.controlRef || null;
      refs.dateRef = list.find((c) => c.kind === "train_date_input")?.controlRef || null;
      refs.queryRef = list.find((c) => c.kind === "query_button")?.controlRef || null;
      refs.bookEnabledRef = list.find((c) => c.kind === "book_enabled_button")?.controlRef || null;
      refs.bookDisabledRef = list.find((c) => c.kind === "book_disabled_button")?.controlRef || null;
      refs.passengerRefs = list.filter((c) => c.kind === "passenger_checkbox").map((c) => c.controlRef);
      refs.seatRef = list.find((c) => c.kind === "seat_type_select")?.controlRef || null;
      refs.submitOrderRef = list.find((c) => c.kind === "submit_order_button")?.controlRef || null;
    }

    const hasQueryFormControls = Boolean(refs.fromRef && refs.toRef && refs.dateRef && refs.queryRef);
    if (hasQueryFormControls) stateMachineAnchors.queryFormAppeared = true;
    else if (stateMachineAnchors.queryFormAppeared && !snap.onConfirmPassengerPage) stateMachineAnchors.queryButtonDisappeared = true;

    const previousAnchorStillValid = snap.onConfirmPassengerPage
      ? true
      : stateMachineAnchors.queryFormAppeared && !stateMachineAnchors.queryButtonDisappeared;

    const state = {
      hasBlockingModal: Boolean(refs.dismissRef && !modalDismissed),
      hasQueryFormControls,
      queryExecutedForTarget: queryExecuted,
      previousAnchorStillValid,
      targetRowBookEnabled: Boolean(refs.bookEnabledRef),
      targetRowBookDisabled: Boolean(refs.bookDisabledRef),
      onConfirmPassengerPage: Boolean(snap.onConfirmPassengerPage),
      passengerAndSeatPrefilled: prefilled,
      hasSubmitOrderButton: Boolean(refs.submitOrderRef),
      hasPaymentOrHumanGate: Boolean(snap.hasPaymentOrHumanGate),
    };

    const actRes = inferClient
      ? await inferClient.decide("l2-ticket-action", { state })
      : { action: "pause_needs_human" };

    return { action: actRes.action, refs, state };
  }

  const app = createEventDrivenApp({
    inferClient,
    onStatus: options.onStatus,
    cleanup: options.cleanup,
    operators: [
      {
        id: "observe-ticket-state",
        on: ["ticket.start", "ticket.recheck"],
        async run(event) {
          if (event.type === "ticket.start") {
            await driver.goto(options.entryUrl || TICKET_URL);
          }
          const snap = event.payload?.snap || (await driver.observeTicketPage(querySpec));
          const { action, refs } = await evaluateControlsAndAction(snap);

          if (action === "dismiss_modal" && refs.dismissRef) {
            return { status: "completed", nextEvents: [{ type: "ticket.dismiss_modal", payload: { snap, refs } }] };
          }
          if (action === "fill_query_and_search") {
            return { status: "completed", nextEvents: [{ type: "ticket.fill_query_barrier", payload: { snap, refs } }] };
          }
          if (action === "refresh_monitor_wait") {
            return { status: "completed", nextEvents: [{ type: "ticket.monitor_wait", payload: { snap, refs } }] };
          }
          if (action === "click_book" && refs.bookEnabledRef) {
            return { status: "completed", nextEvents: [{ type: "ticket.click_book", payload: { snap, refs } }] };
          }
          if (action === "prefill_passenger_and_seat") {
            return { status: "completed", nextEvents: [{ type: "ticket.prefill_confirm", payload: { snap, refs } }] };
          }
          if (action === "dryrun_stop_before_pay") {
            finalReceipt = {
              schema: "nnanything.app.ticket-monitor.v1",
              status: "dryrun_ready_to_submit",
              dryRun,
              inferredAction: action,
              querySpec,
              anchors: stateMachineAnchors,
              url: snap.url || "",
            };
            return { status: "stopped", detail: "dryrun_stop_before_pay" };
          }
          finalReceipt = {
            schema: "nnanything.app.ticket-monitor.v1",
            status: "needs_human",
            dryRun,
            inferredAction: action,
            querySpec,
            anchors: stateMachineAnchors,
            url: snap.url || "",
          };
          return { status: "stopped", detail: action };
        },
      },
      {
        id: "dismiss-modal",
        on: "ticket.dismiss_modal",
        async run(event) {
          modalDismissed = true;
          await driver.clickControl(event.payload.refs.dismissRef);
          const nextSnap = await driver.observeTicketPage(querySpec);
          return { status: "completed", nextEvents: [{ type: "ticket.recheck", payload: { snap: nextSnap } }] };
        },
      },
      {
        id: "fill-query-barrier",
        on: "ticket.fill_query_barrier",
        async run(event) {
          const { refs } = event.payload;
          // Order-independent parallel fields within State 1: fromStation, toStation, trainDate, trainTypes
          const completedSteps = await driver.fillQueryFields(querySpec, refs);
          const barrier = createStateBarrierWatcher({
            id: "query-fields-barrier",
            requiredCompleted: ["fromStation", "toStation", "trainDate"],
            mustKeepPresent: ["queryButton"],
            transitionEvent: "ticket.execute_search",
          });
          const events = await evaluateWatchers([barrier], null, {
            completedSteps,
            presentAnchors: { queryButton: Boolean(refs.queryRef) },
          });
          if (events.length === 0) {
            finalReceipt = {
              schema: "nnanything.app.ticket-monitor.v1",
              status: "query_form_incomplete",
              dryRun,
              completedSteps,
            };
            return { status: "stopped", detail: "query_form_incomplete" };
          }
          return { status: "completed", nextEvents: [{ ...events[0], payload: { refs } }] };
        },
      },
      {
        id: "execute-search",
        on: "ticket.execute_search",
        async run(event) {
          queryExecuted = true;
          await driver.clickControl(event.payload.refs.queryRef);
          const postQuerySnap = await driver.observeTicketPage(querySpec);
          return { status: "completed", nextEvents: [{ type: "ticket.recheck", payload: { snap: postQuerySnap } }] };
        },
      },
      {
        id: "monitor-refresh",
        on: "ticket.monitor_wait",
        async run(event) {
          const prevSnap = event.payload.snap;
          const maxRefreshes = Number.isInteger(options.maxRefreshes) ? options.maxRefreshes : 0;
          let currSnap = prevSnap;
          for (let r = 0; r < maxRefreshes; r += 1) {
            if (options.refreshIntervalMs > 0) {
              await new Promise((res) => setTimeout(res, options.refreshIntervalMs));
            }
            await evaluateWatchers(
              [createTimeReachedWatcher({ id: `refresh-${r}`, targetAtMs: Date.now(), eventType: "ticket.refresh_due" })],
              null,
              null,
              { nowMs: Date.now() },
            );
            await driver.clickControl(event.payload.refs.queryRef);
            currSnap = await driver.observeTicketPage(querySpec);
            await evaluateWatchers(
              [createSnapshotDiffWatcher({ id: "ticket-row-diff", field: "rowSummary", eventType: "ticket.row_changed" })],
              prevSnap,
              currSnap,
            );
            const check = await evaluateControlsAndAction(currSnap);
            if (check.action === "click_book") {
              return { status: "completed", nextEvents: [{ type: "ticket.recheck", payload: { snap: currSnap } }] };
            }
          }
          finalReceipt = {
            schema: "nnanything.app.ticket-monitor.v1",
            status: "monitoring_waitlist_disabled",
            dryRun,
            inferredAction: "refresh_monitor_wait",
            querySpec,
            anchors: stateMachineAnchors,
            url: currSnap.url || "",
          };
          return { status: "stopped", detail: "monitoring_waitlist_disabled" };
        },
      },
      {
        id: "click-book",
        on: "ticket.click_book",
        async run(event) {
          await driver.clickControl(event.payload.refs.bookEnabledRef);
          const confirmSnap = await driver.observeTicketPage(querySpec);
          return { status: "completed", nextEvents: [{ type: "ticket.recheck", payload: { snap: confirmSnap } }] };
        },
      },
      {
        id: "prefill-confirm",
        on: "ticket.prefill_confirm",
        async run(event) {
          await driver.prefillConfirmPage(querySpec, event.payload.refs);
          prefilled = true;
          const postPrefillSnap = await driver.observeTicketPage(querySpec);
          return { status: "completed", nextEvents: [{ type: "ticket.recheck", payload: { snap: postPrefillSnap } }] };
        },
      },
    ],
  });

  await app.run([{ type: "ticket.start", source: "ticket-monitor" }]);
  if (options.outputJsonPath && finalReceipt) {
    finalReceipt.outputJsonPath = await writeStageJson(options.outputJsonPath, finalReceipt);
  }
  return finalReceipt;
}

function parseCliArgs(argv) {
  const out = { dryRun: true, maxRefreshes: 0, refreshIntervalMs: 3000 };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--form" && v) { out.formPath = resolve(v); i += 1; }
    else if (k === "--out" && v) { out.outputJsonPath = resolve(v); i += 1; }
    else if (k === "--model-dir" && v) { out.modelDir = resolve(v); i += 1; }
    else if (k === "--infer-url" && v) { out.inferUrl = v; i += 1; }
    else if (k === "--max-refreshes" && v) { out.maxRefreshes = Number(v); i += 1; }
    else if (k === "--refresh-ms" && v) { out.refreshIntervalMs = Number(v); i += 1; }
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.formPath) {
    console.error("Usage: node application/ticket-app/ticket-monitor.mjs --form <query-form.json> [--out <receipt.json>] [--max-refreshes <n>] [--refresh-ms <ms>]");
    process.exit(1);
  }
  const querySpec = JSON.parse(await readFile(args.formPath, "utf8"));
  const inferClient = await openAppInferClient(args.inferUrl || args.modelDir || process.env.NN_MODEL_DIR || DEFAULT_MODEL_DIR);

  try {
    await runWithEgoBrowser(fileURLToPath(import.meta.url), process.argv.slice(2), async ({ taskSpace }) => {
      const task = await taskSpace(`ticket-monitor-${Date.now()}`, { profileId: querySpec.profileId ?? "Default" });
      const page = await task.newPage();
      const unregister = registerAppCleanup(() => task.finish({ keep: [] }).catch(() => {}));

      const driver = {
        async goto(url) {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
          await page.waitForSelector("#fromStationText, #submitOrder_id", { timeout: 8000 }).catch(() => {});
          await new Promise((r) => setTimeout(r, 1200));
        },
        async observeTicketPage(spec) {
          return page.evaluate((targetTrains) => {
            const onConfirmPassengerPage = location.href.includes("confirmPassenger");
            const controls = [];
            const push = (el, ref, extra = {}) => {
              if (!el) return;
              const r = el.getBoundingClientRect();
              const st = window.getComputedStyle(el);
              const visible = r.width > 0 && r.height > 0 && st.display !== "none" && st.visibility !== "hidden";
              const tag = el.tagName.toLowerCase();
              const type = (el.getAttribute("type") || "").toLowerCase();
              controls.push({
                controlRef: ref,
                foregroundVisible: visible,
                isEnabled: !el.hasAttribute("disabled") && !/btn72_dis|no-br/i.test(el.className || ""),
                isInputOrSelect: tag === "input" || tag === "select",
                isCheckbox: tag === "input" && type === "checkbox",
                isSelectElement: tag === "select",
                isButtonOrLink: tag === "button" || tag === "a",
                insideDialogOrModal: Boolean(el.closest("[role='dialog'], .modal, .dhtmlx_window_active")),
                hasFromStationCue: el.id === "fromStationText",
                hasToStationCue: el.id === "toStationText",
                hasDateCue: el.id === "train_date",
                hasTrainTypeCue: el.name === "cc_type",
                hasQueryCue: el.id === "query_ticket",
                hasBookCue: /预订/.test(el.innerText || ""),
                hasPassengerCue: Boolean(el.closest("#normal_passenger_id")),
                hasSeatTypeCue: /^seatType_/.test(el.id || ""),
                hasSubmitOrderCue: el.id === "submitOrder_id",
                hasDismissCue: el.id === "dialog_smoker_ok" || /确定|关闭/.test(el.innerText || ""),
                ...extra,
              });
            };
            push(document.getElementById("dialog_smoker_ok"), "dismiss-smoker");
            push(document.getElementById("fromStationText"), "from-input");
            push(document.getElementById("toStationText"), "to-input");
            push(document.getElementById("train_date"), "date-input");
            push(document.getElementById("query_ticket"), "query-btn");
            const rows = Array.from(document.querySelectorAll("#queryLeftTable tr[id^='ticket_']"));
            for (const tr of rows) {
              const tNo = (tr.querySelector("a.number")?.innerText || "").trim();
              if (targetTrains.length === 0 || targetTrains.includes(tNo)) {
                const btn = tr.querySelector("a.btn72, a[class*='btn']");
                if (btn) push(btn, `book-${tNo}`);
                break;
              }
            }
            document.querySelectorAll("#normal_passenger_id input[type='checkbox']").forEach((el, i) => push(el, `pax-${i}`));
            document.querySelectorAll("select[id^='seatType_']").forEach((el, i) => push(el, `seat-${i}`));
            push(document.getElementById("submitOrder_id"), "submit-order");
            const hasPaymentOrHumanGate = /确认支付|扫码支付|验证码|请完成安全验证/i.test((document.body?.innerText || "").slice(0, 1200));
            return { url: location.href, onConfirmPassengerPage, hasPaymentOrHumanGate, controls, rowSummary: rows.length };
          }, spec.targetTrains || []);
        },
        async clickControl(ref) {
          await page.evaluate((targetRef) => {
            if (targetRef === "dismiss-smoker") document.getElementById("dialog_smoker_ok")?.click();
            else if (targetRef === "query-btn") document.getElementById("query_ticket")?.click();
            else if (targetRef.startsWith("book-")) {
              const tNo = targetRef.slice(5);
              const tr = Array.from(document.querySelectorAll("#queryLeftTable tr[id^='ticket_']"))
                .find((r) => (r.querySelector("a.number")?.innerText || "").trim() === tNo);
              tr?.querySelector("a.btn72")?.click();
            }
          }, ref);
          await new Promise((r) => setTimeout(r, 2500));
        },
        async fillQueryFields(spec) {
          await page.evaluate((s) => {
            const fc = document.getElementById("fromStation");
            const ft = document.getElementById("fromStationText");
            const tc = document.getElementById("toStation");
            const tt = document.getElementById("toStationText");
            const dt = document.getElementById("train_date");
            if (fc && ft) { fc.value = s.fromCode; ft.value = s.fromStation; }
            if (tc && tt) { tc.value = s.toCode; tt.value = s.toStation; }
            if (dt && s.trainDate) dt.value = s.trainDate;
            if (Array.isArray(s.trainTypes) && s.trainTypes.length > 0) {
              document.querySelectorAll("input[name='cc_type']").forEach((cb) => {
                cb.checked = s.trainTypes.includes(cb.value);
              });
            }
          }, spec);
          return {
            fromStation: Boolean(spec.fromCode && spec.fromStation),
            toStation: Boolean(spec.toCode && spec.toStation),
            trainDate: Boolean(spec.trainDate),
          };
        },
        async prefillConfirmPage(spec) {
          await page.evaluate((s) => {
            const paxNames = Array.isArray(s.passengers) ? s.passengers : [];
            document.querySelectorAll("#normal_passenger_id li").forEach((li) => {
              const cb = li.querySelector("input[type='checkbox']");
              if (!cb) return;
              const match = paxNames.length === 0 || paxNames.some((p) => (li.innerText || "").includes(p));
              if (match && !cb.checked) cb.click();
            });
            if (s.seatPreference) {
              document.querySelectorAll("select[id^='seatType_']").forEach((sel) => {
                const opt = Array.from(sel.options).find((o) => o.text.includes(s.seatPreference));
                if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event("change", { bubbles: true })); }
              });
            }
          }, spec);
        },
      };

      try {
        const receipt = await runTicketMonitorCycle(querySpec, driver, inferClient, {
          outputJsonPath: args.outputJsonPath,
          dryRun: true,
          maxRefreshes: args.maxRefreshes,
          refreshIntervalMs: args.refreshIntervalMs,
        });
        console.log(JSON.stringify(receipt, null, 2));
      } finally {
        unregister();
        await task.finish({ keep: [] }).catch(() => {});
      }
    });
  } finally {
    await inferClient.close();
  }
}
