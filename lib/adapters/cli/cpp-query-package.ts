import { loadUnifiedModelPackageFromFile, MODEL_INCOMPATIBLE, UnifiedModelPackageError } from "../../training/unified-model-package.js";
import {
  loadFeatureThresholdsFromFile, loadMissingModeTableFromFile, UNIFIED_FEATURE_THRESHOLDS_SCHEMA, UNIFIED_MISSING_MODE_SCHEMA,
} from "../../training/unified-thresholds.js";

export async function loadCppQueryPackage(path: string, expectedModel: string, expectedEncoder: string,
  diagnosticVersion: string, candidateVersions: readonly string[],
  additionalProfiles: readonly { encoderVersion: string; diagnosticVersion: string; candidateVersions: readonly string[] }[] = []) {
  const loaded = await loadUnifiedModelPackageFromFile(path);
  const { modelId, encoderVersion, version, route, calibration, adoption, resources } = loaded.package;
  const profile = additionalProfiles.find(item => item.encoderVersion === encoderVersion)
    ?? { encoderVersion: expectedEncoder, diagnosticVersion, candidateVersions };
  const model = { modelId, encoderVersion, version, route, packageRef: loaded.packagePath, calibration, adoption };
  if (modelId !== expectedModel || encoderVersion !== profile.encoderVersion
    || (version !== profile.diagnosticVersion && !profile.candidateVersions.includes(version))
    || route.domain !== "cpp" || route.decisionKind !== "R"
    || calibration !== "uncalibrated" || adoption !== "not_applied"
    || resources.thresholdsSchema !== UNIFIED_FEATURE_THRESHOLDS_SCHEMA || resources.missingModeSchema !== UNIFIED_MISSING_MODE_SCHEMA) {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, `expected an isolated C++ package for ${expectedModel}`, { model });
  }
  const [thresholds] = await Promise.all([
    loadFeatureThresholdsFromFile(loaded.resolvedResources.thresholdsPath, encoderVersion),
    loadMissingModeTableFromFile(loaded.resolvedResources.missingModeTablePath),
  ]).catch((error: unknown) => {
    throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, error instanceof Error ? error.message : "invalid C++ model resources", { model });
  });
  if (thresholds.route !== "cpp/R") throw new UnifiedModelPackageError(MODEL_INCOMPATIBLE, "C++ thresholds use another route", { model });
  return { model: { ...model, diagnostic: version === profile.diagnosticVersion }, thresholds, tensors: loaded.bind().tensors };
}
