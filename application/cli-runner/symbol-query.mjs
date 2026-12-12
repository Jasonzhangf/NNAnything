import { createCliNativeInferClient, startNativeInferHttpServer } from "./client.mjs";

/**
 * Thin application-layer symbol-table query helper backed by the shared
 * `nn-infer --http` Rust REST server (`POST /v1/models/<name>/infer`).
 * Carries zero model weights; callers pass encoded 64-dim candidate vectors
 * alongside candidateRefs and receive ranked symbol-table decisions.
 */
export async function querySymbolCandidatesViaServer(baseUrl, modelName, candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new TypeError("candidates must be a non-empty array");
  }
  const client = createCliNativeInferClient(baseUrl, modelName);
  const vectors = candidates.map((c) => c.vector);
  const scores = await client.scoreCandidates(vectors);
  if (!Array.isArray(scores) || scores.length !== candidates.length) {
    throw new Error("nn-infer score count mismatch");
  }
  let bestIndex = 0;
  for (let i = 1; i < scores.length; i += 1) {
    if (scores[i] > scores[bestIndex]) bestIndex = i;
  }
  return {
    chosen: {
      candidateRef: candidates[bestIndex].candidateRef,
      score: scores[bestIndex],
    },
    candidates: candidates.map((c, i) => ({
      candidateRef: c.candidateRef,
      score: scores[i],
    })),
  };
}

export { createCliNativeInferClient, startNativeInferHttpServer };
