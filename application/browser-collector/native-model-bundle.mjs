import {
  connectNativeInferHttpClient,
  startNativeInferHttpServer,
} from "../native-infer-client.mjs";
import {
  L2_COMMENT_ACTIONS,
  L2_COMMENT_CONTROL_KINDS,
  L2_COMMENT_ROLES,
  L2_COUNT_SATISFACTION_STATES,
  L2_DEDUP_STATES,
  L2_SEARCH_PAGE_ACTIONS,
  encodeL2CommentActionVector,
  encodeL2CommentBlockVector,
  encodeL2CommentBottomVector,
  encodeL2CommentControlVector,
  encodeL2CommentRoleVector,
  encodeL2CountSatisfactionVector,
  encodeL2DedupVector,
  encodeL2PageBottomVector,
  encodeL2PaginationControlVector,
  encodeL2ResultLinkVector,
  encodeL2SearchPageActionVector,
} from "../../dist/training.js";

function softmaxTop(options, scores) {
  let maxS = -Infinity;
  for (const s of scores) if (s > maxS) maxS = s;
  const exps = scores.map((s) => Math.exp(s - maxS));
  const sum = exps.reduce((a, b) => a + b, 0);
  return options
    .map((opt, i) => ({ opt, prob: exps[i] / sum, score: scores[i] }))
    .sort((a, b) => b.prob - a.prob);
}

/**
 * Connects to an external Rust `nn-infer --http` REST API server (if `modelDirOrUrl` starts
 * with `http://` or `https://`), or starts one managed `nn-infer --http` server for `modelDir`.
 */
