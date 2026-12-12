#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildCredentialBook,
  loadCredentialBook,
  openAppInferClient,
  runWithEgoBrowser,
  writeStageJson,
} from "../sdk/app-runtime.mjs";
import {
  createControlReadyWatcher,
  createEventDrivenApp,
  createSnapshotDiffWatcher,
  createTextMatchWatcher,
  evaluateWatchers,
} from "../sdk/event-runtime.mjs";

const DASHBOARD_URL = "https://xingchiapi.com/dashboard";
const DEFAULT_MODEL_DIR = "/Volumes/extension/playground/nnanything-runs/browser-training-20261127/release-models-bin";

async function decideWithInfer(inferClient, snap) {
  const controls = Array.isArray(snap.controls) ? snap.controls : [];
  let dismissRef = snap.closeModalRef || null;
  let checkinRef = snap.checkinControlRef || null;
  let hasAuthFormControls = false;

  if (controls.length > 0) {
    const ctrlRes = await inferClient.decide("l2-auth-control", { controls });
    const classified = Array.isArray(ctrlRes?.controls) ? ctrlRes.controls : [];
    dismissRef = classified.find((c) => c.kind === "dismiss_modal_button")?.controlRef || null;
    checkinRef = classified.find((c) => c.kind === "checkin_button")?.controlRef || null;
    hasAuthFormControls = classified.some(
      (c) => c.kind === "account_input" || c.kind === "password_input" || c.kind === "submit_auth_button",
    );
  }

  const state = {
    hasActiveChallengeOrQr: Boolean(snap.hasChallengeOrLogin),
    hasAnnouncementModal: Boolean(dismissRef || snap.hasAnnouncementModal),
    onAuthenticatedDashboard: snap.onAuthenticatedDashboard !== undefined
      ? Boolean(snap.onAuthenticatedDashboard)
      : !snap.hasChallengeOrLogin && !hasAuthFormControls,
    claimedToday: Boolean(snap.claimedToday),
    hasCheckinControl: Boolean(checkinRef),
    hasAuthFormControls,
  };
  const actRes = await inferClient.decide("l2-auth-action", { state });
  return {
    action: actRes?.action || "pause_needs_human",
    actionProbability: actRes?.probability ?? null,
    dismissRef,
    checkinRef,
  };
}

