import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  L2_COUNT_SATISFACTION_ENCODER_VERSION,
  L2_DEDUP_ENCODER_VERSION,
  L2_PAGE_ACTION_ENCODER_VERSION,
  L2_PAGE_BOTTOM_ENCODER_VERSION,
  L2_PAGINATION_ENCODER_VERSION,
  L2_SEARCH_LINKS_ENCODER_VERSION,
  buildL2CountSatisfactionGroup,
  buildL2DedupGroup,
  buildL2PageActionGroup,
  buildL2PageBottomGroup,
  buildL2PaginationGroup,
  buildL2ResultLinksGroup,
  decideL2SearchPageAction,
  DEFAULT_L2_HUMAN_PACING_CONFIG,
  encodeL2ResultLinkVector,
  evaluateL2CountSatisfaction,
  evaluateL2PageBottom,
  evaluateSearchPageProgress,
  judgeL2DuplicateLink,
  sampleHumanPacingStep,
  sampleJitteredPointerPath,
  selectTopNResultLinks,
  trainL2PaginationSelector,
  trainL2ResultLinksSelector,
  trainL2SearchPageActionPolicy,
  trainL2SemanticGroupUnit,
} from "../dist/training.js";

test("encodeL2ResultLinkVector encodes 64 dims without raw href or selector", () => {
  const x = encodeL2ResultLinkVector({
    linkRef: "l-1",
    href: "https://example.com/item/1",
    foregroundVisible: true,
    intersectsViewport: true,
    inMainOrContentRegion: true,
    inNavOrHeaderOrFooter: false,
    inRepeatedListItem: true,
    hasQueryTokenMatch: true,
    textLenBand: 2,
    hasAdjacentSnippetText: true,
    isPaginationOrControlLink: false,
    isExternalOrAdLike: false,
    depthBand: "middle",
    multiAnchorPageChanged: true,
    noNewObstacleOverlay: true,
  });
  assert.equal(x.length, 64);
  assert.equal(x[0], 1);
  assert.equal(x[6], 1);
  assert.equal(x[7], 1);
});

