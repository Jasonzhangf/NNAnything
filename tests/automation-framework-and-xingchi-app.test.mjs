import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCredentialBook, openAppInferClient, registerAppCleanup } from "../application/sdk/app-runtime.mjs";
import { runAuthorWatchlistLoop } from "../application/browser-collector/author-monitor.mjs";
import { openNativeCollectorModelBundle } from "../application/browser-collector/native-model-bundle.mjs";
import {
  createControlReadyWatcher,
  createEventDrivenApp,
  createSnapshotDiffWatcher,
  createTextMatchWatcher,
  createTimeReachedWatcher,
  evaluateWatchers,
} from "../application/sdk/event-runtime.mjs";
import { runXingchiSigninBatch } from "../application/xingchi-app/signin-app.mjs";
import { runXingchiRegister } from "../application/xingchi-app/register-app.mjs";

const RELEASE_BIN_DIR = "/Volumes/extension/playground/nnanything-runs/browser-training-20261127/release-models-bin";

test("application/sdk openAppInferClient connects to Rust nn-infer REST and decides", async () => {
  const client = await openAppInferClient(RELEASE_BIN_DIR);
  try {
    const health = await client.health();
    assert.equal(health.status, "ok");
    const dec = await client.decide("l2-count-sat-r2", {
      state: {
        collectedRatio: 1,
        countMeetsOrExceedsTarget: true,
        validResultScoreMean: 0.9,
        bottomSemanticSignal: 0.8,
        nextControlSignal: 0.9,
        noNewUniqueItems: false,
        obstacleDetected: false,
      },
    });
    assert.equal(dec.state, "satisfied");
  } finally {
    client.close();
  }
});

test("xingchi-app handles multi-profile signin, challenge pause, and secret-free register JSON", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "xingchi-app-test-"));
  try {
    const accounts = [
      { email: "a@agent-pi.com", profileId: "p-a" },
      { email: "b@agent-pi.com", profileId: "p-b" },
      { email: "c@agent-pi.com", profileId: "p-c" },
    ];

    const summary = await runXingchiSigninBatch(
      accounts,
      async ({ email }) => {
        let claimed = email === "b@agent-pi.com";
        let modalOpen = email === "a@agent-pi.com";
        return {
          async goto() {},
          async observeDashboard() {
            if (email === "c@agent-pi.com") {
              return { hasChallengeOrLogin: true, reason: "captcha_required" };
            }
            return {
              hasChallengeOrLogin: false,
              hasAnnouncementModal: modalOpen,
              closeModalRef: modalOpen ? "close-1" : null,
              claimedToday: claimed,
              checkinControlRef: claimed ? null : "checkin-1",
              evidenceText: claimed ? "Claimed today" : "Check in for 300",
            };
          },
          async clickControl(ref) {
            if (ref === "close-1") modalOpen = false;
            if (ref === "checkin-1") claimed = true;
          },
          async closeAndRelease() {
            return true;
          },
        };
      },
      { date: "2026-11-28", outputDir: outDir },
    );

    assert.equal(summary.totalAccounts, 3);
    assert.equal(summary.claimed, 1);
    assert.equal(summary.alreadyClaimed, 1);
    assert.equal(summary.needsHuman, 1);
    assert.equal(summary.errors, 0);

    const saved = JSON.parse(await readFile(summary.outputJsonPath, "utf8"));
    assert.equal(saved.results[0].closedSpace, true);
    assert.equal(saved.results[2].status, "needs_human");

    // Register: active challenge -> needs_human without bypass; clear -> registered without password leak
    const regBlocked = await runXingchiRegister(
      { email: "new@agent-pi.com", profileId: "p-new", password: "super-secret-password" },
      {
        goto: async () => {},
        observeRegisterPage: async () => ({ hasActiveChallenge: true, onDashboard: false }),
        submitRegistrationForm: async () => { throw new Error("must not submit during challenge"); },
        closeAndRelease: async () => false,
      },
    );
    assert.equal(regBlocked.status, "needs_human");
    assert.equal(JSON.stringify(regBlocked).includes("super-secret-password"), false);

    const regOk = await runXingchiRegister(
      { email: "new@agent-pi.com", profileId: "p-new", password: "super-secret-password" },
      {
        goto: async () => {},
        observeRegisterPage: async () => ({ hasActiveChallenge: false, onDashboard: true }),
        submitRegistrationForm: async () => {},
        closeAndRelease: async () => true,
      },
      { outputJsonPath: join(outDir, "reg.json") },
    );
    assert.equal(regOk.status, "registered");
    assert.equal(regOk.closedSpace, true);
    const regRaw = await readFile(regOk.outputJsonPath, "utf8");
    assert.equal(regRaw.includes("super-secret-password"), false);
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});

