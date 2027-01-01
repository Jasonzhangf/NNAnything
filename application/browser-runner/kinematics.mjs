// Layer-1.5 Human Kinematics & Cognitive Pacing Envelope for nn-browser.
// Eliminates zero-entropy robotic metronome signatures (dead-center hits, constant
// step intervals, constant 62.5 chars/s typing, uniform 5-pulse wheel jumps, and
// 0ms reading dwell) while preserving 100% foreground hit-test soundness.

import { randomBytes } from "node:crypto";

export const KINEMATICS_PROFILES = Object.freeze({
  SkimCruise: Object.freeze({
    fittsAMs: 110,
    fittsBMs: 85,
    dwellBaseMs: 720,
    dwellMinMs: 650,
    dwellMaxMs: 1800,
    charWeightMs: 0.45,
    mediaWeightMs: 140,
    wheelLambda: 0.28,
    holdMedianMs: 64,
  }),
  DeepRead: Object.freeze({
    fittsAMs: 145,
    fittsBMs: 105,
    dwellBaseMs: 2200,
    dwellMinMs: 2200,
    dwellMaxMs: 8500,
    charWeightMs: 1.85,
    mediaWeightMs: 380,
    wheelLambda: 0.34,
    holdMedianMs: 74,
  }),
  CarefulForm: Object.freeze({
    fittsAMs: 160,
    fittsBMs: 115,
    dwellBaseMs: 520,
    dwellMinMs: 450,
    dwellMaxMs: 1500,
    charWeightMs: 0.35,
    mediaWeightMs: 80,
    wheelLambda: 0.36,
    holdMedianMs: 72,
  }),
  FocusedEdge: Object.freeze({
    fittsAMs: 55,
    fittsBMs: 42,
    dwellBaseMs: 135,
    dwellMinMs: 110,
    dwellMaxMs: 175,
    charWeightMs: 0.0,
    mediaWeightMs: 0.0,
    wheelLambda: 0.4,
    holdMedianMs: 48,
  }),
});

export function createKinematicsRng(seed = null) {
  if (typeof seed === "number" && Number.isFinite(seed)) {
    let state = (seed >>> 0) || 0x9e3779b9;
    return () => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return ((state >>> 0) + 0.5) / 4294967296;
    };
  }
  return () => {
    const buf = randomBytes(4);
    return (buf.readUInt32BE(0) + 0.5) / 4294967296;
  };
}

function sampleStandardNormal(rng) {
  const u1 = Math.max(1e-9, Math.min(1 - 1e-9, rng()));
  const u2 = Math.max(1e-9, Math.min(1 - 1e-9, rng()));
  return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
}

function sampleTruncatedNormal(rng, mean, std, lo, hi) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const v = mean + std * sampleStandardNormal(rng);
    if (v >= lo && v <= hi) return v;
  }
  return Math.max(lo, Math.min(hi, mean + std * 0.25 * (rng() - 0.5)));
}

function sampleLogNormalFactor(rng, sigma) {
  const z = Math.max(-2.4, Math.min(2.4, sampleStandardNormal(rng)));
  return Math.exp(sigma * z);
}

export function resolveProfileSpec(profileName) {
  return KINEMATICS_PROFILES[profileName] || KINEMATICS_PROFILES.SkimCruise;
}

export function resolveTimeScale(kinematicsMode, isLoopbackOrFile) {
  if (!isLoopbackOrFile) return 1.0;
  if (kinematicsMode === "human_realtime") return 1.0;
  return 0.015;
}

// Samples a 2D truncated Gaussian point inside the safe 20%-inset clipped box,
// slightly biased toward upper-left reading anchor (0.46, 0.48) rather than dead-center (0.5, 0.5).
export function sampleOffCenterHitPoint(clipped, rng = createKinematicsRng()) {
  const w = Math.max(4, Number(clipped.w || 4));
  const h = Math.max(4, Number(clipped.h || 4));
  const padX = Math.min(Math.max(1.2, w * 0.2), w * 0.42);
  const padY = Math.min(Math.max(1.2, h * 0.2), h * 0.42);
  const normX = sampleTruncatedNormal(rng, 0.46, 0.14, padX / w, 1 - padX / w);
  const normY = sampleTruncatedNormal(rng, 0.48, 0.14, padY / h, 1 - padY / h);
  return {
    x: Number((clipped.x + w * normX).toFixed(2)),
    y: Number((clipped.y + h * normY).toFixed(2)),
    normX: Number(normX.toFixed(4)),
    normY: Number(normY.toFixed(4)),
  };
}

