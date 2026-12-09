#!/usr/bin/env node
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
let logRoot = join(process.env.NN_CODE_HOME || join(homedir(), ".nn-node"), "logs");
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--log-dir" && args[i + 1]) {
    logRoot = resolve(args[i + 1]);
    i += 1;
  }
}

const entries = await readdir(logRoot, { withFileTypes: true }).catch(() => []);
const summary = {
  logRoot,
  totalDiscoverVerifyRuns: 0,
  byStatus: { achieved: 0, not_found: 0, incomplete: 0, rejected: 0, other: 0 },
  byLanguage: {},
  topGapCodes: {},
  modelAnomalies: [],
  candidateGroupCount: 0,
  recentIncompleteRuns: [],
};

for (const entry of entries) {
  if (!entry.isDirectory()) continue;
  const dir = join(logRoot, entry.name);
  let req;
  let resp;
  try {
    req = JSON.parse(await readFile(join(dir, "request.json"), "utf8"));
    if (req.argv?.[0] !== "discover-verify") continue;
    resp = JSON.parse(await readFile(join(dir, "response.json"), "utf8"));
  } catch {
    continue;
  }

  summary.totalDiscoverVerifyRuns += 1;
  const st = resp.status ?? "other";
  summary.byStatus[st] = (summary.byStatus[st] ?? 0) + 1;
  if (resp.language) {
    summary.byLanguage[resp.language] = (summary.byLanguage[resp.language] ?? 0) + 1;
  }

  const selections = Array.isArray(resp.modelSelections) ? resp.modelSelections : [];
  summary.candidateGroupCount += selections.length;

  for (const gap of resp.gaps ?? []) {
    const code = gap.code ?? "UNKNOWN_GAP";
    summary.topGapCodes[code] = (summary.topGapCodes[code] ?? 0) + 1;
  }

  const reasons = Array.isArray(resp.reasons) ? resp.reasons : [];
  const anomalyReasons = reasons.filter(r =>
    r.includes("MODEL_PREMATURE_") || r.includes("MODEL_SCORE_TIE") || r.includes("MODEL_SCORE_NONFINITE"),
  );
  if (anomalyReasons.length > 0) {
    summary.modelAnomalies.push({
      runId: req.runId,
      symbol: resp.symbol,
      language: resp.language,
      reasons: anomalyReasons,
      actionChain: resp.actionChain,
    });
  }

  if (st === "incomplete" && summary.recentIncompleteRuns.length < 20) {
    summary.recentIncompleteRuns.push({
      runId: req.runId,
      language: resp.language,
      scope: resp.scope,
      symbol: resp.symbol,
      actionChain: resp.actionChain,
      gapCodes: (resp.gaps ?? []).map(g => g.code),
      unverifiedCount: (resp.unverifiedCandidates ?? []).length,
    });
  }
}

process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
