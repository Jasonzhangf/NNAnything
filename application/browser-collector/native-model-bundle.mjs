import {
  connectNativeInferHttpClient,
  startNativeInferHttpServer,
} from "../native-infer-client.mjs";

/**
 * Pure thin application client over Rust `nn-infer --http` adaptive `/decide` endpoints.
 * Zero 64-dim encoding logic and zero model weights live in JS.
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
      const res = await server.decide("l2-links-candidate-r3", {
        candidates: visible,
        minScore,
      });
      const byRef = new Map(visible.map((c) => [c.linkRef, c]));
      return res.selected.map((s) => ({ ...byRef.get(s.linkRef), score: s.score }));
    },

    judgeDuplicate(pairInput) {
      return server.decide("l2-dedup", { state: pairInput });
    },

    evaluatePageBottom(input) {
      return server.decide("l2-bottom", { state: input });
    },

    async evaluatePageProgress(snap, prevState) {
      const visibleCands = snap.paginationCandidates.filter((c) => c.foregroundVisible === true);
      let nextControlRef = null;
      let prevControlRef = null;
      if (visibleCands.length > 0) {
        const res = await server.decide("l2-pagination-r2", { candidates: visibleCands });
        const scoreByRef = new Map(res.scored.map((s) => [s.controlRef, s.score]));
        let bestNext = -Infinity;
        for (const c of visibleCands) {
          const sc = scoreByRef.get(c.controlRef) ?? -Infinity;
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

    evaluateCountSatisfaction(input) {
      return server.decide("l2-count-sat-r2", { state: input });
    },

    decidePageAction(state) {
      return server.decide("l2-page-action-r3", { state });
    },

    async scoreCommentBlocks(candidates, minScore = 0.5) {
      const visible = candidates.filter((c) => c.foregroundVisible === true);
      if (visible.length === 0) return [];
      const res = await server.decide("l2-comment-block", { candidates: visible, minScore });
      const byRef = new Map(visible.map((c) => [c.blockRef, c]));
      return res.selected.map((s) => ({ ...byRef.get(s.blockRef), score: s.score }));
    },

    async classifyCommentRoles(roleInputs) {
      if (roleInputs.length === 0) return [];
      const res = await server.decide("l2-comment-role", { inputs: roleInputs });
      return res.roles;
    },

    async classifyCommentControls(controls) {
      if (controls.length === 0) return [];
      const res = await server.decide("l2-comment-control-r2", { controls });
      const kindByRef = new Map(res.controls.map((c) => [c.controlRef, c.kind]));
      return controls.map((c) => ({ ...c, kind: kindByRef.get(c.controlRef) ?? "non_comment_control" }));
    },

    evaluateCommentBottom(input) {
      return server.decide("l2-comment-bottom", { state: input });
    },

    decideCommentAction(state) {
      return server.decide("l2-comment-action", { state });
    },

    async classifyDetailContentBlocks(blocks) {
      if (!blocks || blocks.length === 0) return [];
      const res = await server.decide("l2-detail-content-block", { blocks });
      return res.blocks;
    },

    close() {
      if (!isHttp && typeof server.close === "function") {
        server.close();
      }
    },
  };
}
