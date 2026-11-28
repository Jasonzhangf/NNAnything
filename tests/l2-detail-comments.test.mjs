import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  L2_COMMENT_ACTION_ENCODER_VERSION,
  L2_COMMENT_BLOCK_ENCODER_VERSION,
  L2_COMMENT_BOTTOM_ENCODER_VERSION,
  L2_COMMENT_CONTROL_ENCODER_VERSION,
  L2_COMMENT_ROLE_ENCODER_VERSION,
  buildL2CommentActionGroup,
  buildL2CommentBlockGroup,
  buildL2CommentBottomGroup,
  buildL2CommentControlGroup,
  buildL2CommentRoleGroup,
  classifyL2CommentControl,
  classifyL2CommentRole,
  decideL2CommentAction,
  evaluateL2CommentBottom,
  runL2DetailCommentsToJson,
  scoreL2CommentBlocks,
  trainL2DetailCommentUnit,
} from "nnanything/training";

test("Stage 2 comment units train, reload, classify hierarchy/OP, expand/load controls, bottom, and run E2E JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "l2-detail-comments-"));
  try {
    await writeFile(join(dir, "thresholds.json"), JSON.stringify({ minProb: 0.45, minMargin: 0.05 }));
    await writeFile(join(dir, "missing.json"), JSON.stringify({ schema: "nnanything.unified.missing-mode.v1" }));
    const resources = {
      thresholdsRef: "thresholds.json",
      thresholdsSchema: "nnanything.feature-thresholds.v1",
      missingModeTableRef: "missing.json",
      missingModeSchema: "nnanything.unified.missing-mode.v1",
    };

    const blockPkg = await trainL2DetailCommentUnit({
      trainGroups: [
        buildL2CommentBlockGroup("cb", [
          { blockRef: "c1", foregroundVisible: true, inCommentRegion: true, afterMainContent: true, inRepeatedItemList: true, hasAuthorOrAvatarSibling: true, hasTimestampOrLikeSibling: true, inNavOrRecommendOrAd: false, textLenBand: 2, indentDepthBand: 0 },
          { blockRef: "ad1", foregroundVisible: true, inCommentRegion: false, afterMainContent: true, inRepeatedItemList: false, hasAuthorOrAvatarSibling: false, hasTimestampOrLikeSibling: false, inNavOrRecommendOrAd: true, textLenBand: 1, indentDepthBand: 0 },
        ], ["c1"]),
      ],
      packageOutPath: join(dir, "block.json"),
      resources,
      route: { domain: "browser", decisionKind: "R" },
      encoderVersion: L2_COMMENT_BLOCK_ENCODER_VERSION,
      modelId: "test-comment-block",
      mode: "ranking",
      maxEpochs: 120,
    });
    assert.equal(blockPkg.reloadVerified, true);

    const rolePkg = await trainL2DetailCommentUnit({
      trainGroups: [
        buildL2CommentRoleGroup("r1", { nestingDepthBand: 0, indentedFromPrevious: false, insideReplySubContainer: false, hasReplyToTargetCue: false, authorMatchesPostAuthor: false, hasExplicitOpBadge: false }, "top_level_comment"),
        buildL2CommentRoleGroup("r2", { nestingDepthBand: 1, indentedFromPrevious: true, insideReplySubContainer: true, hasReplyToTargetCue: true, authorMatchesPostAuthor: false, hasExplicitOpBadge: false }, "nested_reply"),
        buildL2CommentRoleGroup("r3", { nestingDepthBand: 0, indentedFromPrevious: false, insideReplySubContainer: false, hasReplyToTargetCue: false, authorMatchesPostAuthor: true, hasExplicitOpBadge: true }, "op_top_level_comment"),
        buildL2CommentRoleGroup("r4", { nestingDepthBand: 1, indentedFromPrevious: true, insideReplySubContainer: true, hasReplyToTargetCue: true, authorMatchesPostAuthor: true, hasExplicitOpBadge: true }, "op_nested_reply"),
      ],
      packageOutPath: join(dir, "role.json"),
      resources,
      route: { domain: "browser", decisionKind: "R" },
      encoderVersion: L2_COMMENT_ROLE_ENCODER_VERSION,
      modelId: "test-comment-role",
      maxEpochs: 180,
    });
    assert.equal(classifyL2CommentRole({ nestingDepthBand: 1, indentedFromPrevious: true, insideReplySubContainer: true, hasReplyToTargetCue: true, authorMatchesPostAuthor: true, hasExplicitOpBadge: true }, rolePkg.package.tensors).isOpReply, true);
    assert.equal(classifyL2CommentRole({ nestingDepthBand: 0, indentedFromPrevious: false, insideReplySubContainer: false, hasReplyToTargetCue: false, authorMatchesPostAuthor: false, hasExplicitOpBadge: false }, rolePkg.package.tensors).level, 1);

    const ctrlPkg = await trainL2DetailCommentUnit({
      trainGroups: [
        buildL2CommentControlGroup("k1", { foregroundVisible: true, isEnabled: true, insideCommentRegion: true, insideSingleCommentThread: true, hasExpandRepliesCue: true, hasLoadMoreCommentsCue: false, hasNextPageCue: false, isNumericPageLink: false }, "expand_replies"),
        buildL2CommentControlGroup("k2", { foregroundVisible: true, isEnabled: true, insideCommentRegion: true, insideSingleCommentThread: false, hasExpandRepliesCue: false, hasLoadMoreCommentsCue: true, hasNextPageCue: false, isNumericPageLink: false }, "load_more_comments"),
        buildL2CommentControlGroup("k3", { foregroundVisible: true, isEnabled: true, insideCommentRegion: true, insideSingleCommentThread: false, hasExpandRepliesCue: false, hasLoadMoreCommentsCue: false, hasNextPageCue: true, isNumericPageLink: false }, "next_comment_page"),
        buildL2CommentControlGroup("k4", { foregroundVisible: true, isEnabled: true, insideCommentRegion: false, insideSingleCommentThread: false, hasExpandRepliesCue: false, hasLoadMoreCommentsCue: false, hasNextPageCue: false, isNumericPageLink: false }, "non_comment_control"),
      ],
      packageOutPath: join(dir, "ctrl.json"),
      resources,
      route: { domain: "browser", decisionKind: "R" },
      encoderVersion: L2_COMMENT_CONTROL_ENCODER_VERSION,
      modelId: "test-comment-ctrl",
      maxEpochs: 160,
    });
    assert.equal(classifyL2CommentControl({ foregroundVisible: true, isEnabled: true, insideCommentRegion: true, insideSingleCommentThread: true, hasExpandRepliesCue: true, hasLoadMoreCommentsCue: false, hasNextPageCue: false, isNumericPageLink: false }, ctrlPkg.package.tensors).kind, "expand_replies");

    const bottomPkg = await trainL2DetailCommentUnit({
      trainGroups: [
        buildL2CommentBottomGroup("b1", { scrollProgressRatio: 0.98, commentHeightGrewAfterScroll: false, newCommentsAfterScroll: false, hasEndOfCommentsCue: true, hasLoadingSpinner: false, hasMoreOrNextControlVisible: false }, "at_comment_bottom"),
        buildL2CommentBottomGroup("b2", { scrollProgressRatio: 0.35, commentHeightGrewAfterScroll: true, newCommentsAfterScroll: true, hasEndOfCommentsCue: false, hasLoadingSpinner: false, hasMoreOrNextControlVisible: true }, "not_at_comment_bottom"),
      ],
      packageOutPath: join(dir, "bottom.json"),
      resources,
      route: { domain: "browser", decisionKind: "E" },
      encoderVersion: L2_COMMENT_BOTTOM_ENCODER_VERSION,
      modelId: "test-comment-bottom",
      maxEpochs: 120,
    });
    assert.equal(evaluateL2CommentBottom({ scrollProgressRatio: 0.96, commentHeightGrewAfterScroll: false, newCommentsAfterScroll: false, hasEndOfCommentsCue: true, hasLoadingSpinner: false, hasMoreOrNextControlVisible: false }, bottomPkg.package.tensors).atCommentBottom, true);

    const actionPkg = await trainL2DetailCommentUnit({
      trainGroups: [
        buildL2CommentActionGroup("a1", { targetReached: true, expandableReplyCountBand: 0, hasLoadMoreOrNextControl: false, commentsAddedThisStepBand: 1, bottomSemanticSignal: 0.8, hasEndOfCommentsCue: false, obstacleDetected: false }, "stop_satisfied"),
        buildL2CommentActionGroup("a2", { targetReached: false, expandableReplyCountBand: 1, hasLoadMoreOrNextControl: false, commentsAddedThisStepBand: 1, bottomSemanticSignal: 0.4, hasEndOfCommentsCue: false, obstacleDetected: false }, "expand_replies"),
        buildL2CommentActionGroup("a3", { targetReached: false, expandableReplyCountBand: 0, hasLoadMoreOrNextControl: true, commentsAddedThisStepBand: 1, bottomSemanticSignal: 0.9, hasEndOfCommentsCue: false, obstacleDetected: false }, "click_load_more_or_next"),
        buildL2CommentActionGroup("a4", { targetReached: false, expandableReplyCountBand: 0, hasLoadMoreOrNextControl: false, commentsAddedThisStepBand: 1, bottomSemanticSignal: 0.2, hasEndOfCommentsCue: false, obstacleDetected: false }, "scroll_comments"),
        buildL2CommentActionGroup("a5", { targetReached: false, expandableReplyCountBand: 0, hasLoadMoreOrNextControl: false, commentsAddedThisStepBand: 0, bottomSemanticSignal: 0.95, hasEndOfCommentsCue: true, obstacleDetected: false }, "stop_reached_end"),
        buildL2CommentActionGroup("a6", { targetReached: false, expandableReplyCountBand: 0, hasLoadMoreOrNextControl: false, commentsAddedThisStepBand: 0, bottomSemanticSignal: 0.1, hasEndOfCommentsCue: false, obstacleDetected: true }, "stop_obstacle"),
      ],
      packageOutPath: join(dir, "action.json"),
      resources,
      route: { domain: "browser", decisionKind: "A" },
      encoderVersion: L2_COMMENT_ACTION_ENCODER_VERSION,
      modelId: "test-comment-action",
      maxEpochs: 200,
    });
    assert.equal(decideL2CommentAction({ targetReached: false, expandableReplyCountBand: 1, hasLoadMoreOrNextControl: false, commentsAddedThisStepBand: 1, bottomSemanticSignal: 0.4, hasEndOfCommentsCue: false, obstacleDetected: false }, actionPkg.package.tensors).action, "expand_replies");

    // E2E runL2DetailCommentsToJson with reply expansion
    let expanded = false;
    const out = await runL2DetailCommentsToJson(
      { detailUrl: "https://example.com/post/1", targetCommentCount: 2, pacingConfig: { paginationDelayMsRange: [0, 0], actionDelayMsRange: [0, 0], scrollJitterPxRange: [0, 0], pointerJitterPx: 0, pointerPathSteps: 2 } },
      {
        goto: async (url) => ({ ok: true, url }),
        observe: async () => ({
          url: "https://example.com/post/1",
          obstacleDetected: false,
          scrollY: 400,
          viewportHeight: 800,
          scrollHeight: expanded ? 1800 : 1200,
          hasEndOfCommentsCue: false,
          hasLoadingSpinner: false,
          mainContent: { title: "AI Post", author: "Alice", bodyText: "Post body", images: ["https://example.com/a.jpg"], videos: ["https://example.com/v.mp4"] },
          commentCandidates: [
            {
              blockRef: "c1", commentKey: "k1", author: "Bob", text: "Top comment", parentKey: null,
              foregroundVisible: true, inCommentRegion: true, afterMainContent: true, inRepeatedItemList: true, hasAuthorOrAvatarSibling: true, hasTimestampOrLikeSibling: true, inNavOrRecommendOrAd: false, textLenBand: 2, indentDepthBand: 0,
              roleFeatures: { nestingDepthBand: 0, indentedFromPrevious: false, insideReplySubContainer: false, hasReplyToTargetCue: false, authorMatchesPostAuthor: false, hasExplicitOpBadge: false },
            },
            ...(expanded ? [{
              blockRef: "c2", commentKey: "k2", author: "Alice", text: "Thanks Bob!", parentKey: "k1",
              foregroundVisible: true, inCommentRegion: true, afterMainContent: true, inRepeatedItemList: true, hasAuthorOrAvatarSibling: true, hasTimestampOrLikeSibling: true, inNavOrRecommendOrAd: false, textLenBand: 2, indentDepthBand: 1,
              roleFeatures: { nestingDepthBand: 1, indentedFromPrevious: true, insideReplySubContainer: true, hasReplyToTargetCue: true, authorMatchesPostAuthor: true, hasExplicitOpBadge: true },
            }] : []),
          ],
          commentControls: expanded ? [] : [{
            controlRef: "exp-1", label: "展开1条回复",
            foregroundVisible: true, isEnabled: true, insideCommentRegion: true, insideSingleCommentThread: true, hasExpandRepliesCue: true, hasLoadMoreCommentsCue: false, hasNextPageCue: false, isNumericPageLink: false,
          }],
        }),
        scrollBy: async () => {},
        clickControl: async () => { expanded = true; return true; },
      },
      {
        commentBlockTensors: blockPkg.package.tensors,
        commentRoleTensors: rolePkg.package.tensors,
        commentControlTensors: ctrlPkg.package.tensors,
        commentBottomTensors: bottomPkg.package.tensors,
        commentActionTensors: actionPkg.package.tensors,
      },
    );

    assert.equal(out.schema, "nnanything.l2-detail-comments.v1");
    assert.equal(out.status, "satisfied");
    assert.equal(out.totalCommentsCollected, 2);
    assert.equal(out.topLevelCount, 1);
    assert.equal(out.nestedReplyCount, 1);
    assert.equal(out.opReplyCount, 1);
    assert.equal(out.commentProgress.expandedReplyCount, 1);
    assert.equal(out.mainContent.images.length, 1);
    assert.equal(out.mainContent.videos.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
