import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_L2_HUMAN_PACING_CONFIG,
  sampleHumanPacingStep,
} from "../../dist/training.js";
import { createEventDrivenApp } from "../sdk/event-runtime.mjs";
import {
  applyBrowserSearchReceipt,
  createInitialBrowserSearchFsmState,
  evaluateBrowserSearchTransition,
} from "../../dist/filters/browser-search-fsm-op.js";
import {
  applyBrowserDetailReceipt,
  createInitialBrowserDetailFsmState,
  evaluateBrowserDetailTransition,
} from "../../dist/filters/browser-detail-fsm-op.js";
import {
  downloadMediaList,
  prepareRunDirectory,
  sanitizeSegment,
  writeJsonFile,
} from "./storage.mjs";

const SEARCH_MODEL_ACTION_TABLE = Object.freeze({
  stop_satisfied: "STOP_SATISFIED",
  stop_obstacle: "STOP_OBSTACLE",
  seek_next_page: "SEEK_NEXT_PAGE",
  scroll_current_page: "SCROLL_CURRENT_PAGE",
  stop_reached_end: "STOP_REACHED_END",
});

const DETAIL_MODEL_ACTION_TABLE = Object.freeze({
  stop_satisfied: "STOP_SATISFIED",
  stop_obstacle: "STOP_OBSTACLE",
  expand_replies: "EXPAND_REPLIES",
  click_load_more_or_next: "CLICK_LOAD_MORE_OR_NEXT",
  scroll_comments: "SCROLL_COMMENTS",
  stop_reached_end: "STOP_REACHED_END",
});

function isHttpUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Node 1: Search & Result-Link Collection Stage -> writes `stage1-search.json`.
 */
