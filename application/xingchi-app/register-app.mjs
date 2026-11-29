#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  loadCredentialBook,
  openAppInferClient,
  runWithEgoBrowser,
  writeStageJson,
} from "../sdk/app-runtime.mjs";

const REGISTER_URL = "https://xingchiapi.com/register";
const DEFAULT_MODEL_DIR = "/Volumes/extension/playground/nnanything-runs/browser-training-20261127/release-models-bin";

async function decideRegisterWithInfer(inferClient, snap) {
  const controls = Array.isArray(snap.controls) ? snap.controls : [];
  let dismissRef = null;
  let accountRef = null;
  const passwordRefs = [];
  let codeRef = null;
  let submitRef = null;

  if (controls.length > 0) {
    const ctrlRes = await inferClient.decide("l2-auth-control", { controls });
    const classified = Array.isArray(ctrlRes?.controls) ? ctrlRes.controls : [];
    dismissRef = classified.find((c) => c.kind === "dismiss_modal_button")?.controlRef || null;
    accountRef = classified.find((c) => c.kind === "account_input")?.controlRef || null;
    for (const c of classified) {
      if (c.kind === "password_input") passwordRefs.push(c.controlRef);
    }
    codeRef = classified.find((c) => c.kind === "code_input")?.controlRef || null;
    submitRef = classified.find((c) => c.kind === "submit_auth_button")?.controlRef || null;
  }

  const hasAuthFormControls = Boolean(accountRef && passwordRefs.length > 0 && submitRef);
  const actRes = await inferClient.decide("l2-auth-action", {
    state: {
      hasActiveChallengeOrQr: Boolean(snap.hasActiveChallenge),
      hasAnnouncementModal: Boolean(dismissRef),
      onAuthenticatedDashboard: Boolean(snap.onDashboard),
      claimedToday: false,
      hasCheckinControl: false,
      hasAuthFormControls,
    },
  });

  return {
    action: actRes?.action || "pause_needs_human",
    dismissRef,
    controlRefs: { accountRef, passwordRefs, codeRef, submitRef },
  };
}

/**
 * Standardized authorized-account registration node.
 * Isolated by profileId, stops immediately on active CAPTCHA/challenge,
 * and never logs or persists plaintext passwords.
 */
