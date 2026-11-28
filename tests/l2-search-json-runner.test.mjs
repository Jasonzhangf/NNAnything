import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runL2SearchToJson } from "nnanything/browser-search";
import {
  L2_COUNT_SATISFACTION_ENCODER_VERSION,
  L2_DEDUP_ENCODER_VERSION,
  L2_PAGE_BOTTOM_ENCODER_VERSION,
  buildL2CountSatisfactionGroup,
  buildL2DedupGroup,
  buildL2PageActionGroup,
  buildL2PageBottomGroup,
  buildL2PaginationGroup,
  buildL2ResultLinksGroup,
  trainL2PaginationSelector,
  trainL2ResultLinksSelector,
  trainL2SearchPageActionPolicy,
  trainL2SemanticGroupUnit,
} from "nnanything/training";

async function buildTestModels(dir) {
  await writeFile(join(dir, "thresholds.json"), JSON.stringify({ minProb: 0.45, minMargin: 0.05 }));
  await writeFile(join(dir, "missing.json"), JSON.stringify({ schema: "nnanything.unified.missing-mode.v1" }));
  const resources = {
    thresholdsRef: "thresholds.json",
    thresholdsSchema: "nnanything.feature-thresholds.v1",
    missingModeTableRef: "missing.json",
    missingModeSchema: "nnanything.unified.missing-mode.v1",
  };

  const links = await trainL2ResultLinksSelector({
    trainGroups: [
      buildL2ResultLinksGroup("lg", [
        {
          linkRef: "pos",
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
        },
        {
          linkRef: "neg",
          href: "https://example.com/nav",
          foregroundVisible: true,
          intersectsViewport: true,
          inMainOrContentRegion: false,
          inNavOrHeaderOrFooter: true,
          inRepeatedListItem: false,
          hasQueryTokenMatch: false,
          textLenBand: 1,
          hasAdjacentSnippetText: false,
          isPaginationOrControlLink: false,
          isExternalOrAdLike: true,
          depthBand: "shallow",
          multiAnchorPageChanged: true,
          noNewObstacleOverlay: true,
        },
      ], ["pos"]),
    ],
    packageOutPath: join(dir, "links.json"),
    resources,
    maxEpochs: 120,
  });

  const pag = await trainL2PaginationSelector({
    trainGroups: [
      buildL2PaginationGroup("pg", [
        { controlRef: "next", foregroundVisible: true, isButtonOrLink: true, inPaginationContainer: true, inNavOrHeader: false, hasNextCue: true, hasPrevCue: false, isNumericPageLink: false, isDisabledOrCurrent: false, nearBottomOfResults: true, textLenBand: 1 },
        { controlRef: "prev", foregroundVisible: true, isButtonOrLink: true, inPaginationContainer: true, inNavOrHeader: false, hasNextCue: false, hasPrevCue: true, isNumericPageLink: false, isDisabledOrCurrent: true, nearBottomOfResults: true, textLenBand: 1 },
      ], ["next"]),
    ],
    packageOutPath: join(dir, "pag.json"),
    resources,
    maxEpochs: 120,
  });

  const dedup = await trainL2SemanticGroupUnit({
    trainGroups: [
      buildL2DedupGroup("dd-1", { exactHrefMatch: true, samePathIgnoringQueryAndHash: true, sameNormalizedTitleText: true, sameParentCardOrPost: true, onlyTrackingParamsDiffer: false }, "duplicate"),
      buildL2DedupGroup("dd-2", { exactHrefMatch: false, samePathIgnoringQueryAndHash: false, sameNormalizedTitleText: false, sameParentCardOrPost: false, onlyTrackingParamsDiffer: false }, "distinct"),
    ],
    packageOutPath: join(dir, "dedup.json"),
    resources,
    route: { domain: "browser", decisionKind: "R" },
    encoderVersion: L2_DEDUP_ENCODER_VERSION,
    modelId: "test-dedup",
    maxEpochs: 120,
  });

  const bottom = await trainL2SemanticGroupUnit({
    trainGroups: [
      buildL2PageBottomGroup("bt-y", { scrollProgressRatio: 0.98, scrollHeightChangedAfterScroll: false, hasEndOfListCue: false, hasLoadingSpinner: false, nearBottomPaginationVisible: true, newItemsAfterLastScroll: false }, "at_bottom"),
      buildL2PageBottomGroup("bt-n", { scrollProgressRatio: 0.3, scrollHeightChangedAfterScroll: true, hasEndOfListCue: false, hasLoadingSpinner: false, nearBottomPaginationVisible: false, newItemsAfterLastScroll: true }, "not_at_bottom"),
    ],
    packageOutPath: join(dir, "bottom.json"),
    resources,
    route: { domain: "browser", decisionKind: "E" },
    encoderVersion: L2_PAGE_BOTTOM_ENCODER_VERSION,
    modelId: "test-bottom",
    maxEpochs: 120,
  });

  const countSat = await trainL2SemanticGroupUnit({
    trainGroups: [
      buildL2CountSatisfactionGroup("cs-s", { collectedRatio: 1, countMeetsOrExceedsTarget: true, validResultScoreMean: 0.9, bottomSemanticSignal: 0.9, nextControlSignal: 0.9, noNewUniqueItems: false, obstacleDetected: false }, "satisfied"),
      buildL2CountSatisfactionGroup("cs-c", { collectedRatio: 0.5, countMeetsOrExceedsTarget: false, validResultScoreMean: 0.9, bottomSemanticSignal: 0.9, nextControlSignal: 0.9, noNewUniqueItems: false, obstacleDetected: false }, "continue_collecting"),
      buildL2CountSatisfactionGroup("cs-e", { collectedRatio: 0.5, countMeetsOrExceedsTarget: false, validResultScoreMean: 0.9, bottomSemanticSignal: 0.95, nextControlSignal: 0.05, noNewUniqueItems: true, obstacleDetected: false }, "unsatisfied_reached_end"),
      buildL2CountSatisfactionGroup("cs-o", { collectedRatio: 0.1, countMeetsOrExceedsTarget: false, validResultScoreMean: 0.5, bottomSemanticSignal: 0.1, nextControlSignal: 0.05, noNewUniqueItems: true, obstacleDetected: true }, "blocked_obstacle"),
    ],
    packageOutPath: join(dir, "count.json"),
    resources,
    route: { domain: "browser", decisionKind: "E" },
    encoderVersion: L2_COUNT_SATISFACTION_ENCODER_VERSION,
    modelId: "test-count",
    maxEpochs: 160,
  });

  const action = await trainL2SearchPageActionPolicy({
    trainGroups: [
      buildL2PageActionGroup("ac-s", { targetReached: true, itemsAddedThisPageBand: 1, itemsAddedLastExpandBand: 0, scrollRatioBand: 2, bottomSemanticSignal: 0.9, nextControlSignal: 0.9, prevControlAvailable: false, arrivedNewPage: false, obstacleDetected: false }, "stop_satisfied"),
      buildL2PageActionGroup("ac-n", { targetReached: false, itemsAddedThisPageBand: 1, itemsAddedLastExpandBand: 0, scrollRatioBand: 2, bottomSemanticSignal: 0.9, nextControlSignal: 0.9, prevControlAvailable: false, arrivedNewPage: false, obstacleDetected: false }, "seek_next_page"),
      buildL2PageActionGroup("ac-e", { targetReached: false, itemsAddedThisPageBand: 0, itemsAddedLastExpandBand: 0, scrollRatioBand: 2, bottomSemanticSignal: 0.95, nextControlSignal: 0.05, prevControlAvailable: true, arrivedNewPage: false, obstacleDetected: false }, "stop_reached_end"),
      buildL2PageActionGroup("ac-o", { targetReached: false, itemsAddedThisPageBand: 0, itemsAddedLastExpandBand: 0, scrollRatioBand: 0, bottomSemanticSignal: 0.1, nextControlSignal: 0.05, prevControlAvailable: false, arrivedNewPage: false, obstacleDetected: true }, "stop_obstacle"),
    ],
    packageOutPath: join(dir, "action.json"),
    resources,
    maxEpochs: 200,
  });

  return {
    linksTensors: links.package.tensors,
    paginationTensors: pag.package.tensors,
    dedupTensors: dedup.package.tensors,
    bottomTensors: bottom.package.tensors,
    countSatisfactionTensors: countSat.package.tensors,
    pageActionTensors: action.package.tensors,
  };
}