test("trainL2ResultLinksSelector fits, reloads, excludes occluded links, and selects top N", async () => {
  const dir = await mkdtemp(join(tmpdir(), "l2-links-test-"));
  try {
    await writeFile(join(dir, "thresholds.json"), JSON.stringify({ minScore: 0.5 }));
    await writeFile(join(dir, "missing.json"), JSON.stringify({ schema: "nnanything.unified.missing-mode.v1" }));

    const resultLink1 = {
      linkRef: "res-1",
      href: "https://example.com/result/1",
      foregroundVisible: true,
      intersectsViewport: true,
      inMainOrContentRegion: true,
      inNavOrHeaderOrFooter: false,
      inRepeatedListItem: true,
      hasQueryTokenMatch: true,
      textLenBand: 2,
      hasAdjacentSnippetText: true,
      isPaginationOrControlLink: false,
      isExternalOrAdLike: false,
      depthBand: "middle",
      multiAnchorPageChanged: true,
      noNewObstacleOverlay: true,
    };
    const resultLink2 = { ...resultLink1, linkRef: "res-2", href: "https://example.com/result/2" };
    const occludedResult = { ...resultLink1, linkRef: "res-occluded", href: "https://example.com/result/3", foregroundVisible: false };
    const navLink = {
      linkRef: "nav-home",
      href: "https://example.com/",
      foregroundVisible: true,
      intersectsViewport: true,
      inMainOrContentRegion: false,
      inNavOrHeaderOrFooter: true,
      inRepeatedListItem: false,
      hasQueryTokenMatch: false,
      textLenBand: 1,
      hasAdjacentSnippetText: false,
      isPaginationOrControlLink: false,
      isExternalOrAdLike: false,
      depthBand: "shallow",
      multiAnchorPageChanged: true,
      noNewObstacleOverlay: true,
    };

    const group = buildL2ResultLinksGroup("page-1", [resultLink1, resultLink2, navLink], ["res-1", "res-2"]);
    const trained = await trainL2ResultLinksSelector({
      trainGroups: [group],
      packageOutPath: join(dir, "l2-links.package.json"),
      resources: {
        thresholdsRef: "thresholds.json",
        thresholdsSchema: "nnanything.feature-thresholds.v1",
        missingModeTableRef: "missing.json",
        missingModeSchema: "nnanything.unified.missing-mode.v1",
      },
      maxEpochs: 120,
      learningRate: 0.05,
    });

    assert.equal(trained.reloadVerified, true);
    assert.equal(trained.calibrated, false);
    assert.equal(trained.candidateAdoption, "not_applied");
    assert.equal(trained.package.encoderVersion, L2_SEARCH_LINKS_ENCODER_VERSION);
    assert.ok(trained.finalLoss < trained.initialLoss);

    const selection = selectTopNResultLinks([navLink, occludedResult, resultLink1, resultLink2], trained.package.tensors, 2);
    assert.equal(selection.excludedNotVisibleCount, 1);
    assert.equal(selection.countReached, true);
    assert.equal(selection.needsExpandRange, false);
    assert.deepEqual(selection.selectedLinks.map((s) => s.linkRef), ["res-1", "res-2"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("trainL2PaginationSelector and evaluateSearchPageProgress evaluate all 4 page-progress skills", async () => {
  const dir = await mkdtemp(join(tmpdir(), "l2-page-progress-"));
  try {
    await writeFile(join(dir, "thresholds.json"), JSON.stringify({ minScore: 0.5 }));
    await writeFile(join(dir, "missing.json"), JSON.stringify({ schema: "nnanything.unified.missing-mode.v1" }));

    const nextBtn = {
      controlRef: "btn-next",
      foregroundVisible: true,
      isButtonOrLink: true,
      inPaginationContainer: true,
      inNavOrHeader: false,
      hasNextCue: true,
      hasPrevCue: false,
      isNumericPageLink: false,
      isDisabledOrCurrent: false,
      nearBottomOfResults: true,
      textLenBand: 1,
    };
    const prevBtn = {
      controlRef: "btn-prev",
      foregroundVisible: true,
      isButtonOrLink: true,
      inPaginationContainer: true,
      inNavOrHeader: false,
      hasNextCue: false,
      hasPrevCue: true,
      isNumericPageLink: false,
      isDisabledOrCurrent: false,
      nearBottomOfResults: true,
      textLenBand: 1,
    };
    const page2Btn = {
      controlRef: "btn-p2",
      foregroundVisible: true,
      isButtonOrLink: true,
      inPaginationContainer: true,
      inNavOrHeader: false,
      hasNextCue: false,
      hasPrevCue: false,
      isNumericPageLink: true,
      isDisabledOrCurrent: false,
      nearBottomOfResults: true,
      textLenBand: 0,
    };

    const group = buildL2PaginationGroup("pag-1", [nextBtn, prevBtn, page2Btn], ["btn-next"]);
    const trained = await trainL2PaginationSelector({
      trainGroups: [group],
      packageOutPath: join(dir, "l2-pag.package.json"),
      resources: {
        thresholdsRef: "thresholds.json",
        thresholdsSchema: "nnanything.feature-thresholds.v1",
        missingModeTableRef: "missing.json",
        missingModeSchema: "nnanything.unified.missing-mode.v1",
      },
      maxEpochs: 120,
      learningRate: 0.05,
    });
    assert.equal(trained.reloadVerified, true);
    assert.equal(trained.package.encoderVersion, L2_PAGINATION_ENCODER_VERSION);

    const page2Progress = evaluateSearchPageProgress(
      {
        url: "https://example.com/search?page=2",
        scrollY: 1200,
        viewportHeight: 800,
        scrollHeight: 2010,
        hasExplicitEndCue: false,
        historyLength: 2,
        visibleResultHrefs: ["https://example.com/r/3", "https://example.com/r/4"],
        paginationCandidates: [prevBtn, page2Btn, nextBtn],
      },
      trained.package.tensors,
      {
        url: "https://example.com/search?page=1",
        seenResultHrefs: new Set(["https://example.com/r/1", "https://example.com/r/2"]),
      },
    );
    assert.equal(page2Progress.atPageBottom, true);
    assert.equal(page2Progress.hasNextPage, true);
    assert.equal(page2Progress.nextControlRef, "btn-next");
    assert.equal(page2Progress.arrivedNewPage, true);
    assert.equal(page2Progress.newResultHrefCount, 2);
    assert.equal(page2Progress.canReturnToPreviousPage, true);
    assert.equal(page2Progress.returnVia, "prev_control");
    assert.equal(page2Progress.reachedEnd, false);

    const endProgress = evaluateSearchPageProgress(
      {
        url: "https://example.com/search?page=2",
        scrollY: 1200,
        viewportHeight: 800,
        scrollHeight: 2000,
        hasExplicitEndCue: true,
        historyLength: 2,
        visibleResultHrefs: ["https://example.com/r/3"],
        paginationCandidates: [{ ...prevBtn, isDisabledOrCurrent: false }],
      },
      trained.package.tensors,
      {
        url: "https://example.com/search?page=2",
        seenResultHrefs: new Set(["https://example.com/r/3"]),
      },
    );
    assert.equal(endProgress.hasNextPage, false);
    assert.equal(endProgress.arrivedNewPage, false);
    assert.equal(endProgress.reachedEnd, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("trainL2SearchPageActionPolicy learns scroll vs seek_next_page vs stop from page item state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "l2-page-action-"));
  try {
    await writeFile(join(dir, "thresholds.json"), JSON.stringify({ minProb: 0.45, minMargin: 0.05 }));
    await writeFile(join(dir, "missing.json"), JSON.stringify({ schema: "nnanything.unified.missing-mode.v1" }));

    const sScroll = {
      targetReached: false,
      itemsAddedThisPageBand: 2,
      itemsAddedLastExpandBand: 1,
      scrollRatioBand: 0,
      bottomSemanticSignal: 0.1,
      nextControlSignal: 0.0,
      prevControlAvailable: false,
      arrivedNewPage: true,
      obstacleDetected: false,
    };
    const sNext = {
      targetReached: false,
      itemsAddedThisPageBand: 2,
      itemsAddedLastExpandBand: 0,
      scrollRatioBand: 2,
      bottomSemanticSignal: 0.9,
      nextControlSignal: 0.9,
      prevControlAvailable: true,
      arrivedNewPage: true,
      obstacleDetected: false,
    };
    const sDone = {
      targetReached: true,
      itemsAddedThisPageBand: 2,
      itemsAddedLastExpandBand: 1,
      scrollRatioBand: 2,
      bottomSemanticSignal: 0.9,
      nextControlSignal: 0.9,
      prevControlAvailable: true,
      arrivedNewPage: true,
      obstacleDetected: false,
    };
    const sEnd = {
      targetReached: false,
      itemsAddedThisPageBand: 0,
      itemsAddedLastExpandBand: 0,
      scrollRatioBand: 2,
      bottomSemanticSignal: 0.95,
      nextControlSignal: 0.05,
      prevControlAvailable: true,
      arrivedNewPage: false,
      obstacleDetected: false,
    };
    const sObstacle = {
      targetReached: false,
      itemsAddedThisPageBand: 0,
      itemsAddedLastExpandBand: 0,
      scrollRatioBand: 0,
      bottomSemanticSignal: 0.1,
      nextControlSignal: 0.0,
      prevControlAvailable: false,
      arrivedNewPage: false,
      obstacleDetected: true,
    };

    const groups = [
      buildL2PageActionGroup("g-scroll", sScroll, "scroll_current_page"),
      buildL2PageActionGroup("g-next", sNext, "seek_next_page"),
      buildL2PageActionGroup("g-done", sDone, "stop_satisfied"),
      buildL2PageActionGroup("g-end", sEnd, "stop_reached_end"),
      buildL2PageActionGroup("g-obs", sObstacle, "stop_obstacle"),
    ];

    const trained = await trainL2SearchPageActionPolicy({
      trainGroups: groups,
      packageOutPath: join(dir, "l2-action.package.json"),
      resources: {
        thresholdsRef: "thresholds.json",
        thresholdsSchema: "nnanything.feature-thresholds.v1",
        missingModeTableRef: "missing.json",
        missingModeSchema: "nnanything.unified.missing-mode.v1",
      },
      maxEpochs: 200,
      learningRate: 0.1,
    });
    assert.equal(trained.reloadVerified, true);
    assert.equal(trained.package.encoderVersion, L2_PAGE_ACTION_ENCODER_VERSION);
    assert.equal(trained.package.route.decisionKind, "A");

    assert.equal(decideL2SearchPageAction(sScroll, trained.package.tensors).action, "scroll_current_page");
    assert.equal(decideL2SearchPageAction(sNext, trained.package.tensors).action, "seek_next_page");
    assert.equal(decideL2SearchPageAction(sDone, trained.package.tensors).action, "stop_satisfied");
    assert.equal(decideL2SearchPageAction(sEnd, trained.package.tensors).action, "stop_reached_end");
    assert.equal(decideL2SearchPageAction(sObstacle, trained.package.tensors).action, "stop_obstacle");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("trainL2SemanticGroupUnit trains bottom, semantic dedup, and E-head count satisfaction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "l2-three-units-"));
  try {
    await writeFile(join(dir, "thresholds.json"), JSON.stringify({ minProb: 0.5 }));
    await writeFile(join(dir, "missing.json"), JSON.stringify({ schema: "nnanything.unified.missing-mode.v1" }));
    const resources = {
      thresholdsRef: "thresholds.json",
      thresholdsSchema: "nnanything.feature-thresholds.v1",
      missingModeTableRef: "missing.json",
      missingModeSchema: "nnanything.unified.missing-mode.v1",
    };

    // 1) Bottom
    const bottomPkg = await trainL2SemanticGroupUnit({
      trainGroups: [
        buildL2PageBottomGroup("b-yes", { scrollProgressRatio: 0.98, scrollHeightChangedAfterScroll: false, hasEndOfListCue: true, hasLoadingSpinner: false, nearBottomPaginationVisible: true, newItemsAfterLastScroll: false }, "at_bottom"),
        buildL2PageBottomGroup("b-no", { scrollProgressRatio: 0.35, scrollHeightChangedAfterScroll: true, hasEndOfListCue: false, hasLoadingSpinner: false, nearBottomPaginationVisible: false, newItemsAfterLastScroll: true }, "not_at_bottom"),
      ],
      packageOutPath: join(dir, "bottom.package.json"),
      resources,
      route: { domain: "browser", decisionKind: "E" },
      encoderVersion: L2_PAGE_BOTTOM_ENCODER_VERSION,
      modelId: "l2-bottom",
      maxEpochs: 120,
    });
    assert.equal(bottomPkg.reloadVerified, true);
    assert.equal(evaluateL2PageBottom({ scrollProgressRatio: 0.96, scrollHeightChangedAfterScroll: false, hasEndOfListCue: true, hasLoadingSpinner: false, nearBottomPaginationVisible: true, newItemsAfterLastScroll: false }, bottomPkg.package.tensors).atBottom, true);
    assert.equal(evaluateL2PageBottom({ scrollProgressRatio: 0.25, scrollHeightChangedAfterScroll: true, hasEndOfListCue: false, hasLoadingSpinner: false, nearBottomPaginationVisible: false, newItemsAfterLastScroll: true }, bottomPkg.package.tensors).atBottom, false);

    // 2) Dedup
    const dedupPkg = await trainL2SemanticGroupUnit({
      trainGroups: [
        buildL2DedupGroup("d-dup", { exactHrefMatch: false, samePathIgnoringQueryAndHash: true, sameNormalizedTitleText: true, sameParentCardOrPost: true, onlyTrackingParamsDiffer: true }, "duplicate"),
        buildL2DedupGroup("d-dist", { exactHrefMatch: false, samePathIgnoringQueryAndHash: false, sameNormalizedTitleText: false, sameParentCardOrPost: false, onlyTrackingParamsDiffer: false }, "distinct"),
      ],
      packageOutPath: join(dir, "dedup.package.json"),
      resources,
      route: { domain: "browser", decisionKind: "R" },
      encoderVersion: L2_DEDUP_ENCODER_VERSION,
      modelId: "l2-dedup",
      maxEpochs: 120,
    });
    assert.equal(dedupPkg.reloadVerified, true);
    assert.equal(judgeL2DuplicateLink({ exactHrefMatch: false, samePathIgnoringQueryAndHash: true, sameNormalizedTitleText: true, sameParentCardOrPost: false, onlyTrackingParamsDiffer: true }, dedupPkg.package.tensors).isDuplicate, true);
    assert.equal(judgeL2DuplicateLink({ exactHrefMatch: false, samePathIgnoringQueryAndHash: false, sameNormalizedTitleText: false, sameParentCardOrPost: false, onlyTrackingParamsDiffer: false }, dedupPkg.package.tensors).isDuplicate, false);

    // 3) Count Satisfaction (E head)
    const satPkg = await trainL2SemanticGroupUnit({
      trainGroups: [
        buildL2CountSatisfactionGroup("e-sat", { collectedRatio: 1.0, countMeetsOrExceedsTarget: true, validResultScoreMean: 0.9, bottomSemanticSignal: 0.8, nextControlSignal: 0.9, noNewUniqueItems: false, obstacleDetected: false }, "satisfied"),
        buildL2CountSatisfactionGroup("e-cont", { collectedRatio: 0.4, countMeetsOrExceedsTarget: false, validResultScoreMean: 0.85, bottomSemanticSignal: 0.9, nextControlSignal: 0.9, noNewUniqueItems: false, obstacleDetected: false }, "continue_collecting"),
        buildL2CountSatisfactionGroup("e-end", { collectedRatio: 0.6, countMeetsOrExceedsTarget: false, validResultScoreMean: 0.85, bottomSemanticSignal: 0.95, nextControlSignal: 0.05, noNewUniqueItems: true, obstacleDetected: false }, "unsatisfied_reached_end"),
        buildL2CountSatisfactionGroup("e-obs", { collectedRatio: 0.2, countMeetsOrExceedsTarget: false, validResultScoreMean: 0.5, bottomSemanticSignal: 0.1, nextControlSignal: 0.0, noNewUniqueItems: true, obstacleDetected: true }, "blocked_obstacle"),
      ],
      packageOutPath: join(dir, "count-sat.package.json"),
      resources,
      route: { domain: "browser", decisionKind: "E" },
      encoderVersion: L2_COUNT_SATISFACTION_ENCODER_VERSION,
      modelId: "l2-count-sat",
      maxEpochs: 160,
    });
    assert.equal(satPkg.reloadVerified, true);
    assert.equal(evaluateL2CountSatisfaction({ collectedRatio: 1.0, countMeetsOrExceedsTarget: true, validResultScoreMean: 0.9, bottomSemanticSignal: 0.8, nextControlSignal: 0.9, noNewUniqueItems: false, obstacleDetected: false }, satPkg.package.tensors).state, "satisfied");
    assert.equal(evaluateL2CountSatisfaction({ collectedRatio: 0.4, countMeetsOrExceedsTarget: false, validResultScoreMean: 0.85, bottomSemanticSignal: 0.9, nextControlSignal: 0.9, noNewUniqueItems: false, obstacleDetected: false }, satPkg.package.tensors).state, "continue_collecting");
    assert.equal(evaluateL2CountSatisfaction({ collectedRatio: 0.6, countMeetsOrExceedsTarget: false, validResultScoreMean: 0.85, bottomSemanticSignal: 0.95, nextControlSignal: 0.05, noNewUniqueItems: true, obstacleDetected: false }, satPkg.package.tensors).state, "unsatisfied_reached_end");
    assert.equal(evaluateL2CountSatisfaction({ collectedRatio: 0.2, countMeetsOrExceedsTarget: false, validResultScoreMean: 0.5, bottomSemanticSignal: 0.1, nextControlSignal: 0.0, noNewUniqueItems: true, obstacleDetected: true }, satPkg.package.tensors).state, "blocked_obstacle");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sampleHumanPacingStep and sampleJitteredPointerPath stay within configured bounds", () => {
  let seed = 42;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  const cfg = {
    ...DEFAULT_L2_HUMAN_PACING_CONFIG,
    paginationDelayMsRange: [1000, 2500],
    actionDelayMsRange: [200, 600],
    scrollJitterPxRange: [-100, 150],
    pointerJitterPx: 12,
    pointerPathSteps: 4,
  };

  for (let i = 0; i < 20; i += 1) {
    const s = sampleHumanPacingStep(cfg, rng);
    assert.ok(s.paginationDelayMs >= 1000 && s.paginationDelayMs <= 2500);
    assert.ok(s.actionDelayMs >= 200 && s.actionDelayMs <= 600);
    assert.ok(s.scrollJitterPx >= -100 && s.scrollJitterPx <= 150);
    assert.ok(Math.abs(s.pointerOffsetX) <= 12);
    assert.ok(Math.abs(s.pointerOffsetY) <= 12);
  }

  const path = sampleJitteredPointerPath({ x: 100, y: 100 }, { x: 400, y: 500 }, cfg, rng);
  assert.equal(path.length, 4);
  assert.ok(Math.abs(path[3].x - 400) <= 5);
  assert.ok(Math.abs(path[3].y - 500) <= 5);
});
