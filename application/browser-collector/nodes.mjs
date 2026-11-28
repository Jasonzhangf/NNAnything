import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  DEFAULT_L2_HUMAN_PACING_CONFIG,
  sampleHumanPacingStep,
} from "../../dist/training.js";
import { createEventDrivenApp } from "../sdk/event-runtime.mjs";
import {
  downloadMediaList,
  prepareRunDirectory,
  sanitizeSegment,
  writeJsonFile,
} from "./storage.mjs";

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

  const makeOutput = async (status, finalUrl, links, progress, obstacle, reason) => {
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
      finalUrl,
      collectedCount: links.length,
      targetLinkCount: input.targetLinkCount,
      links,
      progress,
      obstacle,
      ...(reason ? { reason } : {}),
    };
    await writeJsonFile(stage1JsonPath, payload);
    return payload;
  };

  if (!isHttpUrl(input.pageUrl)) {
    return makeOutput("navigation_error", input.pageUrl, [], { stepsVisited: 0, arrivedNewPageCount: 0, canReturnToPreviousPageCount: 0 }, { detected: false }, "invalid_page_url");
  }
  if (!input.keyword || input.keyword.trim().length === 0) {
    return makeOutput("unsearchable_page", input.pageUrl, [], { stepsVisited: 0, arrivedNewPageCount: 0, canReturnToPreviousPageCount: 0 }, { detected: false }, "empty_keyword");
  }
  if (!Number.isInteger(input.targetLinkCount) || input.targetLinkCount <= 0) {
    return makeOutput("unsearchable_page", input.pageUrl, [], { stepsVisited: 0, arrivedNewPageCount: 0, canReturnToPreviousPageCount: 0 }, { detected: false }, "invalid_target_link_count");
  }

  const nav = await driver.goto(input.pageUrl);
  console.error("[Stage 1] goto:", nav.ok, nav.url);
  if (!nav.ok) {
    return makeOutput("navigation_error", nav.url || input.pageUrl, [], { stepsVisited: 0, arrivedNewPageCount: 0, canReturnToPreviousPageCount: 0 }, { detected: false }, nav.error ?? "navigation_failed");
  }

  const entrySnap = await driver.observeSearchPage(input.keyword);
  if (entrySnap.isErrorPage || (typeof entrySnap.httpStatus === "number" && entrySnap.httpStatus >= 400)) {
    return makeOutput("unsearchable_page", entrySnap.url, [], { stepsVisited: 0, arrivedNewPageCount: 0, canReturnToPreviousPageCount: 0 }, { detected: false }, `error_page_http_${entrySnap.httpStatus ?? "unknown"}`);
  }
  if (entrySnap.obstacleDetected) {
    return makeOutput("blocked_obstacle", entrySnap.url, [], { stepsVisited: 0, arrivedNewPageCount: 0, canReturnToPreviousPageCount: 0 }, { detected: true, reason: entrySnap.obstacleReason ?? "obstacle_detected_on_entry" }, entrySnap.obstacleReason ?? "obstacle_detected_on_entry");
  }

  const visibleInputs = entrySnap.searchInputs.filter((s) => s.foregroundVisible);
  if (visibleInputs.length === 0) {
    return makeOutput("unsearchable_page", entrySnap.url, [], { stepsVisited: 0, arrivedNewPageCount: 0, canReturnToPreviousPageCount: 0 }, { detected: false }, "no_searchable_input_on_current_page");
  }

  const bestInput = [...visibleInputs].sort((a, b) => (b.scoreHint ?? 0) - (a.scoreHint ?? 0))[0];
  const submitRes = await driver.submitSearch(bestInput.inputRef, input.keyword, pacing);
  console.error("[Stage 1] submitSearch:", submitRes.ok);
  if (!submitRes.ok) {
    return makeOutput("unsearchable_page", entrySnap.url, [], { stepsVisited: 0, arrivedNewPageCount: 0, canReturnToPreviousPageCount: 0 }, { detected: false }, submitRes.error ?? "search_submit_failed");
  }

  const collected = [];
  let prevUrl = null;
  let seenRefs = new Set();
  let stepsVisited = 0;
  let arrivedNewPageCount = 0;
  let canReturnToPreviousPageCount = 0;
  let finalUrl = entrySnap.url;
  let finalStatus = "reached_end";
  let obstacleReason;

  for (let step = 0; step < maxSteps; step += 1) {
    stepsVisited += 1;
    const snap = await driver.observeSearchPage(input.keyword);
    finalUrl = snap.url;
    if (snap.obstacleDetected) {
      finalStatus = "blocked_obstacle";
      obstacleReason = snap.obstacleReason ?? "obstacle_detected_during_collection";
      break;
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
    finalUrl = postSnap.url;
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
    if (pagEval.arrivedNewPage) arrivedNewPageCount += 1;
    if (pagEval.canReturnToPreviousPage) canReturnToPreviousPageCount += 1;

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

    if (targetReached || actionEval.action === "stop_satisfied" || countEval.state === "satisfied") {
      finalStatus = targetReached ? "satisfied" : "reached_end";
      break;
    }
    if (actionEval.action === "stop_obstacle" || postSnap.obstacleDetected) {
      finalStatus = "blocked_obstacle";
      obstacleReason = postSnap.obstacleReason ?? "obstacle_detected";
      break;
    }
    if (actionEval.action === "seek_next_page" && pagEval.nextControlRef) {
      prevUrl = postSnap.url;
      seenRefs = new Set(postSnap.links.map((l) => l.href));
      const clicked = await driver.clickPagination(pagEval.nextControlRef, pacing);
      if (!clicked) {
        finalStatus = "reached_end";
        break;
      }
      continue;
    }
    if (actionEval.action === "scroll_current_page" && (heightGrew || !bottomEval.atBottom)) {
      continue;
    }
    finalStatus = "reached_end";
    break;
  }

  return makeOutput(
    finalStatus,
    finalUrl,
    collected.map(({ rank, href, text, score }) => ({ rank, href, text, score })),
    { stepsVisited, arrivedNewPageCount, canReturnToPreviousPageCount },
    obstacleReason ? { detected: true, reason: obstacleReason } : { detected: false },
  );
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
    const nav = await driver.goto(link.href);
    let finalStatus = "reached_end";
    let finalUrl = nav.url || link.href;
    let mainContent = { title: "", author: "", bodyText: "", images: [], videos: [] };
    const collected = new Map();
    const clickedControls = new Set();
    let stepsVisited = 0;
    let expandedReplyCount = 0;
    let paginationOrLoadMoreClicks = 0;
    let atCommentBottom = false;
    let obstacleReason;

    if (!nav.ok) {
      finalStatus = "navigation_error";
      obstacleReason = nav.error ?? "navigation_failed";
    } else {
      for (let step = 0; step < maxCommentSteps; step += 1) {
        stepsVisited += 1;
        const snap = await driver.observeDetailPage();
        finalUrl = snap.url;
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
          finalStatus = "blocked_obstacle";
          obstacleReason = snap.obstacleReason ?? "obstacle_detected_on_detail_page";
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
        finalUrl = postSnap.url;
        const heightGrew = postSnap.scrollHeight > snap.scrollHeight + 30;

        const bottomEval = await bundle.evaluateCommentBottom({
          scrollProgressRatio: Math.min(1, (postSnap.scrollY + postSnap.viewportHeight) / Math.max(1, postSnap.scrollHeight)),
          commentHeightGrewAfterScroll: heightGrew,
          newCommentsAfterScroll: postSnap.commentCandidates.length > snap.commentCandidates.length,
          hasEndOfCommentsCue: postSnap.hasEndOfCommentsCue,
          hasLoadingSpinner: postSnap.hasLoadingSpinner,
          hasMoreOrNextControlVisible: loadOrNextControls.length > 0,
        });
        atCommentBottom = bottomEval.atCommentBottom;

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

        if (targetReached || actionEval.action === "stop_satisfied") {
          finalStatus = targetReached ? "satisfied" : "reached_end";
          break;
        }
        if (actionEval.action === "stop_obstacle" || postSnap.obstacleDetected) {
          finalStatus = "blocked_obstacle";
          obstacleReason = postSnap.obstacleReason ?? "obstacle_detected_in_comments";
          break;
        }
        if (actionEval.action === "expand_replies" && expandControls.length > 0 && expandedReplyCount < maxReplyExpands) {
          const ctrl = expandControls[0];
          clickedControls.add(ctrl.controlRef);
          if (await driver.clickDetailControl(ctrl.controlRef, pacing)) {
            expandedReplyCount += 1;
            continue;
          }
        }
        if (actionEval.action === "click_load_more_or_next" && loadOrNextControls.length > 0) {
          const ctrl = loadOrNextControls[0];
          clickedControls.add(ctrl.controlRef);
          if (await driver.clickDetailControl(ctrl.controlRef, pacing)) {
            paginationOrLoadMoreClicks += 1;
            continue;
          }
        }
        if (actionEval.action === "scroll_comments" && (heightGrew || !bottomEval.atCommentBottom)) {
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
        stepsVisited,
        expandedReplyCount,
        paginationOrLoadMoreClicks,
        atCommentBottom,
      },
      obstacle: obstacleReason ? { detected: true, reason: obstacleReason } : { detected: false },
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