test("l2-auth-control + l2-auth-action via nn-infer REST drive runXingchiSigninBatch", async () => {
  const client = await openAppInferClient(RELEASE_BIN_DIR);
  try {
    const ctrlRes = await client.decide("l2-auth-control", {
      controls: [
        { controlRef: "acct", foregroundVisible: true, isInputElement: true, isPasswordType: false, isButtonOrSubmit: false, insideDialogOrModal: false, hasAccountOrEmailOrPhoneCue: true, hasPasswordCue: false, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: false, hasCheckinCue: false, hasDismissCue: false },
        { controlRef: "pass", foregroundVisible: true, isInputElement: true, isPasswordType: true, isButtonOrSubmit: false, insideDialogOrModal: false, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: true, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: false, hasCheckinCue: false, hasDismissCue: false },
        { controlRef: "code", foregroundVisible: true, isInputElement: true, isPasswordType: false, isButtonOrSubmit: false, insideDialogOrModal: true, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: false, hasVerifyCodeCue: true, hasSendCodeCue: false, hasLoginOrRegisterCue: false, hasCheckinCue: false, hasDismissCue: false },
        { controlRef: "send", foregroundVisible: true, isInputElement: false, isPasswordType: false, isButtonOrSubmit: true, insideDialogOrModal: true, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: false, hasVerifyCodeCue: false, hasSendCodeCue: true, hasLoginOrRegisterCue: false, hasCheckinCue: false, hasDismissCue: false },
        { controlRef: "submit", foregroundVisible: true, isInputElement: false, isPasswordType: false, isButtonOrSubmit: true, insideDialogOrModal: true, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: false, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: true, hasCheckinCue: false, hasDismissCue: false },
        { controlRef: "checkin", foregroundVisible: true, isInputElement: false, isPasswordType: false, isButtonOrSubmit: true, insideDialogOrModal: false, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: false, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: false, hasCheckinCue: true, hasDismissCue: false },
        { controlRef: "dismiss", foregroundVisible: true, isInputElement: false, isPasswordType: false, isButtonOrSubmit: true, insideDialogOrModal: true, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: false, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: false, hasCheckinCue: false, hasDismissCue: true },
        { controlRef: "nav", foregroundVisible: true, isInputElement: false, isPasswordType: false, isButtonOrSubmit: true, insideDialogOrModal: false, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: false, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: false, hasCheckinCue: false, hasDismissCue: false },
      ],
    });
    const byRef = Object.fromEntries(ctrlRes.controls.map((c) => [c.controlRef, c.kind]));
    assert.equal(byRef.acct, "account_input");
    assert.equal(byRef.pass, "password_input");
    assert.equal(byRef.code, "code_input");
    assert.equal(byRef.send, "send_code_button");
    assert.equal(byRef.submit, "submit_auth_button");
    assert.equal(byRef.checkin, "checkin_button");
    assert.equal(byRef.dismiss, "dismiss_modal_button");
    assert.equal(byRef.nav, "non_auth_control");

    const qrAct = await client.decide("l2-auth-action", {
      state: { hasActiveChallengeOrQr: true, hasAnnouncementModal: false, onAuthenticatedDashboard: false, claimedToday: false, hasCheckinControl: false, hasAuthFormControls: false },
    });
    assert.equal(qrAct.action, "pause_needs_human");

    const formWithChallengeAct = await client.decide("l2-auth-action", {
      state: { hasActiveChallengeOrQr: true, hasAnnouncementModal: false, onAuthenticatedDashboard: false, claimedToday: false, hasCheckinControl: false, hasAuthFormControls: true },
    });
    assert.equal(formWithChallengeAct.action, "fill_credentials_and_submit");

    const fillAct = await client.decide("l2-auth-action", {
      state: { hasActiveChallengeOrQr: false, hasAnnouncementModal: false, onAuthenticatedDashboard: false, claimedToday: false, hasCheckinControl: false, hasAuthFormControls: true },
    });
    assert.equal(fillAct.action, "fill_credentials_and_submit");

    // Drive runXingchiSigninBatch with inferClient
    const modalBtn = { controlRef: "el-modal", foregroundVisible: true, isInputElement: false, isPasswordType: false, isButtonOrSubmit: true, insideDialogOrModal: true, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: false, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: false, hasCheckinCue: false, hasDismissCue: true };
    const checkinBtn = { controlRef: "el-checkin", foregroundVisible: true, isInputElement: false, isPasswordType: false, isButtonOrSubmit: true, insideDialogOrModal: false, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: false, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: false, hasCheckinCue: true, hasDismissCue: false };
    const states = new Map([
      ["p1", { step: 0 }],
      ["p2", { step: 0 }],
      ["p3", { step: 0 }],
    ]);
    const summary = await runXingchiSigninBatch(
      [
        { email: "a1@example.com", profileId: "p1" },
        { email: "a2@example.com", profileId: "p2" },
        { email: "a3@example.com", profileId: "p3" },
      ],
      async ({ profileId }) => {
        const st = states.get(profileId);
        return {
          goto: async () => {},
          observeDashboard: async () => {
            if (profileId === "p1") {
              if (st.step === 0) return { hasChallengeOrLogin: false, onAuthenticatedDashboard: true, claimedToday: false, controls: [modalBtn, checkinBtn], evidenceText: "modal" };
              if (st.step === 1) return { hasChallengeOrLogin: false, onAuthenticatedDashboard: true, claimedToday: false, controls: [checkinBtn], evidenceText: "ready" };
              return { hasChallengeOrLogin: false, onAuthenticatedDashboard: true, claimedToday: true, controls: [], evidenceText: "Claimed today" };
            }
            if (profileId === "p2") {
              return { hasChallengeOrLogin: false, onAuthenticatedDashboard: true, claimedToday: true, controls: [], evidenceText: "Claimed today" };
            }
            return { hasChallengeOrLogin: true, onAuthenticatedDashboard: false, claimedToday: false, controls: [], evidenceText: "QR" };
          },
          clickControl: async (ref) => {
            if (ref === "el-modal" && st.step === 0) st.step = 1;
            else if (ref === "el-checkin" && st.step === 1) st.step = 2;
          },
          closeAndRelease: async () => true,
        };
      },
      { inferClient: client, date: "2026-11-28" },
    );
    assert.equal(summary.claimed, 1);
    assert.equal(summary.alreadyClaimed, 1);
    assert.equal(summary.needsHuman, 1);
    assert.equal(summary.results[0].inferredAction, "click_checkin");
    assert.equal(summary.results[1].inferredAction, "stop_already_done");
    assert.equal(summary.results[2].inferredAction, "pause_needs_human");

    // Drive runXingchiRegister with inferClient (modal dismiss -> fill form -> registered, no password leak)
    const acctInput = { controlRef: "el-acct", foregroundVisible: true, isInputElement: true, isPasswordType: false, isButtonOrSubmit: false, insideDialogOrModal: false, hasAccountOrEmailOrPhoneCue: true, hasPasswordCue: false, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: false, hasCheckinCue: false, hasDismissCue: false };
    const passInput = { controlRef: "el-pass", foregroundVisible: true, isInputElement: true, isPasswordType: true, isButtonOrSubmit: false, insideDialogOrModal: false, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: true, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: false, hasCheckinCue: false, hasDismissCue: false };
    const codeInput = { controlRef: "el-code", foregroundVisible: true, isInputElement: true, isPasswordType: false, isButtonOrSubmit: false, insideDialogOrModal: false, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: false, hasVerifyCodeCue: true, hasSendCodeCue: false, hasLoginOrRegisterCue: false, hasCheckinCue: false, hasDismissCue: false };
    const submitBtn = { controlRef: "el-submit", foregroundVisible: true, isInputElement: false, isPasswordType: false, isButtonOrSubmit: true, insideDialogOrModal: false, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: false, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: true, hasCheckinCue: false, hasDismissCue: false };
    let regStep = 0;
    let submittedRefs = null;
    const regInferOk = await runXingchiRegister(
      { email: "new2@agent-pi.com", profileId: "p-new2", password: "another-secret-value", inviteCode: "INV-1" },
      {
        goto: async () => {},
        observeRegisterPage: async () => {
          if (regStep === 0) return { hasActiveChallenge: false, onDashboard: false, controls: [modalBtn, acctInput, passInput, codeInput, submitBtn] };
          if (regStep === 1) return { hasActiveChallenge: false, onDashboard: false, controls: [acctInput, passInput, codeInput, submitBtn] };
          return { hasActiveChallenge: false, onDashboard: true, controls: [] };
        },
        clickControl: async (ref) => {
          if (ref === "el-modal") regStep = 1;
        },
        submitRegistrationForm: async (payload) => {
          submittedRefs = payload.controlRefs;
          regStep = 2;
        },
        closeAndRelease: async () => true,
      },
      { inferClient: client },
    );
    assert.equal(regInferOk.status, "registered");
    assert.equal(regInferOk.inferredAction, "fill_credentials_and_submit");
    assert.equal(submittedRefs.accountRef, "el-acct");
    assert.deepEqual(submittedRefs.passwordRefs, ["el-pass"]);
    assert.equal(submittedRefs.codeRef, "el-code");
    assert.equal(submittedRefs.submitRef, "el-submit");
    assert.equal(JSON.stringify(regInferOk).includes("another-secret-value"), false);

    let filledBeforeChallenge = false;
    const regInferBlocked = await runXingchiRegister(
      { email: "new3@agent-pi.com", profileId: "p-new3", password: "another-secret-value" },
      {
        goto: async () => {},
        observeRegisterPage: async () => ({ hasActiveChallenge: true, onDashboard: false, controls: [acctInput, passInput, submitBtn] }),
        fillRegistrationFields: async () => { filledBeforeChallenge = true; },
        submitRegistrationForm: async () => { throw new Error("must not submit on challenge"); },
        closeAndRelease: async () => true,
      },
      { inferClient: client },
    );
    assert.equal(regInferBlocked.status, "needs_human");
    assert.equal(regInferBlocked.formFilled, true);
    assert.equal(filledBeforeChallenge, true);
    assert.equal(regInferBlocked.inferredAction, "fill_credentials_and_submit");
  } finally {
    await client.close();
  }
});