async function runAccountEventFlow({ email, profileId, password, driver, inferClient, onStatus }) {
  let finalResult = null;
  let closedSpace = false;
  let modalDismissed = false;
  let loginAttempted = false;

  async function evaluateSnap(snap) {
    if (inferClient && Array.isArray(snap.controls)) {
      return decideWithInfer(inferClient, snap);
    }
    if (snap.hasChallengeOrLogin) {
      return { action: "pause_needs_human", dismissRef: null, checkinRef: null };
    }
    if (snap.hasAnnouncementModal && snap.closeModalRef) {
      return { action: "dismiss_modal", dismissRef: snap.closeModalRef, checkinRef: snap.checkinControlRef || null };
    }
    if (snap.claimedToday) {
      return { action: "stop_already_done", dismissRef: null, checkinRef: null };
    }
    if (snap.checkinControlRef) {
      return { action: "click_checkin", dismissRef: null, checkinRef: snap.checkinControlRef };
    }
    return { action: "pause_needs_human", dismissRef: null, checkinRef: null, fallbackEvidence: "checkin_control_not_found" };
  }

  const app = createEventDrivenApp({
    inferClient,
    onStatus,
    cleanup: async () => {
      if (typeof driver.closeAndRelease === "function") {
        closedSpace = await driver.closeAndRelease().catch(() => false);
      }
      if (finalResult) {
        finalResult.closedSpace = closedSpace;
      }
    },
    operators: [
      {
        id: "check-auth-anchor",
        on: ["session.started", "anchor.recheck"],
        async run(event) {
          if (event.type === "session.started") {
            await driver.goto(DASHBOARD_URL);
          }
          const snap = event.payload?.snap || (await driver.observeDashboard());
          const decision = await evaluateSnap(snap);

          if (decision.action === "dismiss_modal" && decision.dismissRef && !modalDismissed) {
            return {
              status: "completed",
              nextEvents: [{ type: "modal.dismiss_needed", payload: { snap, dismissRef: decision.dismissRef } }],
            };
          }
          if (decision.action === "stop_already_done") {
            return {
              status: "completed",
              nextEvents: [{ type: "checkin.already_done", payload: { snap, inferredAction: inferClient ? decision.action : undefined } }],
            };
          }
          if (decision.action === "click_checkin" && decision.checkinRef) {
            return {
              status: "completed",
              nextEvents: [{ type: "checkin.ready", payload: { snap, checkinRef: decision.checkinRef, inferredAction: inferClient ? decision.action : undefined } }],
            };
          }
          if (decision.action === "fill_credentials_and_submit") {
            if (loginAttempted) {
              return {
                status: "completed",
                nextEvents: [{
                  type: "flow.needs_human",
                  payload: { snap, evidence: "login_did_not_reach_dashboard", inferredAction: decision.action },
                }],
              };
            }
            return {
              status: "completed",
              nextEvents: [{ type: "auth.controls_needed", payload: { snap, inferredAction: decision.action } }],
            };
          }
          return {
            status: "completed",
            nextEvents: [{
              type: "flow.needs_human",
              payload: {
                snap,
                evidence: snap.reason || decision.fallbackEvidence || (inferClient ? "challenge_or_unknown_state" : "login_or_challenge_required"),
                inferredAction: inferClient ? decision.action : undefined,
              },
            }],
          };
        },
      },
      {
        id: "dismiss-modal",
        on: "modal.dismiss_needed",
        async run(event) {
          modalDismissed = true;
          const prevSnap = event.payload.snap;
          await driver.clickControl(event.payload.dismissRef);
          const nextSnap = await driver.observeDashboard();
          await evaluateWatchers(
            [createSnapshotDiffWatcher({ id: "modal-diff", field: "evidenceText", eventType: "modal.closed" })],
            prevSnap,
            nextSnap,
          );
          return {
            status: "completed",
            nextEvents: [{ type: "anchor.recheck", payload: { snap: nextSnap } }],
          };
        },
      },
      {
        id: "watch-auth-controls",
        on: "auth.controls_needed",
        async run(event, ctx) {
          const snap = event.payload.snap;
          const watchers = [
            createControlReadyWatcher({ id: "acct-ready", controlKind: "account_input", eventType: "auth.account_ready" }),
            createControlReadyWatcher({ id: "pass-ready", controlKind: "password_input", eventType: "auth.password_ready" }),
            createControlReadyWatcher({ id: "submit-ready", controlKind: "submit_auth_button", eventType: "auth.submit_ready" }),
          ];
          const readyEvents = await evaluateWatchers(watchers, null, snap, { inferClient: ctx.inferClient });
          const accountRef = readyEvents.find((e) => e.type === "auth.account_ready")?.payload?.control?.controlRef || null;
          const passwordRef = readyEvents.find((e) => e.type === "auth.password_ready")?.payload?.control?.controlRef || null;
          const submitRef = readyEvents.find((e) => e.type === "auth.submit_ready")?.payload?.control?.controlRef || null;

          if (password && accountRef && passwordRef && submitRef) {
            if (snap.hasChallengeOrLogin) {
              if (typeof driver.fillLoginFields === "function") {
                await driver.fillLoginFields({ accountRef, passwordRef, email, password });
              }
              return {
                status: "completed",
                nextEvents: [{
                  type: "flow.needs_human",
                  payload: {
                    snap,
                    evidence: "form_filled_awaiting_human_challenge",
                    inferredAction: event.payload.inferredAction,
                  },
                }],
              };
            }
            if (typeof driver.fillAndSubmitLogin === "function") {
              loginAttempted = true;
              await driver.fillAndSubmitLogin({ accountRef, passwordRef, submitRef, email, password });
              const postLoginSnap = await driver.observeDashboard();
              return {
                status: "completed",
                nextEvents: [{ type: "anchor.recheck", payload: { snap: postLoginSnap } }],
              };
            }
          }

          return {
            status: "completed",
            nextEvents: [{
              type: "flow.needs_human",
              payload: {
                snap,
                evidence: snap.reason || "login_or_auth_form_required",
                inferredAction: event.payload.inferredAction,
              },
            }],
          };
        },
      },
      {
        id: "execute-checkin",
        on: "checkin.ready",
        async run(event) {
          const prevSnap = event.payload.snap;
          await driver.clickControl(event.payload.checkinRef);
          // Wait briefly for the check-in POST to round-trip and re-render the
          // dashboard before judging. A single observe right after the click can
          // still read the pre-click DOM ("Not claimed yet today") because the
          // fetch hasn't resolved, which would produce a false "unverified".
          await new Promise((r) => setTimeout(r, 4000));
          let post = await driver.observeDashboard();
          if (!post.claimedToday) {
            await new Promise((r) => setTimeout(r, 3000));
            post = await driver.observeDashboard();
          }
          const postEvents = await evaluateWatchers(
            [
              createSnapshotDiffWatcher({ id: "post-diff", field: "evidenceText", eventType: "checkin.page_changed" }),
              createTextMatchWatcher({ id: "post-claimed", pattern: /Claimed today|今日已签到/i, eventType: "checkin.claimed_text" }),
            ],
            prevSnap,
            post,
          );
          const claimedText = postEvents.some((e) => e.type === "checkin.claimed_text");
          const confirmed = Boolean(post.claimedToday) || claimedText;
          finalResult = {
            email,
            profileId,
            status: confirmed ? "claimed" : "unverified",
            // Only the claimed/not-claimed string is trustworthy check-in
            // evidence. SPA nav chrome ("Dashboard API Keys ...") renders on the
            // login page too, so recording the whole innerText is misleading;
            // surface just the claimed line when present.
            evidence: claimedText ? "Claimed today (post-click confirmed)" : post.evidenceText,
            ...(event.payload.inferredAction ? { inferredAction: event.payload.inferredAction } : {}),
            closedSpace: false,
          };
          return { status: "stopped", detail: finalResult.status };
        },
      },
      {
        id: "finalize-account",
        on: ["checkin.already_done", "flow.needs_human"],
        async run(event) {
          const isDone = event.type === "checkin.already_done";
          finalResult = {
            email,
            profileId,
            status: isDone ? "already_claimed" : "needs_human",
            evidence: isDone ? event.payload.snap?.evidenceText : event.payload.evidence,
            ...(event.payload.inferredAction ? { inferredAction: event.payload.inferredAction } : {}),
            closedSpace: false,
          };
          return { status: "stopped", detail: finalResult.status };
        },
      },
    ],
  });

  await app.run([{ type: "session.started", source: "batch" }]);
  return finalResult || {
    email,
    profileId,
    status: "needs_human",
    evidence: "event_flow_incomplete",
    closedSpace,
  };
}

