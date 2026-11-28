#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { registerAppCleanup, runWithEgoBrowser, writeStageJson } from "../sdk/app-runtime.mjs";
import {
  createEventDrivenApp,
  createSnapshotDiffWatcher,
  createTimeReachedWatcher,
  evaluateWatchers,
} from "../sdk/event-runtime.mjs";
import { openNativeCollectorModelBundle } from "./native-model-bundle.mjs";
import { runDetailStageNode } from "./nodes.mjs";
import { prepareRunDirectory, sanitizeSegment } from "./storage.mjs";

/**
 * Event-driven single-author monitoring cycle:
 * 1) Enter author homepage (by URL or clicking author link on a post)
 * 2) Pull author timeline links and diff against persisted `seenUrls`
 * 3) Fetch full post content + comments for new links via `runDetailStageNode`
 * 4) Persist updated `seenUrls` and return delivery receipt.
 */
export async function runAuthorMonitorCycle(authorSpec, driver, bundle, options = {}) {
  const maxLinks = options.maxLinksPerAuthor ?? 10;
  const seenSet = new Set(Array.isArray(options.seenUrls) ? options.seenUrls : []);
  const pageUrl = authorSpec.authorUrl || authorSpec.postUrl;
  const authorLabel = authorSpec.authorName || sanitizeSegment(pageUrl || "author", "author");
  const runPaths = await prepareRunDirectory(
    options.outputRoot || resolve(process.cwd(), "collector-output"),
    `author-${authorLabel}`,
    pageUrl || "https://weibo.com/",
    options.date ? new Date(options.date) : new Date(),
  );

  let resolvedAuthor = {
    authorName: authorSpec.authorName || "",
    authorUrl: authorSpec.authorUrl || "",
  };
  let timelineLinks = [];
  let newLinks = [];
  let stage2Summary = null;
  let cycleResult = null;

  const app = createEventDrivenApp({
    onStatus: options.onStatus,
    cleanup: options.cleanup,
    operators: [
      {
        id: "resolve-author-home",
        on: "monitor.tick",
        async run() {
          if (authorSpec.authorUrl) {
            const nav = await driver.goto(authorSpec.authorUrl);
            if (!nav?.ok) {
              return {
                status: "stopped",
                detail: nav?.error || "author_navigation_failed",
                output: { status: "navigation_error", error: nav?.error || "navigation_failed" },
              };
            }
          } else if (authorSpec.postUrl && typeof driver.openAuthorFromPost === "function") {
            const opened = await driver.openAuthorFromPost({
              postUrl: authorSpec.postUrl,
              authorName: authorSpec.authorName || "",
            });
            if (!opened?.ok) {
              return {
                status: "stopped",
                detail: opened?.error || "author_entry_not_found",
                output: { status: "author_not_found", error: opened?.error || "author_entry_not_found" },
              };
            }
            if (opened.authorName) resolvedAuthor.authorName = opened.authorName;
            if (opened.authorUrl) resolvedAuthor.authorUrl = opened.authorUrl;
          } else {
            return {
              status: "stopped",
              detail: "missing_author_url_or_post_url",
              output: { status: "invalid_input", error: "missing_author_url_or_post_url" },
            };
          }
          return {
            status: "completed",
            nextEvents: [{ type: "author.home_ready" }],
          };
        },
      },
      {
        id: "pull-author-timeline",
        on: "author.home_ready",
        async run() {
          const snap = await driver.observeAuthorTimeline(maxLinks);
          if (snap?.authorName && !resolvedAuthor.authorName) resolvedAuthor.authorName = snap.authorName;
          if (snap?.authorUrl && !resolvedAuthor.authorUrl) resolvedAuthor.authorUrl = snap.authorUrl;
          timelineLinks = Array.isArray(snap?.links) ? snap.links.slice(0, maxLinks) : [];

          const prevDigest = Array.from(seenSet).sort().join("|");
          const currDigest = timelineLinks.map((l) => l.href || l.url || l.detailUrl).filter(Boolean).sort().join("|");
          await evaluateWatchers(
            [createSnapshotDiffWatcher({ id: "timeline-diff", field: "digest", eventType: "timeline.changed" })],
            { digest: prevDigest },
            { digest: currDigest },
          );

          newLinks = timelineLinks
            .map((l) => {
              const targetUrl = l.href || l.url || l.detailUrl;
              return { ...l, href: targetUrl, url: targetUrl, detailUrl: targetUrl };
            })
            .filter((l) => l.href && !seenSet.has(l.href))
            .map((l, idx) => ({
              ...l,
              rank: idx + 1,
              author: l.author || resolvedAuthor.authorName || "",
            }));

          return {
            status: "completed",
            nextEvents: [{
              type: newLinks.length > 0 ? "author.new_posts_found" : "author.no_new_posts",
            }],
          };
        },
      },
      {
        id: "fetch-new-posts",
        on: "author.new_posts_found",
        async run() {
          const syntheticStage1 = {
            schema: "nnanything.app.stage1-search.v1",
            status: "satisfied",
            runDir: runPaths.runDir,
            links: newLinks,
          };
          stage2Summary = await runDetailStageNode(
            syntheticStage1,
            {
              fetchImages: options.fetchImages !== false,
              fetchVideos: options.fetchVideos === true,
              targetCommentCount: options.targetCommentCount ?? 20,
              maxCommentSteps: options.maxCommentSteps ?? 8,
              maxReplyExpands: options.maxReplyExpands ?? 6,
              pacingConfig: options.pacingConfig,
            },
            driver,
            bundle,
            runPaths,
          );
          for (const link of newLinks) {
            seenSet.add(link.detailUrl);
          }
          return {
            status: "completed",
            nextEvents: [{ type: "author.persist_state" }],
          };
        },
      },
      {
        id: "persist-monitor-state",
        on: ["author.no_new_posts", "author.persist_state"],
        async run() {
          const deliveryPath = join(runPaths.runDir, "author-monitor-delivery.json");
          cycleResult = {
            schema: "nnanything.app.author-monitor.v1",
            authorName: resolvedAuthor.authorName,
            authorUrl: resolvedAuthor.authorUrl,
            checkedAt: new Date().toISOString(),
            timelineCount: timelineLinks.length,
            newPostsCount: newLinks.length,
            seenUrls: Array.from(seenSet),
            posts: stage2Summary ? stage2Summary.posts : [],
            deliveryJsonPath: deliveryPath,
          };
          await writeStageJson(deliveryPath, cycleResult);
          return { status: "stopped", detail: `new_posts=${newLinks.length}` };
        },
      },
    ],
  });

  const runOutcome = await app.run([{ type: "monitor.tick", source: "author-monitor" }]);
  if (!cycleResult) {
    const firstStop = Object.values(runOutcome.outputs || {})[0] || { status: "stopped" };
    cycleResult = {
      schema: "nnanything.app.author-monitor.v1",
      authorName: resolvedAuthor.authorName,
      authorUrl: resolvedAuthor.authorUrl,
      checkedAt: new Date().toISOString(),
      status: firstStop.status || "error",
      error: firstStop.error || null,
      timelineCount: 0,
      newPostsCount: 0,
      seenUrls: Array.from(seenSet),
      posts: [],
    };
  }
  return cycleResult;
}