// Minimum-jerk fifth-order polynomial progression s(tau) = 10*tau^3 - 15*tau^4 + 6*tau^5
// paired with Fitts's Law total duration and subtle lateral Bezier curvature.
export function planFittsTrajectory(
  from,
  to,
  targetShortSidePx = 28,
  profileName = "SkimCruise",
  rng = createKinematicsRng(),
) {
  const spec = resolveProfileSpec(profileName);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  const effW = Math.max(8, Number(targetShortSidePx || 28));
  const indexDifficulty = Math.log2(1 + dist / effW);
  const plannedMoveMs = Math.max(
    36,
    Math.round((spec.fittsAMs + spec.fittsBMs * indexDifficulty) * sampleLogNormalFactor(rng, 0.14)),
  );
  const stepCount = Math.max(9, Math.min(24, Math.round(9 + 3.2 * Math.log2(1 + dist / 24))));

  const nx = dist > 1e-3 ? -dy / dist : 0;
  const ny = dist > 1e-3 ? dx / dist : 0;
  const arcSign = rng() < 0.5 ? -1 : 1;
  const arcMag = Math.min(48, dist * sampleTruncatedNormal(rng, 0.08, 0.035, 0.02, 0.16)) * arcSign;

  const c1 = {
    x: from.x + dx * sampleTruncatedNormal(rng, 0.27, 0.04, 0.18, 0.36) + nx * arcMag,
    y: from.y + dy * sampleTruncatedNormal(rng, 0.25, 0.04, 0.16, 0.35) + ny * arcMag,
  };
  const c2 = {
    x: from.x + dx * sampleTruncatedNormal(rng, 0.76, 0.04, 0.66, 0.86) + nx * arcMag * 0.45,
    y: from.y + dy * sampleTruncatedNormal(rng, 0.78, 0.04, 0.68, 0.88) + ny * arcMag * 0.45,
  };

  const rawDtWeights = [];
  for (let i = 0; i < stepCount; i += 1) {
    rawDtWeights.push(sampleTruncatedNormal(rng, 1.0, 0.14, 0.68, 1.38));
  }
  const weightSum = rawDtWeights.reduce((a, b) => a + b, 0);

  const points = [];
  let prev = { x: from.x, y: from.y };
  const stepSpeeds = [];

  for (let i = 1; i <= stepCount; i += 1) {
    const tau = i / stepCount;
    const s = tau * tau * tau * (10 - 15 * tau + 6 * tau * tau);
    const ms = 1 - s;
    let bx =
      ms * ms * ms * from.x +
      3 * ms * ms * s * c1.x +
      3 * ms * s * s * c2.x +
      s * s * s * to.x;
    let by =
      ms * ms * ms * from.y +
      3 * ms * ms * s * c1.y +
      3 * ms * s * s * c2.y +
      s * s * s * to.y;

    if (i < stepCount) {
      const tremorScale = i >= stepCount - 2 ? 0.35 : 0.75;
      bx += sampleTruncatedNormal(rng, 0, tremorScale, -1.6, 1.6);
      by += sampleTruncatedNormal(rng, 0, tremorScale, -1.6, 1.6);
    } else {
      bx = to.x;
      by = to.y;
    }

    const dtMs = Math.max(3, Number(((plannedMoveMs * rawDtWeights[i - 1]) / weightSum).toFixed(2)));
    const pt = { x: Number(bx.toFixed(2)), y: Number(by.toFixed(2)), dtMs };
    const segDist = Math.hypot(pt.x - prev.x, pt.y - prev.y);
    stepSpeeds.push(segDist / Math.max(1, dtMs));
    points.push(pt);
    prev = pt;
  }

  const peakSpeed = Math.max(...stepSpeeds, 1e-4);
  const endSpeed = Math.max(stepSpeeds[stepSpeeds.length - 1] || 1e-4, 1e-4);
  const holdMs = Math.max(
    32,
    Math.min(145, Math.round(spec.holdMedianMs * sampleLogNormalFactor(rng, 0.22))),
  );

  return {
    points,
    plannedMoveMs,
    holdMs,
    stepCount,
    distancePx: Number(dist.toFixed(2)),
    peakToEndSpeedRatio: Number((peakSpeed / endSpeed).toFixed(3)),
  };
}