export function buildCredentialMapFromPool(rawPoolOrList) {
  const book = buildCredentialBook(rawPoolOrList);
  const map = new Map();
  for (const entry of book.entries) {
    const pw = book.getPassword(entry.account);
    if (pw) map.set(entry.account, pw);
  }
  return map;
}

/**
 * Pure multi-profile check-in batch runner driven by event-driven operators & watchers.
 * Never bypasses challenges/CAPTCHAs and never stores or logs passwords/keys.
 */
export async function runXingchiSigninBatch(accounts, driverFactory, options = {}) {
  // Sign-in day is the Beijing (Asia/Shanghai, UTC+8) calendar date: the site
  // resets the daily check-in at Beijing 00:00, so a batch run just after that
  // boundary must be recorded on the Beijing day, not the runner's local/UTC
  // date. Compute it from the epoch offset by +8h, then take the calendar date.
  const beijingNow = new Date(Date.now() + 8 * 3600 * 1000);
  const dateStr =
    options.date ?? beijingNow.toISOString().slice(0, 10);
  const results = [];
  const credBook = buildCredentialBook(options.namePool ?? options.credentials);

  // Blocklist guard at the single execution point. An attempt against a disabled
  // account is a recorded upstream login failure, and repeated failures risk account
  // bans, so accounts the book marks blocked_* are never opened, even when a caller
  // bypasses the CLI account filter.
  const entries = accounts.filter((acc) => {
    const cap = acc.signinCapability;
    return !cap || !String(cap).startsWith("blocked_");
  });

  for (const acc of entries) {
    const email = acc.email;
    const bookEntry = credBook.get(email);
    const profileId = acc.profileId || acc.profile?.id || bookEntry?.profileId || email;
    const spaceId = acc.spaceId || acc.workspaceId || acc.workspace?.id || bookEntry?.spaceId || null;
    const password = credBook.getPassword(email) || acc.password || "";
    let driver = null;
    try {
      driver = await driverFactory({ email, profileId, spaceId });
      const accountResult = await runAccountEventFlow({
        email,
        profileId,
        password,
        driver,
        inferClient: options.inferClient || null,
        onStatus: options.onStatus,
      });
      results.push(accountResult);
    } catch (err) {
      results.push({
        email,
        profileId,
        status: "error",
        evidence: err?.message ?? String(err),
        closedSpace: false,
      });
    } finally {
      if (driver && typeof driver.cleanupOnError === "function") {
        await driver.cleanupOnError().catch(() => {});
      }
    }
  }

  const summary = {
    schema: "nnanything.app.xingchi-signin.v1",
    date: dateStr,
    totalAccounts: results.length,
    skippedBlocked: accounts.length - entries.length,
    claimed: results.filter((r) => r.status === "claimed").length,
    alreadyClaimed: results.filter((r) => r.status === "already_claimed").length,
    needsHuman: results.filter((r) => r.status === "needs_human").length,
    errors: results.filter((r) => r.status === "error" || r.status === "unverified").length,
    results,
  };

  if (options.outputDir) {
    const outPath = join(resolve(options.outputDir), `signin-${dateStr}.json`);
    summary.outputJsonPath = await writeStageJson(outPath, summary);
  }
  return summary;
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--accounts" && argv[i + 1]) out.accountsPath = resolve(argv[++i]);
    else if (argv[i] === "--name-pool" && argv[i + 1]) out.namePoolPath = resolve(argv[++i]);
    else if (argv[i] === "--credentials" && argv[i + 1]) out.credentialsPath = resolve(argv[++i]);
    else if (argv[i] === "--out" && argv[i + 1]) out.outputDir = resolve(argv[++i]);
    else if (argv[i] === "--model-dir" && argv[i + 1]) out.modelDir = resolve(argv[++i]);
    else if (argv[i] === "--infer-url" && argv[i + 1]) out.inferUrl = argv[++i];
    else if (argv[i] === "--take-over") out.takeOver = true;
    else if (argv[i] === "--debug") out.debug = true;
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.accountsPath && !args.namePoolPath) {
    console.error("Usage: node application/xingchi-app/signin-app.mjs [--accounts <accounts.json>] [--name-pool <name-pool.json>] [--credentials <0600-creds.json>] [--out <dir>] [--model-dir <dir> | --infer-url <url>] [--take-over]");
    process.exit(1);
  }
  const namePoolBook = args.namePoolPath ? await loadCredentialBook(args.namePoolPath) : null;
  const accountsBook = args.accountsPath ? await loadCredentialBook(args.accountsPath) : namePoolBook;
  // Early visibility: blocked accounts are filtered again (authoritatively) inside
  // runXingchiSigninBatch. Filtering here too keeps a skipped-account log line at
  // startup and avoids passing dead entries through to the browser driver factory.
  const bookEntries = accountsBook ? accountsBook.entries : [];
  const accounts = bookEntries.filter((acc) => {
    return !acc.signinCapability || !acc.signinCapability.startsWith("blocked_");
  });
  const skippedCount = bookEntries.length - accounts.length;
  if (skippedCount > 0) console.log(`[signin] skipping ${skippedCount} blocked account(s) per account book`);
  let credentials = args.namePoolPath ? JSON.parse(await readFile(args.namePoolPath, "utf8")) : null;
  if (args.credentialsPath) {
    credentials = JSON.parse(await readFile(args.credentialsPath, "utf8"));
  }
  const inferTarget = args.inferUrl || args.modelDir || process.env.NN_MODEL_DIR || DEFAULT_MODEL_DIR;
  const inferClient = await openAppInferClient(inferTarget);

  try {
    await runWithEgoBrowser(fileURLToPath(import.meta.url), process.argv.slice(2), async ({ taskSpace, claimTaskSpace, takeOverTaskSpace, listTaskSpaces }) => {
      const summary = await runXingchiSigninBatch(
        accounts,
        async ({ email, profileId, spaceId }) => {
          const existingSpaces = typeof listTaskSpaces === "function"
            ? await listTaskSpaces().catch(() => [])
            : [];
          let task = null;
          const matched = existingSpaces.find((s) => s.id === spaceId || s.name === email || s.name === profileId);
          const targetId = spaceId || matched?.id;
          if (targetId !== undefined && targetId !== null) {
            const own = matched?.ownership;
            if (own === "agent") {
              task = await taskSpace(targetId);
            } else if (own === "agentDelegatedToUser") {
              if (args.takeOver && typeof takeOverTaskSpace === "function") {
                task = await takeOverTaskSpace(targetId);
              }
            } else {
              task = await claimTaskSpace(targetId);
            }
          }
          if (!task) {
            try {
              task = await taskSpace(email, { profileId });
            } catch (err) {
              if (String(err?.message || err).includes("already exists")) {
                task = await taskSpace(email);
              } else {
                throw err;
              }
            }
          }
          if (task && task.ownership === "user") {
            task = await claimTaskSpace(task.spaceId);
          }
          const page = await task.newPage();
          let finished = false;
          return {
            async goto(url) {
              await page.goto(url, { waitUntil: "domcontentloaded" });
              await new Promise((r) => setTimeout(r, 1800));
            },
            async observeDashboard() {
              return page.evaluate(() => {
                const txt = (document.body?.innerText || "").slice(0, 4000);
                const cfFrame = document.querySelector("iframe[src*='challenges.cloudflare.com'], [class*='cf-turnstile']");
                const hasChallengeOrLogin = /Verify you are human|请完成安全验证|Just a moment\.\.\./i.test(txt.slice(0, 800))
                  || Boolean(cfFrame && cfFrame.getBoundingClientRect().height > 0);
                const claimedToday = /Claimed today|今日已签到/i.test(txt);
                const onAuthenticatedDashboard = !hasChallengeOrLogin
                  && /\/dashboard|Dashboard|控制台|Check in|签到/i.test(location.href + " " + txt.slice(0, 800))
                  && !/\/login|\/register/i.test(location.href);
                const els = Array.from(document.querySelectorAll("input, button, a, [role='button']"));
                const controls = [];
                let checkinControlRef = null;
                let closeModalRef = null;
                for (let i = 0; i < els.length; i += 1) {
                  const el = els[i];
                  const tag = el.tagName.toLowerCase();
                  const type = (el.getAttribute("type") || "").toLowerCase();
                  const r = el.getBoundingClientRect();
                  const style = window.getComputedStyle(el);
                  const foregroundVisible = r.width > 0 && r.height > 0 && style.visibility !== "hidden" && style.display !== "none";
                  const label = [
                    el.innerText || "",
                    el.getAttribute("placeholder") || "",
                    el.getAttribute("aria-label") || "",
                    el.getAttribute("name") || "",
                  ].join(" ").replace(/\s+/g, " ").trim();
                  const insideDialogOrModal = Boolean(el.closest("[role='dialog'], .modal, [class*='modal']"));
                  const isInputElement = tag === "input" && type !== "submit" && type !== "button" && type !== "hidden";
                  const isPasswordType = isInputElement && type === "password";
                  const isButtonOrSubmit = tag === "button" || el.getAttribute("role") === "button" || (tag === "input" && (type === "submit" || type === "button"));
                  const hasCheckinCue = /Check in|立即签到|每日签到/i.test(label);
                  const hasDismissCue = /关闭|我知道了|Close|×/i.test(label);
                  controls.push({
                    controlRef: `el-${i}`,
                    foregroundVisible,
                    isInputElement,
                    isPasswordType,
                    isButtonOrSubmit,
                    insideDialogOrModal,
                    hasAccountOrEmailOrPhoneCue: /email|phone|mobile|account|username|邮箱|手机|账号|用户名/i.test(label),
                    hasPasswordCue: isPasswordType || /password|密码/i.test(label),
                    hasVerifyCodeCue: /code|otp|captcha|验证码/i.test(label),
                    hasSendCodeCue: /send|get code|获取验证码|发送验证码/i.test(label),
                    hasLoginOrRegisterCue: /sign in|log in|login|sign up|register|submit|登录|注册|提交/i.test(label),
                    hasCheckinCue,
                    hasDismissCue,
                  });
                  if (!checkinControlRef && hasCheckinCue && foregroundVisible) checkinControlRef = `el-${i}`;
                  if (!closeModalRef && hasDismissCue && insideDialogOrModal && foregroundVisible) closeModalRef = `el-${i}`;
                }
                return {
                  hasChallengeOrLogin,
                  onAuthenticatedDashboard,
                  hasAnnouncementModal: Boolean(closeModalRef),
                  closeModalRef,
                  claimedToday,
                  checkinControlRef,
                  controls,
                  evidenceText: txt.replace(/\s+/g, " ").slice(0, 200),
                };
              });
            },
            async clickControl(ref) {
              const idx = Number(ref.replace(/^(btn|el)-/, ""));
              const rect = await page.evaluate((i) => {
                const el = document.querySelectorAll("input, button, a, [role='button']")[i];
                if (!el) return null;
                const r = el.getBoundingClientRect();
                return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
              }, idx);
              if (rect) {
                await page.mouse.click(rect.x, rect.y);
                await new Promise((r) => setTimeout(r, 1500));
              }
            },
            async fillLoginFields({ accountRef, passwordRef, email: em, password: pw }) {
              async function typeRef(ref, value) {
                const idx = Number(ref.replace(/^(btn|el)-/, ""));
                const rect = await page.evaluate((i) => {
                  const el = document.querySelectorAll("input, button, a, [role='button']")[i];
                  if (!el) return null;
                  el.focus();
                  const r = el.getBoundingClientRect();
                  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
                }, idx);
                if (rect) {
                  await page.mouse.click(rect.x, rect.y);
                  await page.keyboard.type(value);
                }
              }
              await typeRef(accountRef, em);
              await typeRef(passwordRef, pw);
            },
            async fillAndSubmitLogin({ accountRef, passwordRef, submitRef, email: em, password: pw }) {
              await this.fillLoginFields({ accountRef, passwordRef, email: em, password: pw });
              await this.clickControl(submitRef);
              await new Promise((r) => setTimeout(r, 2500));
            },
            async closeAndRelease() {
              if (finished) return false;
              finished = true;
              for (const tab of await task.tabs()) {
                if ((tab.url || "").includes("xingchiapi.com")) {
                  try {
                    await (await task.adopt(tab.page)).close();
                  } catch {
                    // already managed; closed by task.finish
                  }
                }
              }
              const fin = await task.finish({ keep: [] });
              return Boolean(fin?.closedSpace);
            },
            async cleanupOnError() {
              await this.closeAndRelease().catch(() => {});
            },
          };
        },
        { outputDir: args.outputDir, inferClient, credentials },
      );
      console.log(JSON.stringify(summary, null, 2));
    });
  } finally {
    await inferClient.close();
  }
}