/**
 * Runs periodic watchlist checks over multiple authors, persisting seen URLs
 * in `stateFilePath` so only newly published posts are fetched on each cycle.
 */
export async function runAuthorWatchlistLoop(watchlist, driver, bundle, options = {}) {
  const authors = Array.isArray(watchlist?.authors) ? watchlist.authors : [];
  const statePath = options.stateFilePath ? resolve(options.stateFilePath) : null;
  let state = { seenByAuthor: {} };
  if (statePath) {
    try {
      state = JSON.parse(await readFile(statePath, "utf8"));
    } catch {
      state = { seenByAuthor: {} };
    }
  }
  if (!state.seenByAuthor || typeof state.seenByAuthor !== "object") {
    state.seenByAuthor = {};
  }

  const maxCycles = Number.isInteger(options.maxCycles) && options.maxCycles > 0 ? options.maxCycles : 1;
  const intervalMs = Number.isFinite(options.intervalMs) ? options.intervalMs : (watchlist?.intervalMs ?? 300000);
  const cycles = [];

  for (let c = 0; c < maxCycles; c += 1) {
    if (c > 0 && intervalMs > 0) {
      const targetAtMs = Date.now() + intervalMs;
      const timerWatcher = createTimeReachedWatcher({
        id: `watchlist-cycle-${c}`,
        targetAtMs,
        eventType: "watchlist.interval_reached",
      });
      await new Promise((r) => setTimeout(r, intervalMs));
      await evaluateWatchers([timerWatcher], null, null, { nowMs: Date.now() });
    }

    const authorReports = [];
    for (const author of authors) {
      const key = author.authorUrl || author.postUrl || author.authorName;
      const prevSeen = state.seenByAuthor[key] || [];
      const report = await runAuthorMonitorCycle(author, driver, bundle, {
        outputRoot: options.outputRoot || watchlist?.outputRoot,
        maxLinksPerAuthor: options.maxLinksPerAuthor ?? watchlist?.maxLinksPerAuthor ?? 10,
        targetCommentCount: options.targetCommentCount ?? watchlist?.targetCommentCount ?? 20,
        fetchImages: options.fetchImages ?? watchlist?.fetchImages ?? true,
        fetchVideos: options.fetchVideos ?? watchlist?.fetchVideos ?? false,
        seenUrls: prevSeen,
        onStatus: options.onStatus,
      });
      state.seenByAuthor[key] = report.seenUrls;
      authorReports.push(report);
    }

    if (statePath) {
      await writeStageJson(statePath, state);
    }
    cycles.push({ cycle: c + 1, checkedAt: new Date().toISOString(), authors: authorReports });
  }

  return {
    schema: "nnanything.app.author-watchlist-run.v1",
    totalCycles: cycles.length,
    stateFilePath: statePath,
    cycles,
  };
}