export function computeCognitiveDwellMs(
  visibleChars = 0,
  mediaCount = 0,
  profileName = "SkimCruise",
  dwellMultiplier = 1.0,
  rng = createKinematicsRng(),
) {
  const spec = resolveProfileSpec(profileName);
  const raw =
    spec.dwellBaseMs +
    Math.max(0, Number(visibleChars || 0)) * spec.charWeightMs +
    Math.max(0, Number(mediaCount || 0)) * spec.mediaWeightMs;
  const clamped = Math.max(spec.dwellMinMs, Math.min(spec.dwellMaxMs, raw));
  const mult = Math.max(1.0, Math.min(6.0, Number(dwellMultiplier || 1.0)));
  return Math.round(clamped * mult * sampleLogNormalFactor(rng, 0.2));
}

const LEFT_HAND_CHARS = new Set(Array.from("qwertasdfgzxcvb12345~!@#$%"));

function charHandClass(ch) {
  const lower = ch.toLowerCase();
  if (/\s/.test(ch) || /[.,;:!?，。；：！？/\-_]/.test(ch)) return "boundary";
  if (ch !== lower || /[^a-z0-9]/.test(lower)) return "symbol_or_upper";
  return LEFT_HAND_CHARS.has(lower) ? "left" : "right";
}

export function planDigraphKeystrokes(
  text,
  profileName = "CarefulForm",
  rng = createKinematicsRng(),
) {
  const chars = Array.from(String(text || ""));
  const baseScale = profileName === "FocusedEdge" ? 0.65 : 1.0;
  let prevClass = "none";
  const events = [];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const cls = charHandClass(ch);
    let meanDelay = 92;
    if (cls === "boundary") meanDelay = 225;
    else if (cls === "symbol_or_upper") meanDelay = 158;
    else if (cls === prevClass) meanDelay = 112;
    else meanDelay = 78;

    const delayMs = Math.max(
      28,
      Math.round(meanDelay * baseScale * sampleLogNormalFactor(rng, 0.24)),
    );
    events.push({ ch, delayMs });
    prevClass = cls;
  }
  return events;
}

export function planInertialWheelPulses(
  scrollDx = 0,
  scrollDy = 480,
  profileName = "SkimCruise",
  rng = createKinematicsRng(),
) {
  const spec = resolveProfileSpec(profileName);
  const mag = Math.hypot(scrollDx, scrollDy);
  const count = Math.max(8, Math.min(14, Math.round(8 + mag / 140)));
  const weights = [];
  for (let k = 0; k < count; k += 1) {
    // 2-frame initial finger flick ramp followed by exponential damping tail.
    const envelope = k === 0 ? 0.62 : k === 1 ? 1.0 : Math.exp(-spec.wheelLambda * (k - 1));
    weights.push(envelope * sampleTruncatedNormal(rng, 1.0, 0.08, 0.82, 1.18));
  }
  const sum = weights.reduce((a, b) => a + b, 0) || 1;
  const pulses = [];
  let accX = 0;
  let accY = 0;
  for (let k = 0; k < count; k += 1) {
    const isLast = k === count - 1;
    const dx = isLast ? Number((scrollDx - accX).toFixed(2)) : Number(((scrollDx * weights[k]) / sum).toFixed(2));
    const dy = isLast ? Number((scrollDy - accY).toFixed(2)) : Number(((scrollDy * weights[k]) / sum).toFixed(2));
    accX += dx;
    accY += dy;
    const dtMs = Math.max(10, Math.round(sampleTruncatedNormal(rng, 16 + k * 0.9, 2.8, 11, 30)));
    pulses.push({ dx, dy, dtMs });
  }
  return pulses;
}
