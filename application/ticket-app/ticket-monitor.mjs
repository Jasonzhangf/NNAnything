#!/usr/bin/env node
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  openAppInferClient,
  registerAppCleanup,
  runWithEgoBrowser,
  writeStageJson,
} from "../sdk/app-runtime.mjs";
import {
  computeJitteredIntervalMs,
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
  const logPath = options.logPath
    ? resolve(options.logPath)
    : (options.outputJsonPath ? `${resolve(options.outputJsonPath).replace(/\.json$/i, "")}.trace.jsonl` : null);
  let logReady = false;
  async function writeTrace(entry) {
    if (!logPath) return;
    if (!logReady) {
      await mkdir(dirname(logPath), { recursive: true });
      logReady = true;
    }
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry });
    await appendFile(logPath, `${line}\n`, "utf8").catch(() => {});
  }

  let modalDismissed = false;
  let queryExecuted = false;
  let bookAttempted = false;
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
    onStatus: (st) => {
      void writeTrace({ kind: "operator_status", ...st });
      if (typeof options.onStatus === "function") options.onStatus(st);
    },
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
            if (bookAttempted) {
              finalReceipt = {
                schema: "nnanything.app.ticket-monitor.v1",
                status: "needs_human",
                reason: "click_book_did_not_reach_confirm",
                dryRun,
                inferredAction: action,
                querySpec,
                anchors: stateMachineAnchors,
                url: snap.url || "",
              };
              return { status: "stopped", detail: "click_book_did_not_reach_confirm" };
            }
            bookAttempted = true;
            return { status: "completed", nextEvents: [{ type: "ticket.click_book", payload: { snap, refs } }] };
          }
          if (action === "prefill_passenger_and_seat") {
            if (prefilled && snap.onConfirmPassengerPage) {
              finalReceipt = {
                schema: "nnanything.app.ticket-monitor.v1",
                status: "dryrun_ready_to_submit",
                dryRun,
                inferredAction: "dryrun_stop_before_pay",
                querySpec,
                anchors: stateMachineAnchors,
                url: snap.url || "",
              };
              return { status: "stopped", detail: "dryrun_stop_before_pay" };
            }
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
          const durationMs = Number.isFinite(options.durationMs) && options.durationMs > 0 ? options.durationMs : 0;
          const deadlineMs = durationMs > 0 ? Date.now() + durationMs : 0;
          const baseMs = Number.isFinite(options.refreshIntervalMs) ? options.refreshIntervalMs : (querySpec.refreshIntervalMs ?? 5000);
          const minMs = Number.isFinite(options.minRefreshMs) ? options.minRefreshMs : (querySpec.minRefreshMs ?? 2500);
          const jitterRatio = Number.isFinite(options.jitterRatio) ? options.jitterRatio : (querySpec.jitterRatio ?? 0.35);
          const delaysMs = [];
          let currSnap = prevSnap;
          for (let r = 0; (durationMs > 0 ? Date.now() < deadlineMs : r < maxRefreshes); r += 1) {
            const waitMs = computeJitteredIntervalMs({ baseMs, jitterRatio, minMs });
            delaysMs.push(waitMs);
            await writeTrace({ kind: "refresh_sleep", round: r + 1, waitMs, url: currSnap.url || "" });
            if (waitMs > 0) {
              await new Promise((res) => setTimeout(res, waitMs));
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
            await writeTrace({
              kind: "refresh_check",
              round: r + 1,
              action: check.action,
              hasPaymentOrHumanGate: Boolean(currSnap.hasPaymentOrHumanGate),
              rowSummary: currSnap.rowSummary ?? 0,
              url: currSnap.url || "",
            });
            if (check.action === "click_book" || check.action === "pause_needs_human") {
              return { status: "completed", nextEvents: [{ type: "ticket.recheck", payload: { snap: currSnap } }] };
            }
          }
          finalReceipt = {
            schema: "nnanything.app.ticket-monitor.v1",
            status: "monitoring_waitlist_disabled",
            dryRun,
            inferredAction: "refresh_monitor_wait",
            refreshStats: { count: delaysMs.length, delaysMs },
            ...(logPath ? { traceLogPath: logPath } : {}),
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
          let confirmSnap = await driver.observeTicketPage(querySpec);
          await writeTrace({
            kind: "post_book_snap",
            onConfirmPassengerPage: confirmSnap.onConfirmPassengerPage,
            hasPaymentOrHumanGate: confirmSnap.hasPaymentOrHumanGate,
            url: confirmSnap.url || "",
          });
          let postClick = null;
          if (!confirmSnap.onConfirmPassengerPage && !confirmSnap.hasPaymentOrHumanGate) {
            postClick = await evaluateControlsAndAction(confirmSnap);
            await writeTrace({
              kind: "post_book_check",
              onConfirmPassengerPage: confirmSnap.onConfirmPassengerPage,
              hasPaymentOrHumanGate: confirmSnap.hasPaymentOrHumanGate,
              postAction: postClick.action,
              dismissRef: postClick.refs.dismissRef,
              url: confirmSnap.url || "",
            });
            if (postClick.refs.dismissRef) {
              await driver.clickControl(postClick.refs.dismissRef);
              confirmSnap = await driver.observeTicketPage(querySpec);
            }
          }
          for (let w = 0; w < 4 && !confirmSnap.onConfirmPassengerPage && !confirmSnap.hasPaymentOrHumanGate; w += 1) {
            await new Promise((r) => setTimeout(r, 1000));
            confirmSnap = await driver.observeTicketPage(querySpec);
          }
          if (confirmSnap.onConfirmPassengerPage) {
            for (let w = 0; w < 3 && !confirmSnap.controls?.some((c) => c.hasSubmitOrderCue || c.hasSeatTypeCue); w += 1) {
              await new Promise((r) => setTimeout(r, 1000));
              confirmSnap = await driver.observeTicketPage(querySpec);
            }
          }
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
  if (finalReceipt && logPath && !finalReceipt.traceLogPath) {
    finalReceipt.traceLogPath = logPath;
  }
  await writeTrace({ kind: "final_receipt", status: finalReceipt?.status, inferredAction: finalReceipt?.inferredAction });
  if (options.outputJsonPath && finalReceipt) {
    finalReceipt.outputJsonPath = await writeStageJson(options.outputJsonPath, finalReceipt);
  }
  return finalReceipt;
}

function parseCliArgs(argv) {
  const out = { dryRun: true, maxRefreshes: 0, durationMs: 0, refreshIntervalMs: 5000, minRefreshMs: 2500, jitterRatio: 0.35 };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--form" && v) { out.formPath = resolve(v); i += 1; }
    else if (k === "--out" && v) { out.outputJsonPath = resolve(v); i += 1; }
    else if (k === "--log" && v) { out.logPath = resolve(v); i += 1; }
    else if (k === "--model-dir" && v) { out.modelDir = resolve(v); i += 1; }
    else if (k === "--infer-url" && v) { out.inferUrl = v; i += 1; }
    else if (k === "--max-refreshes" && v) { out.maxRefreshes = Number(v); i += 1; }
    else if (k === "--duration-ms" && v) { out.durationMs = Number(v); i += 1; }
    else if (k === "--refresh-ms" && v) { out.refreshIntervalMs = Number(v); i += 1; }
    else if (k === "--min-refresh-ms" && v) { out.minRefreshMs = Number(v); i += 1; }
    else if (k === "--jitter-ratio" && v) { out.jitterRatio = Number(v); i += 1; }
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
            const onConfirmPassengerPage = /confirmPassenger|confirm|checkout|order/i.test(location.href)
              || Boolean(document.querySelector("select[id^='seatType_']") && document.querySelector("input[id^='normalPassenger_'], #submitOrder_id"));
            const els = Array.from(document.querySelectorAll("input, select, button, a, [role='button']"));
            const controls = [];
            for (let i = 0; i < els.length; i += 1) {
              const el = els[i];
              const tag = el.tagName.toLowerCase();
              const type = (el.getAttribute("type") || "").toLowerCase();
              if (tag === "input" && type === "hidden") continue;
              const r = el.getBoundingClientRect();
              const st = window.getComputedStyle(el);
              const visible = r.width > 0 && r.height > 0 && st.display !== "none" && st.visibility !== "hidden";
              if (!visible) continue;

              const forLabel = el.id ? (document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.innerText || "") : "";
              const wrapLabel = el.closest("label, li, td, .form-group")?.innerText || "";
              const row = el.closest("tr");
              const rowText = row ? (row.innerText || "").replace(/\s+/g, " ").trim() : "";
              const label = [
                el.innerText || "",
                el.getAttribute("placeholder") || "",
                el.getAttribute("aria-label") || "",
                forLabel,
                el.getAttribute("title") || "",
                el.getAttribute("name") || "",
                wrapLabel.slice(0, 40),
              ].join(" ").replace(/\s+/g, " ").trim();

              const isButtonOrLink = tag === "button" || tag === "a" || el.getAttribute("role") === "button" || (tag === "input" && (type === "submit" || type === "button"));
              const isBookCue = /(预订|立即预订|Book Now|Reserve)/i.test(el.innerText || "");
              if (isBookCue && Array.isArray(targetTrains) && targetTrains.length > 0 && row) {
                const matchesTarget = targetTrains.some((t) => rowText.includes(t));
                if (!matchesTarget) continue;
              }

              controls.push({
                controlRef: `el-${i}`,
                foregroundVisible: visible,
                isEnabled: !el.hasAttribute("disabled")
                  && !/dis|disabled/i.test(el.className || ""),
                isInputOrSelect: (tag === "input" && type !== "submit" && type !== "button") || tag === "select",
                isCheckbox: tag === "input" && type === "checkbox",
                isSelectElement: tag === "select",
                isButtonOrLink,
                insideDialogOrModal: Boolean(el.closest("[role='dialog'], .modal, [class*='modal'], .dhtmlx_window_active, .up-box, [id*='Alert'], [id*='Dialog']")),
                hasFromStationCue: !isButtonOrLink && /(出发地|始发|from_station|fromStation|origin|depart.*city)/i.test(label),
                hasToStationCue: !isButtonOrLink && /(目的地|到达|to_station|toStation|destination|arrive.*city)/i.test(label),
                hasDateCue: !isButtonOrLink && (type === "date" || /(出发日|乘车日期|train_date|depart.*date|date)/i.test(label)),
                hasTrainTypeCue: type === "checkbox" && /(cc_type|车型|高铁|动车|直达|特快|快速)/i.test(label),
                hasQueryCue: isButtonOrLink && /(^查询$|搜索车票|Search|Query)/i.test((el.innerText || el.value || "").trim()),
                hasBookCue: isBookCue,
                hasPassengerCue: type === "checkbox" && /(passenger|乘车人|乘客|身份证|成人)/i.test(label + " " + (el.closest("ul, section, div")?.id || "")),
                hasSeatTypeCue: tag === "select" && /(seat|席别|座次|二等座|一等座|商务座)/i.test(label + " " + (el.innerText || "")),
                hasSubmitOrderCue: isButtonOrLink && /(提交订单|确认订单|Submit Order|Place Order)/i.test((el.innerText || "").trim()),
                hasDismissCue: isButtonOrLink && /(^确定$|^关闭$|我知道了|Close|Dismiss)/i.test((el.innerText || "").trim()),
              });
            }
            const loginModalVisible = Array.from(document.querySelectorAll(".modal-login, #J-login, .login-box"))
              .some((el) => {
                const r = el.getBoundingClientRect();
                const st = window.getComputedStyle(el);
                return r.width > 0 && r.height > 0 && st.display !== "none" && st.visibility !== "hidden";
              });
            const hasPaymentOrHumanGate = loginModalVisible
              || /确认支付|扫码支付|验证码|请完成安全验证|您尚未登录/i.test((document.body?.innerText || "").slice(0, 1200));
            return {
              url: location.href,
              onConfirmPassengerPage,
              hasPaymentOrHumanGate,
              controls,
              rowSummary: document.querySelectorAll("tr").length,
            };
          }, spec.targetTrains || []);
        },
        async clickControl(ref) {
          const idx = Number(String(ref).replace(/^el-/, ""));
          const tagged = await page.evaluate((i) => {
            const el = document.querySelectorAll("input, select, button, a, [role='button']")[i];
            if (!el) return false;
            el.setAttribute("data-nn-click-target", "1");
            return true;
          }, idx);
          if (tagged) {
            await page.click('[data-nn-click-target="1"]').catch(async () => {
              await page.evaluate((i) => {
                const el = document.querySelectorAll("input, select, button, a, [role='button']")[i];
                if (el) el.click();
              }, idx);
            });
            await page.evaluate(() => {
              document.querySelector('[data-nn-click-target="1"]')?.removeAttribute("data-nn-click-target");
            }).catch(() => {});
          }
          await new Promise((r) => setTimeout(r, 2500));
        },
        async fillQueryFields(spec, refs) {
          const toIdx = (ref) => (ref ? Number(String(ref).replace(/^el-/, "")) : -1);
          await page.evaluate(({ s, idxs }) => {
            const els = document.querySelectorAll("input, select, button, a, [role='button']");
            const setInput = (idx, text, code) => {
              const el = idx >= 0 ? els[idx] : null;
              if (!el || !text) return false;
              el.focus();
              el.value = text;
              el.dispatchEvent(new Event("input", { bubbles: true }));
              el.dispatchEvent(new Event("change", { bubbles: true }));
              if (code && el.previousElementSibling && el.previousElementSibling.type === "hidden") {
                el.previousElementSibling.value = code;
              }
              return true;
            };
            setInput(idxs.from, s.fromStation, s.fromCode);
            setInput(idxs.to, s.toStation, s.toCode);
            setInput(idxs.date, s.trainDate, null);
          }, {
            s: spec,
            idxs: { from: toIdx(refs?.fromRef), to: toIdx(refs?.toRef), date: toIdx(refs?.dateRef) },
          });
          return {
            fromStation: Boolean(refs?.fromRef && spec.fromStation),
            toStation: Boolean(refs?.toRef && spec.toStation),
            trainDate: Boolean(refs?.dateRef && spec.trainDate),
          };
        },
        async prefillConfirmPage(spec, refs) {
          const toIdx = (ref) => (ref ? Number(String(ref).replace(/^el-/, "")) : -1);
          await page.evaluate(({ s, paxIdxs, seatIdx }) => {
            const els = document.querySelectorAll("input, select, button, a, [role='button']");
            const paxNames = Array.isArray(s.passengers) ? s.passengers : [];
            for (const i of paxIdxs) {
              const cb = els[i];
              if (!cb) continue;
              const text = (cb.closest("li, label, tr")?.innerText || "").trim();
              const match = paxNames.length === 0 || paxNames.some((p) => text.includes(p));
              if (match && !cb.checked) cb.click();
            }
            const sel = seatIdx >= 0 ? els[seatIdx] : null;
            if (sel && s.seatPreference) {
              const opt = Array.from(sel.options || []).find((o) => o.text.includes(s.seatPreference));
              if (opt) { sel.value = opt.value; sel.dispatchEvent(new Event("change", { bubbles: true })); }
            }
          }, {
            s: spec,
            paxIdxs: (refs?.passengerRefs || []).map(toIdx).filter((i) => i >= 0),
            seatIdx: toIdx(refs?.seatRef),
          });
        },
      };

      try {
        const defaultLogPath = args.logPath
          || (args.outputJsonPath ? undefined : resolve(process.cwd(), `ticket-monitor-${Date.now()}.trace.jsonl`));
        const receipt = await runTicketMonitorCycle(querySpec, driver, inferClient, {
          outputJsonPath: args.outputJsonPath,
          logPath: defaultLogPath,
          dryRun: true,
          maxRefreshes: args.maxRefreshes,
          durationMs: args.durationMs,
          refreshIntervalMs: args.refreshIntervalMs,
          minRefreshMs: args.minRefreshMs,
          jitterRatio: args.jitterRatio,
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