function parseCliArgs(argv) {
  const out = { maxCycles: 1, maxLinksPerAuthor: 10, targetCommentCount: 15, fetchImages: true, fetchVideos: false };
  for (let i = 0; i < argv.length; i += 1) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === "--watchlist" && v) { out.watchlistPath = resolve(v); i += 1; }
    else if (k === "--author-url" && v) { out.authorUrl = v; i += 1; }
    else if (k === "--post-url" && v) { out.postUrl = v; i += 1; }
    else if (k === "--author-name" && v) { out.authorName = v; i += 1; }
    else if (k === "--state" && v) { out.stateFilePath = resolve(v); i += 1; }
    else if (k === "--out" && v) { out.outputRoot = resolve(v); i += 1; }
    else if (k === "--model-dir" && v) { out.modelDir = resolve(v); i += 1; }
    else if (k === "--infer-url" && v) { out.inferUrl = v; i += 1; }
    else if (k === "--cycles" && v) { out.maxCycles = Number(v); i += 1; }
    else if (k === "--interval-ms" && v) { out.intervalMs = Number(v); i += 1; }
    else if (k === "--count" && v) { out.maxLinksPerAuthor = Number(v); i += 1; }
    else if (k === "--comment-count" && v) { out.targetCommentCount = Number(v); i += 1; }
    else if (k === "--fetch-images" && v) { out.fetchImages = v === "true" || v === "1"; i += 1; }
    else if (k === "--fetch-videos" && v) { out.fetchVideos = v === "true" || v === "1"; i += 1; }
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseCliArgs(process.argv.slice(2));
  const inferTarget = args.inferUrl || args.modelDir || process.env.NN_MODEL_DIR || "/Volumes/extension/playground/nnanything-runs/browser-training-20261127/release-models-bin";
  const watchlist = args.watchlistPath
    ? JSON.parse(await readFile(args.watchlistPath, "utf8"))
    : {
        authors: (args.authorUrl || args.postUrl)
          ? [{ authorName: args.authorName || "", authorUrl: args.authorUrl || "", postUrl: args.postUrl || "" }]
          : [],
      };
  if (!watchlist.authors || watchlist.authors.length === 0) {
    console.error("Usage: node application/browser-collector/author-monitor.mjs (--watchlist <file.json> | --author-url <url> | --post-url <url> [--author-name <name>]) [--state <state.json>] [--out <dir>] [--cycles <n>] [--interval-ms <ms>]");
    process.exit(1);
  }

  await runWithEgoBrowser(fileURLToPath(import.meta.url), process.argv.slice(2), async ({ taskSpace }) => {
    const bundle = await openNativeCollectorModelBundle(inferTarget);
    const unregisterBundle = registerAppCleanup(() => bundle.close());
    const task = await taskSpace(`author-monitor-${Date.now()}`, { profileId: watchlist.profileId ?? "Default" });
    const page = await task.newPage();
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const { sampleHumanPacingStep, sampleJitteredPointerPath } = await import("../../dist/training.js");
    let cursorPos = { x: 400, y: 300 };

    const driver = {
      async goto(url) {
        try {
          await page.goto(url, { waitUntil: "domcontentloaded" });
          await sleep(2400);
          return { ok: true, url: await page.evaluate(() => location.href) };
        } catch (err) {
          return { ok: false, url, error: err?.message ?? String(err) };
        }
      },
      async openAuthorFromPost({ postUrl, authorName }) {
        const nav = await this.goto(postUrl);
        if (!nav.ok) return { ok: false, error: nav.error };
        const found = await page.evaluate((targetName) => {
          const candidates = Array.from(document.querySelectorAll("a[href*='/u/'], a[href*='/user/profile/'], [class*='head_name'] a, [class*='author'] a, [class*='name'] a"));
          for (const el of candidates) {
            const text = (el.innerText || "").replace(/\s+/g, " ").trim();
            const href = el.getAttribute("href") || "";
            if (!href) continue;
            if (!targetName || text.includes(targetName)) {
              const abs = new URL(href, location.href).href;
              return { ok: true, authorName: text || targetName, authorUrl: abs };
            }
          }
          return { ok: false, error: "author_link_not_found" };
        }, authorName || "");
        if (!found.ok) return found;
        const navAuthor = await this.goto(found.authorUrl);
        if (!navAuthor.ok) return { ok: false, error: navAuthor.error };
        return { ok: true, authorName: found.authorName, authorUrl: navAuthor.url };
      },
      async observeAuthorTimeline(maxLinks) {
        return page.evaluate((limit) => {
          const authorName = (document.querySelector("[class*='ProfileHeader_name'], [class*='user-name'], h1, [class*='head_name']")?.innerText || document.title || "").trim();
          const links = [];
          const seen = new Set();
          const anchors = Array.from(document.querySelectorAll("a[href]"));
          for (const a of anchors) {
            const href = a.href || "";
            if (!href) continue;
            const isPostLink = /https?:\/\/(www\.)?weibo\.com\/\d+\/[A-Za-z0-9]+/i.test(href)
              || /https?:\/\/(www\.)?xiaohongshu\.com\/explore\/[A-Za-z0-9]+/i.test(href);
            if (!isPostLink || seen.has(href)) continue;
            seen.add(href);
            links.push({
              href,
              url: href,
              detailUrl: href,
              title: (a.innerText || "").replace(/\s+/g, " ").trim().slice(0, 60),
              author: authorName,
            });
            if (links.length >= limit) break;
          }
          return { authorName, authorUrl: location.href, links };
        }, maxLinks);
      },
      async scrollBy(stepPx, pacing) {
        await page.evaluate((dy) => window.scrollBy(0, dy), stepPx || 700);
        await sleep(sampleHumanPacingStep(pacing).scrollDelayMs);
      },
      async observeDetailPage() {
        return page.evaluate(() => {
          const vh = window.innerHeight || 800;
          const scrollHeight = document.documentElement.scrollHeight || document.body.scrollHeight || vh;
          const bodyText = (document.body?.innerText || "").slice(0, 8000);
          const title = (document.querySelector("h1, [class*='title']")?.innerText || document.title || "").trim();
          const postAuthor = (document.querySelector("[class*='head_name'], [class*='author'], [class*='username']")?.innerText || "").trim();
          const imgs = Array.from(document.querySelectorAll("img[src]")).map((i) => i.src).filter((s) => /^https?:/i.test(s));
          return {
            url: location.href,
            title,
            obstacleDetected: /Verify you are human|请先登录|扫码登录/i.test(bodyText.slice(0, 400)),
            atBottom: (window.scrollY || 0) + vh >= scrollHeight - 60,
            viewportHeight: vh,
            scrollHeight,
            hasEndOfCommentsCue: /(没有更多评论|已显示全部|暂无评论|没有更多了)/i.test(bodyText),
            hasLoadingSpinner: false,
            mainContent: { title, author: postAuthor, bodyText: bodyText.slice(0, 2000), images: Array.from(new Set(imgs)).slice(0, 8), videos: [] },
            contentBlockCandidates: [],
            commentCandidates: [],
            commentControls: [],
          };
        });
      },
      async clickDetailControl(controlRef, pacing) {
        const idx = Number(controlRef.replace("ctrl-", ""));
        const rect = await page.evaluate((i) => {
          const els = Array.from(document.querySelectorAll("button, a, [role='button'], span[class*='more'], div[class*='more']"));
          const el = els[i];
          if (!el) return null;
          el.scrollIntoView({ block: "center", behavior: "instant" });
          const r = el.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        }, idx);
        if (!rect) return false;
        const path = sampleJitteredPointerPath(cursorPos, rect, pacing);
        for (const pt of path) {
          await page.mouse.move(pt.x, pt.y);
          await sleep(25);
        }
        cursorPos = rect;
        await page.mouse.click(rect.x, rect.y);
        await sleep(sampleHumanPacingStep(pacing).paginationDelayMs);
        return true;
      },
    };

    try {
      const output = await runAuthorWatchlistLoop(watchlist, driver, bundle, {
        outputRoot: args.outputRoot || resolve(process.cwd(), "collector-output"),
        stateFilePath: args.stateFilePath,
        maxCycles: args.maxCycles,
        intervalMs: args.intervalMs,
        maxLinksPerAuthor: args.maxLinksPerAuthor,
        targetCommentCount: args.targetCommentCount,
        fetchImages: args.fetchImages,
        fetchVideos: args.fetchVideos,
      });
      console.log(JSON.stringify(output, null, 2));
    } finally {
      unregisterBundle();
      bundle.close();
      await task.finish({ keep: [] }).catch(() => {});
    }
  });
}