test("runL2SearchToJson handles error page, obstacle, and end-to-end JSON collection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "l2-json-runner-"));
  try {
    const models = await buildTestModels(dir);

    // 1) Invalid URL -> navigation_error
    const badUrl = await runL2SearchToJson(
      { pageUrl: "not-a-url", keyword: "test", targetLinkCount: 2 },
      {
        goto: async () => ({ ok: true, url: "" }),
        observe: async () => { throw new Error("should not observe"); },
        submitSearch: async () => ({ ok: true }),
        scrollBy: async () => {},
        clickPagination: async () => false,
      },
      models,
    );
    assert.equal(badUrl.status, "navigation_error");
    assert.equal(badUrl.collectedCount, 0);

    // 2) Error page (404 / no search box) -> unsearchable_page
    const errPage = await runL2SearchToJson(
      { pageUrl: "https://example.com/404", keyword: "test", targetLinkCount: 2 },
      {
        goto: async (url) => ({ ok: true, url }),
        observe: async (url) => ({
          url: "https://example.com/404",
          httpStatus: 404,
          isErrorPage: true,
          obstacleDetected: false,
          scrollY: 0,
          viewportHeight: 800,
          scrollHeight: 800,
          historyLength: 1,
          hasExplicitEndCue: false,
          searchInputs: [],
          links: [],
          paginationCandidates: [],
        }),
        submitSearch: async () => ({ ok: true }),
        scrollBy: async () => {},
        clickPagination: async () => false,
      },
      models,
    );
    assert.equal(errPage.status, "unsearchable_page");
    assert.equal(errPage.links.length, 0);

    // 3) Valid page with search box + pagination + duplicate link -> satisfied JSON
    let pageNum = 1;
    let obsCount = 0;
    const okRes = await runL2SearchToJson(
      { pageUrl: "https://example.com/", keyword: "AI", targetLinkCount: 2, pacingConfig: { paginationDelayMsRange: [0, 0], actionDelayMsRange: [0, 0], scrollJitterPxRange: [0, 0], pointerJitterPx: 0, pointerPathSteps: 2 } },
      {
        goto: async (url) => ({ ok: true, url }),
        observe: async () => {
          obsCount += 1;
          const makeLink = (ref, href, text) => ({
            linkRef: ref,
            href,
            text,
            cardId: ref,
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
          return {
            url: `https://example.com/search?q=AI&page=${pageNum}`,
            obstacleDetected: false,
            scrollY: obsCount % 2 === 0 ? 1200 : 0,
            viewportHeight: 800,
            scrollHeight: 2000,
            historyLength: pageNum,
            hasExplicitEndCue: false,
            searchInputs: [{ inputRef: "search-1", foregroundVisible: true, scoreHint: 4.5 }],
            links: pageNum === 1
              ? [makeLink("l1", "https://example.com/item/1", "AI item 1")]
              : [
                  makeLink("l1-dup", "https://example.com/item/1", "AI item 1"),
                  makeLink("l2", "https://example.com/item/2", "AI item 2"),
                ],
            paginationCandidates: [
              { controlRef: "next", foregroundVisible: true, isButtonOrLink: true, inPaginationContainer: true, inNavOrHeader: false, hasNextCue: true, hasPrevCue: false, isNumericPageLink: false, isDisabledOrCurrent: false, nearBottomOfResults: true, textLenBand: 1 },
            ],
          };
        },
        submitSearch: async () => ({ ok: true }),
        scrollBy: async () => {},
        clickPagination: async () => { pageNum = 2; return true; },
      },
      models,
    );
    assert.equal(okRes.schema, "nnanything.l2-search-result-links.v1");
    assert.equal(okRes.status, "satisfied");
    assert.equal(okRes.collectedCount, 2);
    assert.deepEqual(okRes.links.map((l) => l.href), [
      "https://example.com/item/1",
      "https://example.com/item/2",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