export async function openNativeCollectorModelBundle(modelDirOrUrl, options = {}) {
  const isHttp = /^https?:\/\//i.test(modelDirOrUrl);
  const server = isHttp
    ? connectNativeInferHttpClient(modelDirOrUrl)
    : await startNativeInferHttpServer(modelDirOrUrl, options);

  return {
    baseUrl: server.baseUrl,

    async selectResultLinks(candidates, minScore = 0.5) {
      const visible = candidates.filter((c) => c.foregroundVisible === true);
      if (visible.length === 0) return [];
      const scores = await server.scoreBatch(
        "l2-links-candidate-r3",
        visible.map((c) => encodeL2ResultLinkVector(c)),
      );
      const selected = [];
      for (let i = 0; i < visible.length; i += 1) {
        if (scores[i] >= minScore) selected.push({ ...visible[i], score: scores[i] });
      }
      return selected.sort((a, b) => b.score - a.score);
    },

    async judgeDuplicate(pairInput) {
      const scores = await server.scoreBatch(
        "l2-dedup",
        L2_DEDUP_STATES.map((opt) => encodeL2DedupVector(pairInput, opt)),
      );
      const ranked = softmaxTop(L2_DEDUP_STATES, scores);
      return { isDuplicate: ranked[0].opt === "duplicate", probability: ranked[0].prob };
    },

    async evaluatePageBottom(input) {
      const opts = ["at_bottom", "not_at_bottom"];
      const scores = await server.scoreBatch(
        "l2-bottom",
        opts.map((o) => encodeL2PageBottomVector(input, o)),
      );
      const atRow = softmaxTop(opts, scores).find((r) => r.opt === "at_bottom");
      return { atBottom: atRow.prob >= 0.5, bottomSignal: atRow.prob };
    },

    async evaluatePageProgress(snap, prevState) {
      const visibleCands = snap.paginationCandidates.filter((c) => c.foregroundVisible === true);
      let nextControlRef = null;
      let prevControlRef = null;
      if (visibleCands.length > 0) {
        const scores = await server.scoreBatch(
          "l2-pagination-r2",
          visibleCands.map((c) => encodeL2PaginationControlVector(c)),
        );
        let bestNext = -Infinity;
        for (let i = 0; i < visibleCands.length; i += 1) {
          const c = visibleCands[i];
          const sc = scores[i];
          if (c.isDisabledOrCurrent !== true && c.hasPrevCue !== true && sc >= 0.5 && sc > bestNext) {
            bestNext = sc;
            nextControlRef = c.controlRef;
          }
          if (c.isDisabledOrCurrent !== true && c.hasPrevCue === true && prevControlRef === null) {
            prevControlRef = c.controlRef;
          }
        }
      }
      const hasNextPage = nextControlRef !== null && !snap.hasExplicitEndCue;
      const newResultHrefCount = prevState
        ? snap.links.filter((l) => !prevState.seenResultHrefs.has(l.href)).length
        : 0;
      const arrivedNewPage = Boolean(
        prevState && (snap.url !== prevState.url || newResultHrefCount > 0),
      );
      const canReturnToPreviousPage = prevControlRef !== null || snap.historyLength > 1;
      return { hasNextPage, nextControlRef, arrivedNewPage, canReturnToPreviousPage };
    },

    async evaluateCountSatisfaction(input) {
      const scores = await server.scoreBatch(
        "l2-count-sat-r2",
        L2_COUNT_SATISFACTION_STATES.map((o) => encodeL2CountSatisfactionVector(input, o)),
      );
      const ranked = softmaxTop(L2_COUNT_SATISFACTION_STATES, scores);
      return { state: ranked[0].opt, probability: ranked[0].prob };
    },

    async decidePageAction(state) {
      const scores = await server.scoreBatch(
        "l2-page-action-r3",
        L2_SEARCH_PAGE_ACTIONS.map((a) => encodeL2SearchPageActionVector(state, a)),
      );
      const ranked = softmaxTop(L2_SEARCH_PAGE_ACTIONS, scores);
      return { action: ranked[0].opt, probability: ranked[0].prob };
    },

    async scoreCommentBlocks(candidates, minScore = 0.5) {
      const visible = candidates.filter((c) => c.foregroundVisible === true);
      if (visible.length === 0) return [];
      const scores = await server.scoreBatch(
        "l2-comment-block",
        visible.map((c) => encodeL2CommentBlockVector(c)),
      );
      const out = [];
      for (let i = 0; i < visible.length; i += 1) {
        if (scores[i] >= minScore) out.push({ ...visible[i], score: scores[i] });
      }
      return out.sort((a, b) => b.score - a.score);
    },

    async classifyCommentRoles(roleInputs) {
      if (roleInputs.length === 0) return [];
      const flatVectors = [];
      for (const inp of roleInputs) {
        for (const opt of L2_COMMENT_ROLES) flatVectors.push(encodeL2CommentRoleVector(inp, opt));
      }
      const flatScores = await server.scoreBatch("l2-comment-role", flatVectors);
      const res = [];
      for (let i = 0; i < roleInputs.length; i += 1) {
        const slice = flatScores.slice(i * L2_COMMENT_ROLES.length, (i + 1) * L2_COMMENT_ROLES.length);
        const role = softmaxTop(L2_COMMENT_ROLES, slice)[0].opt;
        res.push({
          role,
          level: role === "nested_reply" || role === "op_nested_reply" ? 2 : 1,
          isOpReply: role === "op_top_level_comment" || role === "op_nested_reply",
        });
      }
      return res;
    },

    async classifyCommentControls(controls) {
      if (controls.length === 0) return [];
      const flatVectors = [];
      for (const ctrl of controls) {
        for (const opt of L2_COMMENT_CONTROL_KINDS) flatVectors.push(encodeL2CommentControlVector(ctrl, opt));
      }
      const flatScores = await server.scoreBatch("l2-comment-control-r2", flatVectors);
      const res = [];
      for (let i = 0; i < controls.length; i += 1) {
        const slice = flatScores.slice(i * L2_COMMENT_CONTROL_KINDS.length, (i + 1) * L2_COMMENT_CONTROL_KINDS.length);
        const kind = softmaxTop(L2_COMMENT_CONTROL_KINDS, slice)[0].opt;
        res.push({ ...controls[i], kind });
      }
      return res;
    },

    async evaluateCommentBottom(input) {
      const opts = ["at_comment_bottom", "not_at_comment_bottom"];
      const scores = await server.scoreBatch(
        "l2-comment-bottom",
        opts.map((o) => encodeL2CommentBottomVector(input, o)),
      );
      const atRow = softmaxTop(opts, scores).find((r) => r.opt === "at_comment_bottom");
      return { atCommentBottom: atRow.prob >= 0.5, bottomSignal: atRow.prob };
    },

    async decideCommentAction(state) {
      const scores = await server.scoreBatch(
        "l2-comment-action",
        L2_COMMENT_ACTIONS.map((a) => encodeL2CommentActionVector(state, a)),
      );
      const ranked = softmaxTop(L2_COMMENT_ACTIONS, scores);
      return { action: ranked[0].opt, probability: ranked[0].prob };
    },

    close() {
      if (!isHttp && typeof server.close === "function") {
        server.close();
      }
    },
  };
}
