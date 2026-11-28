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
        const collected = [];
        const seen = new Set();
        let staleRounds = 0;
        let lastAuthorName = "";
        let lastAuthorUrl = "";

        for (let step = 0; step < 45 && collected.length < maxLinks && staleRounds < 4; step += 1) {
          const snap = await page.evaluate(() => {
            const authorName = (
              document.querySelector("[class*='ProfileHeader_name'], [class*='user-name'], h1, [class*='head_name']")?.innerText
              || document.title
              || ""
            ).replace(/\s*-?\s*微博.*$/, "").trim();
            const anchors = Array.from(document.querySelectorAll("a[href]"));
            const batch = [];
            for (const a of anchors) {
              const href = a.href || "";
              if (!href) continue;
              const isPostLink = /https?:\/\/(www\.)?weibo\.com\/\d+\/[A-Za-z0-9]+/i.test(href)
                || /https?:\/\/(www\.)?xiaohongshu\.com\/explore\/[A-Za-z0-9]+/i.test(href);
              if (!isPostLink) continue;
              batch.push({
                href: href.split("#")[0],
                title: (a.innerText || "").replace(/\s+/g, " ").trim().slice(0, 60),
              });
            }
            return { authorName, authorUrl: location.href, batch };
          });
          if (snap.authorName) lastAuthorName = snap.authorName;
          lastAuthorUrl = snap.authorUrl;

          let added = 0;
          for (const item of snap.batch) {
            if (seen.has(item.href)) continue;
            seen.add(item.href);
            collected.push({
              href: item.href,
              url: item.href,
              detailUrl: item.href,
              title: item.title,
              author: lastAuthorName,
            });
            added += 1;
            if (collected.length >= maxLinks) break;
          }
          if (collected.length >= maxLinks) break;
          staleRounds = added === 0 ? staleRounds + 1 : 0;
          await page.evaluate(() => window.scrollBy({ top: 1100, behavior: "smooth" }));
          await sleep(1400);
        }

        return { authorName: lastAuthorName, authorUrl: lastAuthorUrl, links: collected };
      },
      async scrollBy(deltaPx, delayMs) {
        await page.evaluate((d) => window.scrollBy({ top: d, behavior: "smooth" }), deltaPx || 700);
        await sleep(delayMs || 800);
      },
      async observeDetailPage() {
        return await page.evaluate(() => {
          const vh = window.innerHeight || 800;
          const scrollY = window.scrollY || 0;
          const scrollHeight = document.documentElement.scrollHeight || document.body.scrollHeight || vh;
          const bodyText = (document.body?.innerText || "").slice(0, 6000);
          const title = (document.querySelector("h1, h2, .QuestionHeader-title, .title")?.innerText || document.title || "").trim();
          const postAuthor = (document.querySelector(".AuthorInfo-name, main header a[href*='/u/'], main header [class*='_name_'], [class*='_name_'], .name, [class*='author'] a, [class*='username']")?.innerText || "").trim();
          const mainBodyEl = document.querySelector("[class*='detail_wbtext'], [class*='_wbtext_'], .wbpro-feed-content, .RichContent-inner, [class*='note-content'], #detail-desc, article, main");
          const mainBodyText = (mainBodyEl?.innerText || bodyText).trim().slice(0, 1500);
          const images = Array.from(document.querySelectorAll(".wbpro-feed-content img, .RichContent-inner img, [class*='note-slider'] img, [class*='woo-picture'] img, article img"))
            .filter((img) => {
              if (img.closest("nav, header, footer, aside, [class*='recommend'], [class*='Recommend'], [class*='comment'], [class*='Comment'], [class*='avatar']")) return false;
              const r = img.getBoundingClientRect();
              return (img.naturalWidth >= 120 || r.width >= 80) && (img.naturalHeight >= 120 || r.height >= 80);
            })
            .map((img) => img.currentSrc || img.src || "")
            .filter((src) => src.startsWith("http") && !/(avatar|icon|logo|emoji|face|qrcode|banner)/i.test(src));
          const videos = Array.from(document.querySelectorAll("video, video source"))
            .map((v) => v.currentSrc || v.src || "")
            .filter((src) => src.startsWith("http"));

          const commentScope = document.querySelector("[class*='comment'], [class*='Comment'], #comment, .Comments-container, .wbpro-list");
          const commentScopeTop = commentScope ? commentScope.getBoundingClientRect().top + scrollY : vh * 0.4;
          const contentBlockCandidates = [];
          const blockEls = Array.from(document.querySelectorAll("h1, h2, [class*='detail_wbtext'], [class*='_wbtext_'], .wbpro-feed-content, .RichContent-inner, [class*='note-content'], #detail-desc, main header a[href*='/u/'], main header [class*='name'], [class*='_name_'], [class*='author'] a, [class*='username'], article p"));
          for (let i = 0; i < blockEls.length && contentBlockCandidates.length < 30; i += 1) {
            const el = blockEls[i];
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            const txt = (el.innerText || "").replace(/\s+/g, " ").trim();
            if (!txt || txt.length > 1500) continue;
            const inPageChrome = !!el.closest("nav, footer, aside, [role='navigation'], [role='banner'], [class*='nav'], [class*='Bar'], [class*='bar']")
              || (!!el.closest("header") && !el.closest("main, article"));
            const inComm = !!el.closest("[class*='comment'], [class*='Comment'], #comment, .wbpro-list, [class*='recommend'], [class*='Recommend']");
            const isHeading = /^H[1-3]$/.test(el.tagName) || /title/i.test(el.className || "");
            const isAuthorNode = !!el.closest("[class*='author'], .name, [class*='username'], [class*='_nick_']") || /_name_|author|username/i.test(el.className || "") || (!!el.closest("main header, article header") && el.tagName === "A" && /\/u\/\d+/.test(el.getAttribute("href") || ""));
            const isBodyNode = /detail_wbtext|wbpro-feed-content|RichContent-inner|note-content|detail-desc/i.test(el.className || el.id || "") || el.tagName === "P";
            const hasChrome = /^(返回|关注|公开|搜索结果|内容声明|转发|评论|赞)$/.test(txt) || /访问量/.test(txt.slice(0, 30));
            contentBlockCandidates.push({
              blockRef: "cb-" + i,
              text: txt,
              foregroundVisible: true,
              inMainContentRegion: !inPageChrome && !inComm,
              inNavOrHeaderOrChrome: inPageChrome || hasChrome,
              inCommentOrRecommend: inComm,
              isHeadingOrTitleTag: isHeading,
              isAuthorLinkOrNameNode: isAuthorNode && !inComm,
              isParagraphOrArticleText: isBodyNode && !inComm,
              beforeCommentRegion: (r.top + scrollY) < commentScopeTop,
              textLenBand: txt.length < 15 ? 0 : txt.length < 60 ? 1 : 2,
              hasChromeControlWords: hasChrome,
            });
          }

          const rawItems = Array.from(document.querySelectorAll("[class*='comment-item'], [class*='CommentItem'], [class*='comment_item'], [class*='list-item'], [class*='reply-item'], .CommentItemV2, .wbpro-list .item1, [class*='Comments'] [role='listitem'], [class*='Comment'] [data-id], [class*='comment'] [data-id]"));
          const commentCandidates = [];
          let prevLeft = null;
          for (let i = 0; i < rawItems.length; i += 1) {
            const el = rawItems[i];
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            const txt = (el.innerText || "").trim();
            if (txt.length < 2) continue;
            const author = (el.querySelector("[class*='author'], [class*='name'], a[href*='people'], a[href*='user'], a[href*='/u/']")?.innerText || "").trim();
            const isReplySub = !!el.closest("[class*='sub-comment'], [class*='child'], [class*='reply-list'], [class*='Nested']");
            const indented = prevLeft !== null && r.left - prevLeft > 16;
            if (!isReplySub) prevLeft = r.left;
            commentCandidates.push({
              blockRef: "c-" + i,
              commentKey: (author || "anon") + "::" + txt.slice(0, 48),
              author,
              text: txt.slice(0, 240),
              parentKey: null,
              foregroundVisible: true,
              inCommentRegion: !!el.closest("[class*='comment'], [class*='Comment'], #comment") || (r.top + scrollY) >= commentScopeTop,
              afterMainContent: (r.top + scrollY) >= commentScopeTop * 0.8,
              inRepeatedItemList: rawItems.length > 1,
              hasAuthorOrAvatarSibling: Boolean(author || el.querySelector("img")),
              hasTimestampOrLikeSibling: /(\d+分钟前|\d+小时前|今天|昨天|\d{2}-\d{2}|赞|回复)/.test(txt),
              inNavOrRecommendOrAd: !!el.closest("nav, header, footer, [class*='recommend'], [class*='Recommend']"),
              textLenBand: txt.length < 8 ? 0 : txt.length < 60 ? 1 : 2,
              indentDepthBand: isReplySub || indented ? 1 : 0,
              roleFeatures: {
                nestingDepthBand: isReplySub || indented ? 1 : 0,
                indentedFromPrevious: indented,
                insideReplySubContainer: isReplySub,
                hasReplyToTargetCue: /(回复\s*@|回复\s+[^：:\n]+[:：])/.test(txt),
                authorMatchesPostAuthor: Boolean(postAuthor && author && author === postAuthor),
                hasExplicitOpBadge: /(作者|楼主|原PO)/.test(txt.slice(0, 60)),
              },
            });
          }

          const commentControls = [];
          const ctrlEls = Array.from(document.querySelectorAll("button, a, [role='button'], span[class*='more'], div[class*='more'], [class*='show-more']"));
          for (let i = 0; i < ctrlEls.length; i += 1) {
            const el = ctrlEls[i];
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) continue;
            const label = (el.innerText || el.textContent || "").replace(/[\u200b\s]+/g, " ").trim();
            if (!label || label.length > 40) continue;
            const insideComment = !!el.closest("[class*='comment'], [class*='Comment'], #comment, .wbpro-list");
            const hasExpandRepliesCue = /(展开.*回复|查看.*回复|共\d+条回复|展开更多)/.test(label);
            const hasLoadMoreCommentsCue = /(查看更多评论|加载更多评论|更多评论|点击加载|^\d+\s*条评论$|^评论\s*\d+$)/.test(label);
            const hasNextPageCue = /(下一页|next)/i.test(label) && insideComment;
            const isNumericPageLink = /^\d+$/.test(label) && insideComment;
            if (!hasExpandRepliesCue && !hasLoadMoreCommentsCue && !hasNextPageCue && !isNumericPageLink) continue;
            commentControls.push({
              controlRef: "ctrl-" + i,
              label,
              foregroundVisible: true,
              isEnabled: !el.hasAttribute("disabled"),
              insideCommentRegion: insideComment,
              insideSingleCommentThread: !!el.closest("[class*='comment-item'], [class*='CommentItem'], [class*='sub-comment']"),
              hasExpandRepliesCue,
              hasLoadMoreCommentsCue,
              hasNextPageCue,
              isNumericPageLink,
            });
          }

          return {
            url: location.href,
            obstacleDetected: /(扫码登录|请先登录|安全验证|验证码|访问受限)/i.test(bodyText.slice(0, 800)) && mainBodyText.length < 40,
            scrollY,
            viewportHeight: vh,
            scrollHeight,
            hasEndOfCommentsCue: /(没有更多评论|已显示全部|暂无评论|没有更多了|end of comments|no more comments)/i.test(bodyText),
            hasLoadingSpinner: !!document.querySelector("[class*='loading'], [class*='spinner']"),
            mainContent: { title, author: postAuthor, bodyText: mainBodyText, images: Array.from(new Set(images)).slice(0, 12), videos: Array.from(new Set(videos)).slice(0, 6) },
            contentBlockCandidates,
            commentCandidates,
            commentControls,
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