export async function runSearchStageNode(input, driver, bundle, runPaths) {
  const pacing = input.pacingConfig ?? DEFAULT_L2_HUMAN_PACING_CONFIG;
  const maxSteps = input.maxSteps ?? 15;
  const stage1JsonPath = join(runPaths.runDir, "stage1-search.json");
  let fsm = createInitialBrowserSearchFsmState({
    pageUrl: input.pageUrl,
    targetLinkCount: input.targetLinkCount,
    maxSteps,
  });
  const collected = [];

  const finalize = async (status, reason) => {
    const payload = {
      schema: "nnanything.app.stage1-search.v1",
      status,
      runDir: runPaths.runDir,
      stage1JsonPath,
      input: {
        pageUrl: input.pageUrl,
        keyword: input.keyword,
        targetLinkCount: input.targetLinkCount,
      },
      finalUrl: fsm.finalUrl,
      collectedCount: collected.length,
      targetLinkCount: input.targetLinkCount,
      links: collected.map(({ rank, href, text, score }) => ({ rank, href, text, score })),
      progress: {
        stepsVisited: fsm.stepsVisited,
        arrivedNewPageCount: fsm.arrivedNewPageCount,
        canReturnToPreviousPageCount: fsm.canReturnToPreviousPageCount,
      },
      obstacle: status === "blocked_obstacle"
        ? { detected: true, reason: reason ?? fsm.obstacleReason ?? "obstacle_detected" }
        : { detected: false },
      ...(reason ? { reason } : {}),
    };
    await writeJsonFile(stage1JsonPath, payload);
    return payload;
  };

  if (!isHttpUrl(input.pageUrl)) return finalize("navigation_error", "invalid_page_url");
  if (!input.keyword || input.keyword.trim().length === 0) return finalize("unsearchable_page", "empty_keyword");
  if (!Number.isInteger(input.targetLinkCount) || input.targetLinkCount <= 0) return finalize("unsearchable_page", "invalid_target_link_count");

  const navGate = evaluateBrowserSearchTransition(fsm, "NAVIGATE");
  if (!navGate.ok) return finalize("navigation_error", navGate.refusalCode);
  const nav = await driver.goto(input.pageUrl);
  console.error("[Stage 1] goto:", nav.ok, nav.url);
  fsm = applyBrowserSearchReceipt(fsm, { kind: "navigated", ok: nav.ok, url: nav.url || input.pageUrl, error: nav.error });
  if (!nav.ok) return finalize("navigation_error", fsm.reason);

  const entrySnap = await driver.observeSearchPage(input.keyword);
  const visibleInputs = entrySnap.searchInputs.filter((s) => s.foregroundVisible);
  fsm = applyBrowserSearchReceipt(fsm, {
    kind: "entry_observed",
    url: entrySnap.url,
    httpStatus: entrySnap.httpStatus ?? null,
    isErrorPage: Boolean(entrySnap.isErrorPage),
    obstacleDetected: entrySnap.obstacleDetected,
    obstacleReason: entrySnap.obstacleReason,
    hasVisibleSearchInput: visibleInputs.length > 0,
  });

  const submitGate = evaluateBrowserSearchTransition(fsm, "SUBMIT_SEARCH");
  if (!submitGate.ok) {
    return finalize(fsm.obstacleDetected ? "blocked_obstacle" : "unsearchable_page", fsm.reason ?? submitGate.refusalCode);
  }

  const bestInput = [...visibleInputs].sort((a, b) => (b.scoreHint ?? 0) - (a.scoreHint ?? 0))[0];
  const submitRes = await driver.submitSearch(bestInput.inputRef, input.keyword, pacing);
  console.error("[Stage 1] submitSearch:", submitRes.ok);
  fsm = applyBrowserSearchReceipt(fsm, { kind: "search_submitted", ok: submitRes.ok, error: submitRes.error });
  if (!submitRes.ok) return finalize("unsearchable_page", fsm.reason);

  let prevUrl = null;
  let seenRefs = new Set();

  for (let step = 0; step < maxSteps; step += 1) {
    const snap = await driver.observeSearchPage(input.keyword);
    if (snap.obstacleDetected) {
      fsm = applyBrowserSearchReceipt(fsm, {
        kind: "page_collected", url: snap.url, collectedCount: collected.length,
        obstacleDetected: true, obstacleReason: snap.obstacleReason ?? "obstacle_detected_during_collection",
        hasNextPage: false, nextControlRef: null, atBottom: false, heightGrew: false,
        arrivedNewPage: false, canReturnToPreviousPage: false,
      });
      return finalize("blocked_obstacle", fsm.obstacleReason);
    }

    const validLinks = await bundle.selectResultLinks(snap.links, 0.5);
    let addedThisStep = 0;
    for (const cand of validLinks) {
      let isDup = false;
      let candBase = cand.href;
      try {
        const u = new URL(cand.href);
        candBase = `${u.origin}${u.pathname}`;
      } catch {
        // ignore
      }
      for (const prev of collected) {
        let prevBase = prev.href;
        try {
          const pu = new URL(prev.href);
          prevBase = `${pu.origin}${pu.pathname}`;
        } catch {
          // ignore
        }
        const exactHrefMatch = cand.href === prev.href;
        const samePathIgnoringQueryAndHash = candBase === prevBase;
        const sameNormalizedTitleText = cand.text.length > 4 && cand.text === prev.text;
        const sameParentCardOrPost = Boolean(cand.cardId && prev.cardId && cand.cardId === prev.cardId);
        const onlyTrackingParamsDiffer = !exactHrefMatch && samePathIgnoringQueryAndHash;

        if (exactHrefMatch || samePathIgnoringQueryAndHash || (sameNormalizedTitleText && sameParentCardOrPost)) {
          const dj = await bundle.judgeDuplicate({
            exactHrefMatch,
            samePathIgnoringQueryAndHash,
            sameNormalizedTitleText,
            sameParentCardOrPost,
            onlyTrackingParamsDiffer,
          });
          if (dj.isDuplicate) {
            isDup = true;
            break;
          }
        }
      }
      if (!isDup) {
        collected.push({
          rank: collected.length + 1,
          href: cand.href,
          text: cand.text,
          cardId: cand.cardId,
          score: Number(cand.score.toFixed(4)),
        });
        addedThisStep += 1;
        if (collected.length >= input.targetLinkCount) break;
      }
    }

    const pStep = sampleHumanPacingStep(pacing);
    const distToBottom = Math.max(600, snap.scrollHeight - snap.scrollY - snap.viewportHeight + 120);
    await driver.scrollBy(Math.max(500, distToBottom + pStep.scrollJitterPx), pStep.actionDelayMs);

    const postSnap = await driver.observeSearchPage(input.keyword);
    const heightGrew = postSnap.scrollHeight > snap.scrollHeight + 40;

    const bottomEval = await bundle.evaluatePageBottom({
      scrollProgressRatio: Math.min(1, (postSnap.scrollY + postSnap.viewportHeight) / Math.max(1, postSnap.scrollHeight)),
      scrollHeightChangedAfterScroll: heightGrew,
      hasEndOfListCue: postSnap.hasExplicitEndCue,
      hasLoadingSpinner: false,
      nearBottomPaginationVisible: postSnap.paginationCandidates.length > 0,
      newItemsAfterLastScroll: heightGrew || postSnap.links.length > snap.links.length,
    });

    const pagEval = await bundle.evaluatePageProgress(
      postSnap,
      prevUrl ? { url: prevUrl, seenResultHrefs: seenRefs } : undefined,
    );
    fsm = applyBrowserSearchReceipt(fsm, {
      kind: "page_collected",
      url: postSnap.url,
      collectedCount: collected.length,
      obstacleDetected: postSnap.obstacleDetected,
      obstacleReason: postSnap.obstacleReason,
      hasNextPage: pagEval.hasNextPage,
      nextControlRef: pagEval.nextControlRef ?? null,
      atBottom: bottomEval.atBottom,
      heightGrew,
      arrivedNewPage: pagEval.arrivedNewPage,
      canReturnToPreviousPage: pagEval.canReturnToPreviousPage,
    });

    const targetReached = collected.length >= input.targetLinkCount;
    const validScoreMean = validLinks.length > 0
      ? validLinks.reduce((s, x) => s + x.score, 0) / validLinks.length
      : 0;

    const countEval = await bundle.evaluateCountSatisfaction({
      collectedRatio: Math.min(1, collected.length / input.targetLinkCount),
      countMeetsOrExceedsTarget: targetReached,
      validResultScoreMean: validScoreMean,
      bottomSemanticSignal: bottomEval.bottomSignal,
      nextControlSignal: pagEval.hasNextPage ? 0.9 : 0.05,
      noNewUniqueItems: addedThisStep === 0 && !heightGrew,
      obstacleDetected: postSnap.obstacleDetected,
    });

    const actionEval = await bundle.decidePageAction({
      targetReached,
      itemsAddedThisPageBand: addedThisStep === 0 ? 0 : addedThisStep < 10 ? 1 : 2,
      itemsAddedLastExpandBand: heightGrew ? 1 : 0,
      scrollRatioBand: bottomEval.atBottom ? 2 : 1,
      bottomSemanticSignal: bottomEval.bottomSignal,
      nextControlSignal: pagEval.hasNextPage ? 0.9 : 0.05,
      prevControlAvailable: pagEval.canReturnToPreviousPage,
      arrivedNewPage: pagEval.arrivedNewPage,
      obstacleDetected: postSnap.obstacleDetected,
    });

    const proposed = postSnap.obstacleDetected
      ? "STOP_OBSTACLE"
      : targetReached
        ? "STOP_SATISFIED"
        : countEval.state === "satisfied" && !targetReached
          ? "STOP_REACHED_END"
          : (SEARCH_MODEL_ACTION_TABLE[actionEval.action] ?? "STOP_REACHED_END");

    const transition = evaluateBrowserSearchTransition(fsm, proposed);
    if (!transition.ok) return finalize("reached_end", transition.refusalCode);
    if (transition.plan.kind === "terminate") return finalize(transition.plan.status, transition.plan.reason);
    if (transition.plan.action === "SEEK_NEXT_PAGE" && fsm.nextControlRef) {
      prevUrl = postSnap.url;
      seenRefs = new Set(postSnap.links.map((l) => l.href));
      const clicked = await driver.clickPagination(fsm.nextControlRef, pacing);
      if (!clicked) return finalize("reached_end");
      continue;
    }
    if (transition.plan.action === "SCROLL_CURRENT_PAGE") continue;
  }

  return finalize("reached_end");
}

