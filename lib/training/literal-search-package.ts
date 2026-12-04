import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import {
  isLiteralSearchEncoder, literalSearchSlotMap, LITERAL_SEARCH_ENCODER_VERSION, LITERAL_SEARCH_RESOURCE_SCHEMAS,
  type LiteralSearchEncoderVersion,
} from "./literal-search-encoder.js";
import { UNIFIED_INPUT_SIZE } from "./unified-forward.js";
import {
  MODEL_INCOMPATIBLE,
  UnifiedModelPackageError,
  loadUnifiedModelPackageFromFile,
  type ResolvedPackageResources,
} from "./unified-model-package.js";

export function literalSearchResources(encoderVersion: LiteralSearchEncoderVersion) {
  return Object.freeze({
    slotMap: Object.freeze({
      schema: "nnanything.cli.literal-search.slots.v1",
      encoderVersion,
      slots: literalSearchSlotMap(encoderVersion),
    }),
    thresholds: Object.freeze({
      schema: LITERAL_SEARCH_RESOURCE_SCHEMAS.thresholdsSchema,
      encoderVersion,
      exclusiveScoreMargin: 0,
    }),
    missingModeTable: Object.freeze({
      schema: LITERAL_SEARCH_RESOURCE_SCHEMAS.missingModeSchema,
      encoderVersion,
      modes: Object.freeze([]),
    }),
  });
}

export const LITERAL_SEARCH_RESOURCES = literalSearchResources(LITERAL_SEARCH_ENCODER_VERSION);

export async function validateLiteralSearchResources(resources: ResolvedPackageResources,
  encoderVersion: LiteralSearchEncoderVersion = LITERAL_SEARCH_ENCODER_VERSION) {
  if (resources.slotMapPath === null) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "literal search model requires a slot map", {});
  }
  const expectedResources = literalSearchResources(encoderVersion);
  const entries = [
    [resources.thresholdsPath, expectedResources.thresholds],
    [resources.missingModeTablePath, expectedResources.missingModeTable],
    [resources.slotMapPath, expectedResources.slotMap],
  ] as const;
  for (const [resourcePath, expected] of entries) {
    let actual: unknown;
    try {
      actual = JSON.parse(await readFile(resourcePath, "utf8"));
    } catch (error) {
      throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "cannot read literal search model resource", {
        resourcePath, cause: String(error),
      });
    }
    if (!isDeepStrictEqual(actual, expected)) {
      throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "literal search model resource mismatch", { resourcePath });
    }
  }
}

export async function loadLiteralSearchPackage(path: string) {
  const loaded = await loadUnifiedModelPackageFromFile(path);
  const { package: pkg, resolvedResources } = loaded;
  if (!isLiteralSearchEncoder(pkg.encoderVersion) || pkg.route.domain !== "cli"
    || pkg.route.decisionKind !== "A"
    || pkg.resources.thresholdsSchema !== LITERAL_SEARCH_RESOURCES.thresholds.schema
    || pkg.resources.missingModeSchema !== LITERAL_SEARCH_RESOURCES.missingModeTable.schema) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "literal search model contract mismatch", { path });
  }
  await validateLiteralSearchResources(resolvedResources, pkg.encoderVersion);
  const slots = literalSearchSlotMap(pkg.encoderVersion);
  if (pkg.tensors.W1.some((value, index) =>
    value !== 0 && slots[index % UNIFIED_INPUT_SIZE] === "reserved")) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "literal search model uses reserved input columns", { path });
  }
  return { ...loaded.bind(), encoderVersion: pkg.encoderVersion };
}
