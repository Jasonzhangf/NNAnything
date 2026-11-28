#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runWithEgoBrowser, writeStageJson } from "../sdk/app-runtime.mjs";

const DASHBOARD_URL = "https://xingchiapi.com/console";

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

      if (snap.hasChallengeOrLogin) {
        results.push({
          email,
          profileId,
          status: "needs_human",
          evidence: snap.reason || "login_or_challenge_required",
          closedSpace: false,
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
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.accountsPath) {
    console.error("Usage: node application/xingchi-app/signin-app.mjs --accounts <accounts.json> [--out <dir>]");
    process.exit(1);
  }
  const raw = JSON.parse(await readFile(args.accountsPath, "utf8"));
  const accounts = Array.isArray(raw) ? raw : (raw.accounts || []);

  await runWithEgoBrowser(fileURLToPath(import.meta.url), process.argv.slice(2), async ({ taskSpace, claimTaskSpace }) => {
    const summary = await runXingchiSigninBatch(
      accounts,
      async ({ email, profileId, spaceId }) => {
        const task = spaceId ? await claimTaskSpace(spaceId) : await taskSpace(email, { profileId });
        const page = task.page("signin");
        return {
          async goto(url) {
            await page.goto(url, { waitUntil: "domcontentloaded" });
            await new Promise((r) => setTimeout(r, 1800));
          },
          async observeDashboard() {
            return page.evaluate(() => {
              const txt = (document.body?.innerText || "").slice(0, 4000);
              const hasChallengeOrLogin = /\/login|请登录|Sign in|Verify you are human|CAPTCHA/i.test(location.href + " " + txt.slice(0, 400));
              const claimedToday = /Claimed today|今日已签到/i.test(txt);
              const btns = Array.from(document.querySelectorAll("button, a, [role='button']"));
              let checkinControlRef = null;
              let closeModalRef = null;
              for (let i = 0; i < btns.length; i += 1) {
                const label = (btns[i].innerText || "").trim();
                if (!checkinControlRef && /Check in for 300|立即签到/i.test(label)) checkinControlRef = `btn-${i}`;
                if (!closeModalRef && /关闭|我知道了|Close|×/i.test(label) && btns[i].closest("[role='dialog'], .modal, [class*='modal']")) closeModalRef = `btn-${i}`;
              }
              return {
                hasChallengeOrLogin,
                hasAnnouncementModal: Boolean(closeModalRef),
                closeModalRef,
                claimedToday,
                checkinControlRef,
                evidenceText: txt.replace(/\s+/g, " ").slice(0, 200),
              };
            });
          },
          async clickControl(ref) {
            const idx = Number(ref.replace("btn-", ""));
            const rect = await page.evaluate((i) => {
              const el = document.querySelectorAll("button, a, [role='button']")[i];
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
            for (const tab of await task.tabs()) {
              if ((tab.url || "").includes("xingchiapi.com")) {
                await (await task.adopt(tab.page)).close();
              }
            }
            const fin = await task.finish({ keep: [] });
            return Boolean(fin?.closedSpace);
          },
        };
      },
      { outputDir: args.outputDir },
    );
    console.log(JSON.stringify(summary, null, 2));
  });
}