test("event-runtime drives async operators via comparison watchers and guarantees cleanup", async () => {
  const client = await openAppInferClient(RELEASE_BIN_DIR);
  let cleanupCalled = 0;
  let clickedRef = null;
  const statuses = [];

  try {
    const app = createEventDrivenApp({
      inferClient: client,
      onStatus: (s) => statuses.push(`${s.operatorId}:${s.status}`),
      cleanup: async () => {
        cleanupCalled += 1;
      },
      operators: [
        {
          id: "watch-space",
          on: "space.tick",
          async run(event, ctx) {
            const events = await evaluateWatchers(
              event.payload.watchers,
              event.payload.prevSnap,
              event.payload.currSnap,
              { inferClient: ctx.inferClient, nowMs: event.payload.nowMs },
            );
            return { status: "completed", nextEvents: events };
          },
        },
        {
          id: "click-ready-checkin",
          on: "control.checkin_ready",
          async run(event) {
            clickedRef = event.payload.control.controlRef;
            return { status: "stopped", detail: `clicked ${clickedRef}` };
          },
        },
      ],
    });

    const checkinBtn = {
      controlRef: "el-checkin-ready",
      foregroundVisible: true,
      isInputElement: false,
      isPasswordType: false,
      isButtonOrSubmit: true,
      insideDialogOrModal: false,
      hasAccountOrEmailOrPhoneCue: false,
      hasPasswordCue: false,
      hasVerifyCodeCue: false,
      hasSendCodeCue: false,
      hasLoginOrRegisterCue: false,
      hasCheckinCue: true,
      hasDismissCue: false,
    };

    const watchers = [
      createTextMatchWatcher({ id: "w-text", pattern: /Dashboard/i, eventType: "page.dashboard_matched" }),
      createSnapshotDiffWatcher({ id: "w-diff", field: "evidenceText", eventType: "page.changed" }),
      createTimeReachedWatcher({ id: "w-time", targetAtMs: 1000, eventType: "timer.reached" }),
      createControlReadyWatcher({ id: "w-ctrl", controlKind: "checkin_button", eventType: "control.checkin_ready" }),
    ];

    const result = await app.run([
      {
        type: "space.tick",
        payload: {
          watchers,
          prevSnap: { evidenceText: "Loading...", classifiedControls: [] },
          currSnap: { evidenceText: "Dashboard ready", controls: [checkinBtn] },
          nowMs: 1500,
        },
      },
    ]);

    assert.equal(clickedRef, "el-checkin-ready");
    assert.equal(result.stopped, true);
    assert.equal(cleanupCalled, 1);
    assert.ok(statuses.includes("watch-space:completed"));
    assert.ok(statuses.includes("click-ready-checkin:stopped"));

    // Verify cleanup runs even when an operator throws, and registerAppCleanup unregister works
    let errCleanup = 0;
    const unreg = registerAppCleanup(() => {});
    unreg();
    const failingApp = createEventDrivenApp({
      cleanup: async () => {
        errCleanup += 1;
      },
      operators: [
        {
          id: "boom",
          on: "fail.now",
          async run() {
            throw new Error("boom");
          },
        },
      ],
    });
    await assert.rejects(() => failingApp.run([{ type: "fail.now" }]), /boom/);
    assert.equal(errCleanup, 1);

    // Verify local credentials table [{ email, password }] fills login locally via nn-infer controlRefs and never leaks password
    const loginAcct = { controlRef: "el-login-acct", foregroundVisible: true, isInputElement: true, isPasswordType: false, isButtonOrSubmit: false, insideDialogOrModal: false, hasAccountOrEmailOrPhoneCue: true, hasPasswordCue: false, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: false, hasCheckinCue: false, hasDismissCue: false };
    const loginPass = { controlRef: "el-login-pass", foregroundVisible: true, isInputElement: true, isPasswordType: true, isButtonOrSubmit: false, insideDialogOrModal: false, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: true, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: false, hasCheckinCue: false, hasDismissCue: false };
    const loginSubmit = { controlRef: "el-login-submit", foregroundVisible: true, isInputElement: false, isPasswordType: false, isButtonOrSubmit: true, insideDialogOrModal: false, hasAccountOrEmailOrPhoneCue: false, hasPasswordCue: false, hasVerifyCodeCue: false, hasSendCodeCue: false, hasLoginOrRegisterCue: true, hasCheckinCue: false, hasDismissCue: false };
    let loginStage = 0;
    let filledLogin = null;
    const loginSummary = await runXingchiSigninBatch(
      [{ email: "login@example.com", profileId: "p-login" }],
      async () => ({
        goto: async () => {},
        observeDashboard: async () => {
          if (loginStage === 0) return { hasChallengeOrLogin: false, onAuthenticatedDashboard: false, claimedToday: false, controls: [loginAcct, loginPass, loginSubmit], evidenceText: "Login" };
          if (loginStage === 1) return { hasChallengeOrLogin: false, onAuthenticatedDashboard: true, claimedToday: false, controls: [checkinBtn], evidenceText: "Dashboard" };
          return { hasChallengeOrLogin: false, onAuthenticatedDashboard: true, claimedToday: true, controls: [], evidenceText: "Claimed today" };
        },
        fillAndSubmitLogin: async (payload) => {
          filledLogin = { ...payload };
          loginStage = 1;
        },
        clickControl: async (ref) => {
          if (ref === "el-checkin-ready") loginStage = 2;
        },
        closeAndRelease: async () => true,
      }),
      {
        inferClient: client,
        credentials: [{ email: "login@example.com", password: "local-only-secret" }],
        date: "2026-11-28",
      },
    );
    assert.equal(loginSummary.claimed, 1);
    assert.equal(loginSummary.results[0].closedSpace, true);
    assert.equal(filledLogin.accountRef, "el-login-acct");
    assert.equal(filledLogin.passwordRef, "el-login-pass");
    assert.equal(filledLogin.submitRef, "el-login-submit");
    assert.equal(JSON.stringify(loginSummary).includes("local-only-secret"), false);

    // Also verify name-pool object ({ defaultPassword, accounts: [{ email, workspaceId, profileId }] })
    loginStage = 0;
    const poolSummary = await runXingchiSigninBatch(
      [{ email: "pool1@example.com", profileId: "pool1@example.com", workspaceId: 181 }],
      async () => ({
        goto: async () => {},
        observeDashboard: async () => {
          if (loginStage === 0) return { hasChallengeOrLogin: false, onAuthenticatedDashboard: false, claimedToday: false, controls: [loginAcct, loginPass, loginSubmit], evidenceText: "Login" };
          if (loginStage === 1) return { hasChallengeOrLogin: false, onAuthenticatedDashboard: true, claimedToday: false, controls: [checkinBtn], evidenceText: "Dashboard" };
          return { hasChallengeOrLogin: false, onAuthenticatedDashboard: true, claimedToday: true, controls: [], evidenceText: "Claimed today" };
        },
        fillAndSubmitLogin: async () => { loginStage = 1; },
        clickControl: async () => { loginStage = 2; },
        closeAndRelease: async () => true,
      }),
      {
        inferClient: client,
        namePool: {
          defaultPassword: "pool-shared-secret",
          accounts: [{ email: "pool1@example.com", profileId: "pool1@example.com", workspaceId: 181 }],
        },
        date: "2026-11-28",
      },
    );
    assert.equal(poolSummary.claimed, 1);
    assert.equal(poolSummary.results[0].closedSpace, true);
    assert.equal(JSON.stringify(poolSummary).includes("pool-shared-secret"), false);

    // Verify standard SDK buildCredentialBook redacts passwords in toJSON() and resolves array + name-pool formats
    const stdBook = buildCredentialBook({
      defaultPassword: "book-secret-value",
      accounts: [{ email: "u1@example.com", profileId: "p1", workspaceId: 42 }],
    });
    assert.equal(stdBook.schema, "nnanything.credentials-book.v1");
    assert.equal(stdBook.getPassword("u1@example.com"), "book-secret-value");
    assert.equal(stdBook.get("u1@example.com").spaceId, 42);
    assert.equal(JSON.stringify(stdBook).includes("book-secret-value"), false);
  } finally {
    await client.close();
  }
});

