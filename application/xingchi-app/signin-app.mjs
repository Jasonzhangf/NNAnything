#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openAppInferClient, runWithEgoBrowser, writeStageJson } from "../sdk/app-runtime.mjs";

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

/**
 * Pure multi-profile check-in batch runner.
 * Never bypasses challenges/CAPTCHAs and never stores or logs passwords/keys.
 */
export async function runXingchiSigninBatch(accounts, driverFactory, options = {}) {
  const dateStr = options.date ?? new Date().toISOString().slice(0, 10);
  const results = [];

  for (const acc of accounts) {
    const email = acc.email;
    const profileId = acc.profileId || acc.profile?.id || email;
    const spaceId = acc.spaceId || acc.workspace?.id || null;
    let driver = null;
    try {
      driver = await driverFactory({ email, profileId, spaceId });
      await driver.goto(DASHBOARD_URL);
      let snap = await driver.observeDashboard();

      if (options.inferClient && Array.isArray(snap.controls)) {
        let decision = await decideWithInfer(options.inferClient, snap);
        if (decision.action === "dismiss_modal" && decision.dismissRef) {
          await driver.clickControl(decision.dismissRef);
          snap = await driver.observeDashboard();
          decision = await decideWithInfer(options.inferClient, snap);
        }

        if (decision.action === "pause_needs_human" || decision.action === "fill_credentials_and_submit") {
          const closedSpace = await driver.closeAndRelease();
          results.push({
            email,
            profileId,
            status: "needs_human",
            evidence: snap.reason || (decision.action === "fill_credentials_and_submit" ? "login_or_auth_form_required" : "challenge_or_unknown_state"),
            inferredAction: decision.action,
            closedSpace,
          });
          continue;
        }

        if (decision.action === "stop_already_done") {
          const closedSpace = await driver.closeAndRelease();
          results.push({
            email,
            profileId,
            status: "already_claimed",
            evidence: snap.evidenceText,
            inferredAction: decision.action,
            closedSpace,
          });
          continue;
        }

        if (decision.action === "click_checkin" && decision.checkinRef) {
          await driver.clickControl(decision.checkinRef);
          const post = await driver.observeDashboard();
          const closedSpace = await driver.closeAndRelease();
          results.push({
            email,
            profileId,
            status: post.claimedToday ? "claimed" : "unverified",
            evidence: post.evidenceText,
            inferredAction: decision.action,
            closedSpace,
          });
          continue;
        }

        results.push({
          email,
          profileId,
          status: "needs_human",
          evidence: "checkin_control_not_found",
          inferredAction: decision.action,
          closedSpace: await driver.closeAndRelease(),
        });
        continue;
      }

      if (snap.hasChallengeOrLogin) {
        results.push({
          email,
          profileId,
          status: "needs_human",
          evidence: snap.reason || "login_or_challenge_required",
          closedSpace: await driver.closeAndRelease(),
        });
        continue;
      }

      if (snap.hasAnnouncementModal && snap.closeModalRef) {
        await driver.clickControl(snap.closeModalRef);
        snap = await driver.observeDashboard();
      }

      if (snap.claimedToday) {
        const closedSpace = await driver.closeAndRelease();
        results.push({
          email,
          profileId,
          status: "already_claimed",
          evidence: snap.evidenceText,
          closedSpace,
        });
        continue;
      }

      if (!snap.checkinControlRef) {
        results.push({
          email,
          profileId,
          status: "needs_human",
          evidence: "checkin_control_not_found",
          closedSpace: false,
        });
        continue;
      }

      await driver.clickControl(snap.checkinControlRef);
      const post = await driver.observeDashboard();
      const closedSpace = await driver.closeAndRelease();
      results.push({
        email,
        profileId,
        status: post.claimedToday ? "claimed" : "unverified",
        evidence: post.evidenceText,
        closedSpace,
      });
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
  if (!args.accountsPath) {
    console.error("Usage: node application/xingchi-app/signin-app.mjs --accounts <accounts.json> [--out <dir>] [--model-dir <dir> | --infer-url <url>] [--take-over]");
    process.exit(1);
  }
  const raw = JSON.parse(await readFile(args.accountsPath, "utf8"));
  const accounts = Array.isArray(raw) ? raw : (raw.accounts || []);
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
        { outputDir: args.outputDir, inferClient },
      );
      console.log(JSON.stringify(summary, null, 2));
    });
  } finally {
    await inferClient.close();
  }
}
