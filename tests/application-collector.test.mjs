import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openNativeCollectorModelBundle } from "../application/browser-collector/native-model-bundle.mjs";
import { runCollectorPipeline } from "../application/browser-collector/nodes.mjs";

const RELEASE_BIN_DIR = "/Volumes/extension/playground/nnanything-runs/browser-training-20261127/release-models-bin";

test("application collector pipeline runs Stage 1 & Stage 2 via Rust nn-infer and writes structured dirs/JSON", async () => {
  const outRoot = await mkdtemp(join(tmpdir(), "app-collector-test-"));
  const bundle = await openNativeCollectorModelBundle(RELEASE_BIN_DIR);
  try {
    let currentUrl = "https://s.weibo.com/";
    let detailObs = 0;

    const driver = {
      async goto(url) {
        currentUrl = url;
        return { ok: true, url };
      },
      async observeSearchPage() {
        return {
          url: currentUrl,
          obstacleDetected: false,
          scrollY: 1200,
          viewportHeight: 800,
          scrollHeight: 2000,
          historyLength: 2,
          hasExplicitEndCue: false,
          searchInputs: [{ inputRef: "input-0", foregroundVisible: true, scoreHint: 10 }],
          links: [
            {
              linkRef: "link-1",
              href: "https://weibo.com/123456/PostA",
              text: "AI Post Alpha",
              cardId: "card-1",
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
          ],
          paginationCandidates: [],
        };
      },
      async submitSearch() {
        currentUrl = "https://s.weibo.com/weibo?q=AI";
        return { ok: true };
      },
      async scrollBy() {},
      async clickPagination() {
        return false;
      },
      async observeDetailPage() {
        detailObs += 1;
        return {
          url: currentUrl,
          obstacleDetected: false,
          scrollY: 800,
          viewportHeight: 800,
          scrollHeight: detailObs === 1 ? 1200 : 1200,
          hasEndOfCommentsCue: true,
          hasLoadingSpinner: false,
          mainContent: {
            title: "AI Post Alpha",
            author: "Alice",
            bodyText: "Full article body text",
            images: ["https://cdn.example.com/pic1.jpg"],
            videos: ["https://cdn.example.com/vid1.mp4"],
          },
          commentCandidates: [
            {
              blockRef: "c-1",
              commentKey: "Alice::Great",
              author: "Alice",
              text: "Author reply comment",
              parentKey: null,
              foregroundVisible: true,
              inCommentRegion: true,
              afterMainContent: true,
              inRepeatedItemList: true,
              hasAuthorOrAvatarSibling: true,
              hasTimestampOrLikeSibling: true,
              inNavOrRecommendOrAd: false,
              textLenBand: 2,
              indentDepthBand: 0,
              roleFeatures: {
                nestingDepthBand: 0,
                indentedFromPrevious: false,
                insideReplySubContainer: false,
                hasReplyToTargetCue: false,
                authorMatchesPostAuthor: true,
                hasExplicitOpBadge: true,
              },
            },
          ],
          commentControls: [],
        };
      },
      async clickDetailControl() {
        return false;
      },
      async downloadMedia(urls, targetDir, opts) {
        const saved = [];
        for (let i = 0; i < urls.length; i += 1) {
          const p = join(targetDir, `${opts.prefix}_${i + 1}${opts.fallbackExt}`);
          await writeFile(p, "mock-bytes");
          saved.push({ cdnUrl: urls[i], localPath: p, ok: true, bytes: 10 });
        }
        return saved;
      },
    };

    const delivery = await runCollectorPipeline(
      {
        pageUrl: "https://s.weibo.com/",
        keyword: "人工智能",
        targetLinkCount: 1,
        outputRoot: outRoot,
        date: "2026-11-28",
        pacingConfig: { paginationDelayMsRange: [0, 0], actionDelayMsRange: [0, 0], scrollJitterPxRange: [0, 0], pointerJitterPx: 0, pointerPathSteps: 2 },
        detail: { enabled: true, targetCommentCount: 5, fetchImages: true, fetchVideos: false },
      },
      driver,
      bundle,
    );

    assert.equal(delivery.platform, "weibo");
    assert.equal(delivery.date, "2026-11-28");
    assert.ok(delivery.runDir.endsWith("/人工智能/weibo/2026-11-28"));
    assert.equal(delivery.collectedLinks, 1);
    assert.equal(delivery.posts.length, 1);
    assert.equal(delivery.posts[0].downloadedImageCount, 1);
    assert.equal(delivery.posts[0].videoCdnCount, 1);
    assert.equal(delivery.posts[0].downloadedVideoCount, 0);

    const postJson = JSON.parse(await readFile(delivery.posts[0].contentJsonPath, "utf8"));
    assert.equal(postJson.opReplyCount, 1);
    assert.deepEqual(postJson.media.videoCdnUrls, ["https://cdn.example.com/vid1.mp4"]);
    assert.equal(postJson.media.downloadedVideos.length, 0);
    await stat(delivery.stageJsonPaths.stage1SearchJson);
    await stat(delivery.stageJsonPaths.stage2SummaryJson);
    await stat(delivery.stageJsonPaths.pipelineDeliveryJson);
  } finally {
    bundle.close();
    await rm(outRoot, { recursive: true, force: true });
  }
});