function derivePostSlug(mainContent, link, rank) {
  const genericTitles = new Set(["微博", "weibo", "知乎", "zhihu", "小红书", "xiaohongshu", "首页", "搜索", "微博正文"]);
  const rawTitle = (mainContent?.title || "").replace(/\s+/g, " ").trim();
  const author = (mainContent?.author || "").replace(/\s+/g, " ").trim();
  const titleUsable = rawTitle.length > 0
    && !genericTitles.has(rawTitle.toLowerCase())
    && rawTitle !== author
    && !/^https?:\/\//i.test(rawTitle);

  const coreText = titleUsable
    ? rawTitle.slice(0, 24)
    : ((mainContent?.bodyText || "").replace(/\s+/g, " ").trim().slice(0, 20)
      || (link?.text || "").replace(/\s+/g, " ").trim().slice(0, 20));
  const combined = author && coreText
    ? `${author}_${coreText}`
    : (coreText || author || `post_${rank}`);
  return sanitizeSegment(combined, `post_${rank}`);
}

/**
 * Node 2: Detail Content, Structured Comments & Media Download Stage -> writes per-post `content.json` & `stage2-summary.json`.
 */
export async function runDetailStageNode(stage1Output, options, driver, bundle, runPaths) {
  const fetchImages = options.fetchImages !== false;
  const fetchVideos = options.fetchVideos === true;
  const targetCommentCount = options.targetCommentCount ?? 20;
  const maxCommentSteps = options.maxCommentSteps ?? 8;
  const maxReplyExpands = options.maxReplyExpands ?? 6;
  const pacing = options.pacingConfig ?? DEFAULT_L2_HUMAN_PACING_CONFIG;

  const postDeliveries = [];
  for (const link of stage1Output.links) {
    let detailFsm = createInitialBrowserDetailFsmState({
      detailUrl: link.href,
      targetCommentCount,
      maxCommentSteps,
      maxReplyExpands,
    });
    const nav = await driver.goto(link.href);
    detailFsm = applyBrowserDetailReceipt(detailFsm, { kind: "navigated", ok: nav.ok, url: nav.url || link.href, error: nav.error });
    let finalStatus = nav.ok ? "reached_end" : "navigation_error";
    let mainContent = { title: link.text || "", author: "", bodyText: "", images: [], videos: [] };
    const collected = new Map();
    const clickedControls = new Set();

    if (nav.ok) {
      for (let step = 0; step < maxCommentSteps; step += 1) {
        const snap = await driver.observeDetailPage();
        if (snap.contentBlockCandidates && snap.contentBlockCandidates.length > 0 && typeof bundle.classifyDetailContentBlocks === "function") {
          const classified = await bundle.classifyDetailContentBlocks(snap.contentBlockCandidates);
          const byRef = new Map(snap.contentBlockCandidates.map((b) => [b.blockRef, b]));
          const titles = [];
          const authors = [];
          const bodies = [];
          for (const cls of classified) {
            const raw = byRef.get(cls.blockRef);
            if (!raw || !raw.text) continue;
            if (cls.role === "post_title") titles.push({ text: raw.text, prob: cls.probability });
            else if (cls.role === "post_author") authors.push({ text: raw.text, prob: cls.probability });
            else if (cls.role === "post_body") bodies.push({ text: raw.text, prob: cls.probability });
          }
          titles.sort((a, b) => b.prob - a.prob);
          authors.sort((a, b) => b.prob - a.prob);
          bodies.sort((a, b) => b.text.length - a.text.length);
          const resolvedMain = {
            title: titles[0]?.text || snap.mainContent.title,
            author: authors[0]?.text || snap.mainContent.author,
            bodyText: bodies[0]?.text || snap.mainContent.bodyText,
            images: snap.mainContent.images,
            videos: snap.mainContent.videos,
          };
          if (resolvedMain.bodyText.length >= mainContent.bodyText.length) {
            mainContent = resolvedMain;
          }
        } else if (snap.mainContent.bodyText.length >= mainContent.bodyText.length) {
          mainContent = snap.mainContent;
        }
        if (snap.obstacleDetected) {
          detailFsm = applyBrowserDetailReceipt(detailFsm, {
            kind: "detail_step_observed", url: snap.url, collectedCount: collected.size,
            obstacleDetected: true, obstacleReason: snap.obstacleReason ?? "obstacle_detected_on_detail_page",
            atCommentBottom: false, heightGrew: false, hasExpandableReplies: false, hasLoadMoreOrNext: false,
          });
          finalStatus = "blocked_obstacle";
          break;
        }

        const scoredBlocks = await bundle.scoreCommentBlocks(snap.commentCandidates, 0.5);
        const validRefs = new Set(scoredBlocks.map((b) => b.blockRef));
        const toClassify = [];
        for (const cand of snap.commentCandidates) {
          if (!validRefs.has(cand.blockRef) || collected.has(cand.commentKey)) continue;
          toClassify.push(cand);
        }
        const roles = await bundle.classifyCommentRoles(toClassify.map((c) => c.roleFeatures));
        let addedThisStep = 0;
        for (let i = 0; i < toClassify.length; i += 1) {
          const cand = toClassify[i];
          const rInfo = roles[i];
          collected.set(cand.commentKey, {
            rank: collected.size + 1,
            commentKey: cand.commentKey,
            author: cand.author,
            text: cand.text,
            level: rInfo.level,
            isOpReply: rInfo.isOpReply,
            role: rInfo.role,
            parentKey: cand.parentKey,
          });
          addedThisStep += 1;
          if (collected.size >= targetCommentCount) break;
        }

        const classifiedControls = await bundle.classifyCommentControls(
          snap.commentControls.filter((c) => !clickedControls.has(c.controlRef)),
        );
        const expandControls = classifiedControls.filter((c) => c.kind === "expand_replies");
        const loadOrNextControls = classifiedControls.filter((c) => c.kind === "load_more_comments" || c.kind === "next_comment_page");

        const pStep = sampleHumanPacingStep(pacing);
        await driver.scrollBy(Math.max(480, Math.round(snap.viewportHeight * 0.85) + pStep.scrollJitterPx), pStep.actionDelayMs);

        const postSnap = await driver.observeDetailPage();
        const heightGrew = postSnap.scrollHeight > snap.scrollHeight + 30;

        const bottomEval = await bundle.evaluateCommentBottom({
          scrollProgressRatio: Math.min(1, (postSnap.scrollY + postSnap.viewportHeight) / Math.max(1, postSnap.scrollHeight)),
          commentHeightGrewAfterScroll: heightGrew,
          newCommentsAfterScroll: postSnap.commentCandidates.length > snap.commentCandidates.length,
          hasEndOfCommentsCue: postSnap.hasEndOfCommentsCue,
          hasLoadingSpinner: postSnap.hasLoadingSpinner,
          hasMoreOrNextControlVisible: loadOrNextControls.length > 0,
        });

        detailFsm = applyBrowserDetailReceipt(detailFsm, {
          kind: "detail_step_observed",
          url: postSnap.url,
          collectedCount: collected.size,
          obstacleDetected: postSnap.obstacleDetected,
          obstacleReason: postSnap.obstacleReason,
          atCommentBottom: bottomEval.atCommentBottom,
          heightGrew,
          hasExpandableReplies: expandControls.length > 0,
          hasLoadMoreOrNext: loadOrNextControls.length > 0,
        });

        const targetReached = collected.size >= targetCommentCount;
        const actionEval = await bundle.decideCommentAction({
          targetReached,
          expandableReplyCountBand: expandControls.length === 0 ? 0 : expandControls.length <= 2 ? 1 : 2,
          hasLoadMoreOrNextControl: loadOrNextControls.length > 0,
          commentsAddedThisStepBand: addedThisStep === 0 ? 0 : addedThisStep < 5 ? 1 : 2,
          bottomSemanticSignal: bottomEval.bottomSignal,
          hasEndOfCommentsCue: postSnap.hasEndOfCommentsCue,
          obstacleDetected: postSnap.obstacleDetected,
        });

        const proposedDetail = postSnap.obstacleDetected
          ? "STOP_OBSTACLE"
          : targetReached
            ? "STOP_SATISFIED"
            : (DETAIL_MODEL_ACTION_TABLE[actionEval.action] ?? "STOP_REACHED_END");

        const transition = evaluateBrowserDetailTransition(detailFsm, proposedDetail);
        if (!transition.ok) {
          finalStatus = "reached_end";
          break;
        }
        if (transition.plan.kind === "terminate") {
          finalStatus = transition.plan.status;
          break;
        }
        if (transition.plan.action === "EXPAND_REPLIES" && expandControls.length > 0) {
          const ctrl = expandControls[0];
          clickedControls.add(ctrl.controlRef);
          const ok = await driver.clickDetailControl(ctrl.controlRef, pacing);
          detailFsm = applyBrowserDetailReceipt(detailFsm, { kind: "control_clicked", controlKind: "expand_replies", ok });
          if (ok) continue;
        }
        if (transition.plan.action === "CLICK_LOAD_MORE_OR_NEXT" && loadOrNextControls.length > 0) {
          const ctrl = loadOrNextControls[0];
          clickedControls.add(ctrl.controlRef);
          const ok = await driver.clickDetailControl(ctrl.controlRef, pacing);
          detailFsm = applyBrowserDetailReceipt(detailFsm, { kind: "control_clicked", controlKind: "load_more_or_next", ok });
          if (ok) continue;
        }
        if (transition.plan.action === "SCROLL_COMMENTS") {
          continue;
        }
        finalStatus = "reached_end";
        break;
      }
    }

    const slug = derivePostSlug(mainContent, link, link.rank);
    const postDir = join(runPaths.postsDir, `${String(link.rank).padStart(3, "0")}_${slug}`);
    const imagesDir = join(postDir, "images");
    const videosDir = join(postDir, "videos");
    const contentJsonPath = join(postDir, "content.json");
    await mkdir(postDir, { recursive: true });
    if (fetchImages) await mkdir(imagesDir, { recursive: true });
    if (fetchVideos) await mkdir(videosDir, { recursive: true });
    const finalUrl = detailFsm.finalUrl;
    const obstacleReason = detailFsm.obstacleReason ?? detailFsm.reason;
    const requestHeaders = driver.getMediaHeaders ? await driver.getMediaHeaders(finalUrl) : { Referer: finalUrl };
    const downloadedImages = fetchImages
      ? await (driver.downloadMedia
        ? driver.downloadMedia(mainContent.images, imagesDir, { prefix: "img", fallbackExt: ".jpg", headers: requestHeaders })
        : downloadMediaList(mainContent.images, imagesDir, { prefix: "img", fallbackExt: ".jpg", headers: requestHeaders }))
      : [];
    const downloadedVideos = fetchVideos
      ? await (driver.downloadMedia
        ? driver.downloadMedia(mainContent.videos, videosDir, { prefix: "vid", fallbackExt: ".mp4", headers: requestHeaders })
        : downloadMediaList(mainContent.videos, videosDir, { prefix: "vid", fallbackExt: ".mp4", headers: requestHeaders }))
      : [];

    const comments = [...collected.values()];
    const postJson = {
      schema: "nnanything.app.stage2-post.v1",
      rank: link.rank,
      detailUrl: link.href,
      finalUrl,
      status: finalStatus,
      paths: {
        postDir,
        contentJsonPath,
        imagesDir: fetchImages ? imagesDir : null,
        videosDir: fetchVideos ? videosDir : null,
      },
      mainContent: {
        title: mainContent.title,
        author: mainContent.author,
        bodyText: mainContent.bodyText,
      },
      media: {
        fetchImages,
        fetchVideos,
        imageCdnUrls: mainContent.images,
        downloadedImages,
        videoCdnUrls: mainContent.videos,
        downloadedVideos,
      },
      totalCommentsCollected: comments.length,
      topLevelCount: comments.filter((c) => c.level === 1).length,
      nestedReplyCount: comments.filter((c) => c.level === 2).length,
      opReplyCount: comments.filter((c) => c.isOpReply).length,
      comments,
      commentProgress: {
        stepsVisited: detailFsm.stepsVisited,
        expandedReplyCount: detailFsm.expandedReplyCount,
        paginationOrLoadMoreClicks: detailFsm.paginationOrLoadMoreClicks,
        atCommentBottom: detailFsm.atCommentBottom,
      },
      obstacle: finalStatus === "blocked_obstacle" && obstacleReason ? { detected: true, reason: obstacleReason } : { detected: false },
    };
    await writeJsonFile(contentJsonPath, postJson);

    postDeliveries.push({
      rank: link.rank,
      detailUrl: link.href,
      status: finalStatus,
      postDir,
      contentJsonPath,
      imagesDir: fetchImages ? imagesDir : null,
      videosDir: fetchVideos ? videosDir : null,
      totalCommentsCollected: postJson.totalCommentsCollected,
      opReplyCount: postJson.opReplyCount,
      imageCdnCount: mainContent.images.length,
      downloadedImageCount: downloadedImages.filter((d) => d.ok).length,
      videoCdnCount: mainContent.videos.length,
      downloadedVideoCount: downloadedVideos.filter((d) => d.ok).length,
    });
  }

  const stage2SummaryPath = join(runPaths.runDir, "stage2-summary.json");
  const summaryPayload = {
    schema: "nnanything.app.stage2-summary.v1",
    runDir: runPaths.runDir,
    stage2SummaryPath,
    fetchImages,
    fetchVideos,
    totalPostsProcessed: postDeliveries.length,
    posts: postDeliveries,
  };
  await writeJsonFile(stage2SummaryPath, summaryPayload);
  return summaryPayload;
}

