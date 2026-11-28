import { readFile, writeFile } from "node:fs/promises";
import {
  UNIFIED_HIDDEN_SIZE,
  UNIFIED_INPUT_SIZE,
  UNIFIED_OUTPUT_SIZE,
  UNIFIED_PARAMETER_COUNTS,
  type UnifiedTensors,
} from "./unified-forward.js";
import {
  loadUnifiedModelPackageFromFile,
  type ModelRoute,
  type UnifiedModelPackage,
} from "./unified-model-package.js";

export const NNBIN_MAGIC = "NNBIN001";
export const NNBIN_FORMAT_VERSION = 1;
const HEADER_BYTES = 28;
const TOTAL_WEIGHT_FLOATS = UNIFIED_PARAMETER_COUNTS.total; // 8385

export interface BinaryModelMetadata {
  readonly modelId: string;
  readonly version: string;
  readonly route: ModelRoute;
  readonly encoderVersion: string;
  readonly calibrated: boolean;
  readonly candidateAdoption: string;
}

export interface ParsedBinaryModel {
  readonly formatVersion: number;
  readonly inputDim: number;
  readonly hiddenDim: number;
  readonly outputDim: number;
  readonly metadata: BinaryModelMetadata;
  readonly tensors: UnifiedTensors;
}

export function serializeUnifiedModelToBinary(pkg: UnifiedModelPackage): Uint8Array {
  const metaJson = JSON.stringify({
    modelId: pkg.modelId,
    version: pkg.version,
    route: pkg.route,
    encoderVersion: pkg.encoderVersion,
    calibrated: false,
    candidateAdoption: "not_applied",
  } satisfies BinaryModelMetadata);
  const metaBytes = Buffer.from(metaJson, "utf8");
  const weightsBytes = TOTAL_WEIGHT_FLOATS * 8;
  const buf = Buffer.allocUnsafe(HEADER_BYTES + metaBytes.length + weightsBytes);

  buf.write(NNBIN_MAGIC, 0, 8, "ascii");
  buf.writeUInt32LE(NNBIN_FORMAT_VERSION, 8);
  buf.writeUInt32LE(UNIFIED_INPUT_SIZE, 12);
  buf.writeUInt32LE(UNIFIED_HIDDEN_SIZE, 16);
  buf.writeUInt32LE(UNIFIED_OUTPUT_SIZE, 20);
  buf.writeUInt32LE(metaBytes.length, 24);
  metaBytes.copy(buf, HEADER_BYTES);

  let offset = HEADER_BYTES + metaBytes.length;
  const writeFloat64s = (vals: readonly number[]) => {
    for (let i = 0; i < vals.length; i += 1) {
      buf.writeDoubleLE(vals[i]!, offset);
      offset += 8;
    }
  };

  writeFloat64s(pkg.tensors.W1);
  writeFloat64s(pkg.tensors.b1);
  writeFloat64s(pkg.tensors.W2);
  writeFloat64s(pkg.tensors.b2);
  writeFloat64s(pkg.tensors.W3);
  writeFloat64s(pkg.tensors.b3);

  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Parse an NNBIN001 binary buffer back into metadata + UnifiedTensors. */
export function parseUnifiedModelBinary(raw: Uint8Array): ParsedBinaryModel {
  const buf = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (buf.length < HEADER_BYTES) {
    throw new RangeError("Binary model buffer too small for header");
  }
  const magic = buf.toString("ascii", 0, 8);
  if (magic !== NNBIN_MAGIC) {
    throw new TypeError(`Invalid NNBIN magic: ${magic}`);
  }
  const formatVersion = buf.readUInt32LE(8);
  if (formatVersion !== NNBIN_FORMAT_VERSION) {
    throw new TypeError(`Unsupported NNBIN format version: ${formatVersion}`);
  }
  const inputDim = buf.readUInt32LE(12);
  const hiddenDim = buf.readUInt32LE(16);
  const outputDim = buf.readUInt32LE(20);
  const metaLen = buf.readUInt32LE(24);
  const expectedTotal = HEADER_BYTES + metaLen + TOTAL_WEIGHT_FLOATS * 8;
  if (buf.length !== expectedTotal) {
    throw new RangeError(`Expected ${expectedTotal} bytes, got ${buf.length}`);
  }
  const metadata = JSON.parse(buf.toString("utf8", HEADER_BYTES, HEADER_BYTES + metaLen)) as BinaryModelMetadata;

  let offset = HEADER_BYTES + metaLen;
  const readFloat64s = (count: number): number[] => {
    const arr: number[] = [];
    for (let i = 0; i < count; i += 1) {
      arr.push(buf.readDoubleLE(offset));
      offset += 8;
    }
    return arr;
  };
  const W1 = readFloat64s(hiddenDim * inputDim);
  const b1 = readFloat64s(hiddenDim);
  const W2 = readFloat64s(hiddenDim * hiddenDim);
  const b2 = readFloat64s(hiddenDim);
  const W3 = readFloat64s(hiddenDim);
  const b3 = readFloat64s(1);

  return {
    formatVersion,
    inputDim,
    hiddenDim,
    outputDim,
    metadata,
    tensors: { W1, b1, W2, b2, W3, b3 },
  };
}

/** Compile a saved UnifiedModelPackage JSON file into an independent .nnbin release binary. */
export async function compileUnifiedModelFileToBinary(
  packageJsonPath: string,
  binaryOutPath: string,
): Promise<{ readonly binaryPath: string; readonly bytes: number; readonly metadata: BinaryModelMetadata }> {
  const loaded = await loadUnifiedModelPackageFromFile(packageJsonPath, { verifyResources: false });
  const bin = serializeUnifiedModelToBinary(loaded.package);
  await writeFile(binaryOutPath, bin);
  const parsed = parseUnifiedModelBinary(await readFile(binaryOutPath));
  return {
    binaryPath: binaryOutPath,
    bytes: bin.byteLength,
    metadata: parsed.metadata,
  };
}