export async function runXingchiRegister(accountSpec, driver, options = {}) {
  const { email, profileId } = accountSpec;
  if (!email || !accountSpec.password) {
    return { schema: "nnanything.app.xingchi-register.v1", email, profileId, status: "invalid_input" };
  }

  await driver.goto(REGISTER_URL);
  let preSnap = await driver.observeRegisterPage();
  let controlRefs = null;
  let inferredAction = null;

  if (options.inferClient && Array.isArray(preSnap.controls)) {
    let decision = await decideRegisterWithInfer(options.inferClient, preSnap);
    if (decision.action === "dismiss_modal" && decision.dismissRef && typeof driver.clickControl === "function") {
      await driver.clickControl(decision.dismissRef);
      preSnap = await driver.observeRegisterPage();
      decision = await decideRegisterWithInfer(options.inferClient, preSnap);
    }
    inferredAction = decision.action;
    if (decision.action !== "fill_credentials_and_submit") {
      const closedSpace = await driver.closeAndRelease();
      return {
        schema: "nnanything.app.xingchi-register.v1",
        email,
        profileId,
        status: "needs_human",
        reason: decision.action === "pause_needs_human" ? "active_challenge_or_captcha" : decision.action,
        inferredAction,
        closedSpace,
      };
    }
    if (preSnap.hasActiveChallenge) {
      let formFilled = false;
      if (typeof driver.fillRegistrationFields === "function") {
        await driver.fillRegistrationFields({
          email,
          password: accountSpec.password,
          inviteCode: accountSpec.inviteCode || "",
          controlRefs: decision.controlRefs,
        });
        formFilled = true;
      }
      const closedSpace = await driver.closeAndRelease();
      return {
        schema: "nnanything.app.xingchi-register.v1",
        email,
        profileId,
        status: "needs_human",
        reason: formFilled ? "form_filled_awaiting_human_challenge" : "active_challenge_or_captcha",
        formFilled,
        inferredAction,
        closedSpace,
      };
    }
    controlRefs = decision.controlRefs;
  } else if (preSnap.hasActiveChallenge) {
    const closedSpace = await driver.closeAndRelease();
    return {
      schema: "nnanything.app.xingchi-register.v1",
      email,
      profileId,
      status: "needs_human",
      reason: "active_challenge_or_captcha",
      closedSpace,
    };
  }

  await driver.submitRegistrationForm({
    email,
    password: accountSpec.password,
    inviteCode: accountSpec.inviteCode || "",
    controlRefs,
  });
  const postSnap = await driver.observeRegisterPage();
  const closedSpace = await driver.closeAndRelease();

  const receipt = {
    schema: "nnanything.app.xingchi-register.v1",
    email,
    profileId,
    status: postSnap.onDashboard ? "registered" : "unverified",
    ...(inferredAction ? { inferredAction } : {}),
    closedSpace,
  };

  if (options.outputJsonPath) {
    receipt.outputJsonPath = await writeStageJson(options.outputJsonPath, receipt);
  }
  return receipt;
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--email" && argv[i + 1]) out.email = argv[++i];
    else if (argv[i] === "--profile" && argv[i + 1]) out.profileId = argv[++i];
    else if (argv[i] === "--invite" && argv[i + 1]) out.inviteCode = argv[++i];
    else if (argv[i] === "--name-pool" && argv[i + 1]) out.namePoolPath = resolve(argv[++i]);
    else if (argv[i] === "--credentials" && argv[i + 1]) out.credentialsPath = resolve(argv[++i]);
    else if (argv[i] === "--out" && argv[i + 1]) out.outputJsonPath = resolve(argv[++i]);
    else if (argv[i] === "--model-dir" && argv[i + 1]) out.modelDir = resolve(argv[++i]);
    else if (argv[i] === "--infer-url" && argv[i + 1]) out.inferUrl = argv[++i];
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2));
  const bookPath = args.credentialsPath || args.namePoolPath;
  const book = bookPath ? await loadCredentialBook(bookPath) : null;
  const bookEntry = args.email && book ? book.get(args.email) : null;
  const password = process.env.XINGCHI_PASSWORD || (args.email && book ? book.getPassword(args.email) : "");
  const effectiveProfileId = args.profileId || bookEntry?.profileId || args.email;
  const effectiveInvite = args.inviteCode || bookEntry?.inviteCode || "";
  if (!args.email || !password) {
    console.error("Usage: XINGCHI_PASSWORD=... node application/xingchi-app/register-app.mjs --email <email> [--name-pool <0600.json> | --credentials <0600.json>] [--profile <id>] [--invite <code>] [--out <file.json>] [--model-dir <dir> | --infer-url <url>]");
    process.exit(1);
  }
  const inferTarget = args.inferUrl || args.modelDir || process.env.NN_MODEL_DIR || DEFAULT_MODEL_DIR;
  const inferClient = await openAppInferClient(inferTarget);

  try {
    await runWithEgoBrowser(fileURLToPath(import.meta.url), process.argv.slice(2), async ({ taskSpace }) => {
      const profileId = effectiveProfileId;
      const task = await taskSpace(args.email, { profileId });
      const page = await task.newPage();

      async function fillInputByRef(ref, value) {
        if (!ref || !value) return;
        const idx = Number(ref.replace(/^el-/, ""));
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

      async function clickByRef(ref) {
        if (!ref) return;
        const idx = Number(ref.replace(/^el-/, ""));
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
      }

      const receipt = await runXingchiRegister(
        { email: args.email, profileId, password, inviteCode: effectiveInvite },
        {
          async goto(url) {
            await page.goto(url, { waitUntil: "domcontentloaded" });
            await new Promise((r) => setTimeout(r, 2000));
          },
          async observeRegisterPage() {
            return page.evaluate(() => {
              const txt = (document.body?.innerText || "").slice(0, 3000);
              const cfFrame = document.querySelector("iframe[src*='challenges.cloudflare.com'], [class*='cf-turnstile']");
              const hasActiveChallenge = /Verify you are human|请完成安全验证|Just a moment\.\.\./i.test(txt.slice(0, 800))
                || Boolean(cfFrame && cfFrame.getBoundingClientRect().height > 0);
              const onDashboard = !hasActiveChallenge
                && /\/dashboard|Dashboard|控制台|Check in|签到/i.test(location.href + " " + txt.slice(0, 800))
                && !/\/register/i.test(location.href);
              const els = Array.from(document.querySelectorAll("input, button, a, [role='button']"));
              const controls = els.map((el, i) => {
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
                return {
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
                  hasCheckinCue: /Check in|立即签到|每日签到/i.test(label),
                  hasDismissCue: /关闭|我知道了|Close|×/i.test(label),
                };
              });
              return { hasActiveChallenge, onDashboard, controls };
            });
          },
          clickControl: clickByRef,
          async fillRegistrationFields({ email: em, password: pw, inviteCode, controlRefs }) {
            if (!controlRefs) return;
            await fillInputByRef(controlRefs.accountRef, em);
            for (const pRef of controlRefs.passwordRefs || []) {
              await fillInputByRef(pRef, pw);
            }
            if (inviteCode && controlRefs.codeRef) {
              await fillInputByRef(controlRefs.codeRef, inviteCode);
            }
          },
          async submitRegistrationForm({ email: em, password: pw, inviteCode, controlRefs }) {
            if (!controlRefs) return;
            await this.fillRegistrationFields({ email: em, password: pw, inviteCode, controlRefs });
            await clickByRef(controlRefs.submitRef);
          },
          async closeAndRelease() {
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
        },
        { inferClient, outputJsonPath: args.outputJsonPath },
      );
      console.log(JSON.stringify(receipt, null, 2));
    });
  } finally {
    await inferClient.close();
  }
}
