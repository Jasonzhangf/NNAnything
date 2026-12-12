import { connectNativeInferHttpClient, startNativeInferHttpServer } from "../native-infer-client.mjs";

/**
 * Thin CLI REST client sharing the standalone `nn-infer --http` server
 * and Rust adaptive preprocessing with the browser application layer.
 * Carries zero local feature encoding and zero model weights.
 */
export function createCliNativeInferClient(baseUrl, modelName) {
  const client = connectNativeInferHttpClient(baseUrl);
  return {
    baseUrl: client.baseUrl,
    health: () => client.health(),
    listModels: () => client.listModels(),
    decideCommand(payload) {
      return client.decide(modelName, payload);
    },
    scoreCandidates(vectors64) {
      return client.scoreBatch(modelName, vectors64);
    },
  };
}

export { startNativeInferHttpServer };