test("author-monitor enters author homepage, pulls timeline, fetches new posts, and deduplicates across cycles", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "nn-author-monitor-"));
  const statePath = join(outDir, "watchlist-state.json");
  const bundle = await openNativeCollectorModelBundle(RELEASE_BIN_DIR);
  const timelinePosts = [
    { detailUrl: "https://weibo.com/6012317601/Post1", title: "First post" },
    { detailUrl: "https://weibo.com/6012317601/Post2", title: "Second post" },
  ];
  let detailVisits = 0;

  try {
    const mockDriver = {
      goto: async (url) => {
        if (url.includes("/Post")) detailVisits += 1;
        return { ok: true, url };
      },
      openAuthorFromPost: async ({ postUrl }) => ({
        ok: true,
        authorName: "AuthorA",
        authorUrl: `https://weibo.com/u/6012317601?from=${encodeURIComponent(postUrl)}`,
      }),
      observeAuthorTimeline: async (limit) => ({
        authorName: "AuthorA",
        authorUrl: "https://weibo.com/u/6012317601",
        links: timelinePosts.slice(0, limit),
      }),
      scrollBy: async () => {},
      observeDetailPage: async () => ({
        url: "https://weibo.com/6012317601/Post1",
        title: "Post Title",
        obstacleDetected: false,
        atBottom: true,
        viewportHeight: 800,
        scrollHeight: 800,
        hasEndOfCommentsCue: true,
        hasLoadingSpinner: false,
        mainContent: { title: "Post Title", author: "AuthorA", bodyText: "Body content here", images: [], videos: [] },
        contentBlockCandidates: [],
        commentCandidates: [
          {
            blockRef: "c-1",
            author: "Commenter1",
            text: "Nice post!",
            foregroundVisible: true,
            nearBottomOfPost: true,
            insideCommentSection: true,
            hasAvatarOrHandle: true,
            hasTimestampOrLocationCue: true,
            hasReplyOrLikeCue: true,
            isNestedReply: false,
          },
        ],
        commentControls: [],
      }),
      clickDetailControl: async () => false,
    };

    const run1 = await runAuthorWatchlistLoop(
      {
        authors: [{ postUrl: "https://weibo.com/6012317601/Seed", authorName: "AuthorA" }],
      },
      mockDriver,
      bundle,
      {
        outputRoot: outDir,
        stateFilePath: statePath,
        maxCycles: 2,
        intervalMs: 0,
        maxLinksPerAuthor: 5,
        targetCommentCount: 5,
        fetchImages: false,
      },
    );

    assert.equal(run1.totalCycles, 2);
    assert.equal(run1.cycles[0].authors[0].newPostsCount, 2);
    assert.equal(run1.cycles[0].authors[0].posts.length, 2);
    assert.equal(run1.cycles[1].authors[0].newPostsCount, 0);
    assert.equal(run1.cycles[1].authors[0].posts.length, 0);
    assert.equal(detailVisits, 2);
  } finally {
    bundle.close();
    await rm(outDir, { recursive: true, force: true });
  }
});