/**
 * Full Node Pipeline driven by `createEventDrivenApp`:
 * `collector.start` -> `stage1.search_requested` -> `stage1.search_completed` -> `pipeline.finalize` -> `pipeline-delivery.json`.
 */
export async function runCollectorPipeline(config, driver, bundle, options = {}) {
  let runPaths = null;
  let stage1Output = null;
  let stage2Summary = null;
  let delivery = null;

  const app = createEventDrivenApp({
    onStatus: options.onStatus,
    cleanup: options.cleanup,
    operators: [
      {
        id: "prepare-run-dir",
        on: "collector.start",
        async run() {
          runPaths = await prepareRunDirectory(
            config.outputRoot,
            config.keyword,
            config.pageUrl,
            config.date ? new Date(config.date) : new Date(),
          );
          return {
            status: "completed",
            nextEvents: [{ type: "stage1.search_requested" }],
          };
        },
      },
      {
        id: "stage1-search",
        on: "stage1.search_requested",
        async run() {
          stage1Output = await runSearchStageNode(
            {
              pageUrl: config.pageUrl,
              keyword: config.keyword,
              targetLinkCount: config.targetLinkCount,
              maxSteps: config.maxSearchSteps,
              pacingConfig: config.pacingConfig,
            },
            driver,
            bundle,
            runPaths,
          );
          return {
            status: "completed",
            nextEvents: [{ type: "stage1.search_completed" }],
          };
        },
      },
      {
        id: "stage2-detail",
        on: "stage1.search_completed",
        async run() {
          const detailEnabled = config.detail?.enabled !== false;
          stage2Summary = detailEnabled && stage1Output.links.length > 0
            ? await runDetailStageNode(
              stage1Output,
              {
                fetchImages: config.detail?.fetchImages !== false,
                fetchVideos: config.detail?.fetchVideos === true,
                targetCommentCount: config.detail?.targetCommentCount ?? 20,
                maxCommentSteps: config.detail?.maxCommentSteps ?? 8,
                maxReplyExpands: config.detail?.maxReplyExpands ?? 6,
                pacingConfig: config.pacingConfig,
              },
              driver,
              bundle,
              runPaths,
            )
            : null;
          return {
            status: "completed",
            nextEvents: [{ type: "pipeline.finalize" }],
          };
        },
      },
      {
        id: "deliver-pipeline",
        on: "pipeline.finalize",
        async run() {
          const pipelineJsonPath = join(runPaths.runDir, "pipeline-delivery.json");
          delivery = {
            schema: "nnanything.app.pipeline-delivery.v1",
            keyword: config.keyword,
            platform: runPaths.platform,
            date: runPaths.date,
            runDir: runPaths.runDir,
            stageJsonPaths: {
              stage1SearchJson: stage1Output.stage1JsonPath,
              stage2SummaryJson: stage2Summary ? stage2Summary.stage2SummaryPath : null,
              pipelineDeliveryJson: pipelineJsonPath,
            },
            stage1Status: stage1Output.status,
            collectedLinks: stage1Output.collectedCount,
            posts: stage2Summary ? stage2Summary.posts : [],
          };
          await writeJsonFile(pipelineJsonPath, delivery);
          return { status: "stopped", output: delivery, detail: stage1Output.status };
        },
      },
    ],
  });

  await app.run([{ type: "collector.start", source: "collector" }]);
  return delivery;
}
