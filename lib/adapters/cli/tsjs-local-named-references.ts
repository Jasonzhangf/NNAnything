import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { spanKey, type TsJsSpan } from "../../filters/tsjs-symbol-table-policy.js";
import { encodeNamedDeclarationAction } from "../../training/tsjs-named-declaration-encoder.js";
import type { UnifiedTensors } from "../../training/unified-forward.js";
import { tsJsCodePointOffsets, type observeTsJsSymbolEvidenceFile, type TsJsNamedReferenceToken } from "./tsjs-symbol-table-adapter.js";
import { localNamedReferenceVerifier } from "./tsjs-named-declaration-verifier.js";
import { localObservedSymbolBindingGroup, scoreTsJsSymbolGroup } from "./tsjs-symbol-candidate-evidence.js";

type SourceEvidence = Extract<Awaited<ReturnType<typeof observeTsJsSymbolEvidenceFile>>, { status: "observed" }>;
type Declaration = NonNullable<SourceEvidence["lexicalIndex"]["namedDeclarations"]>[number] & { ref: string };
const referenceLimit = 128;

type ReferenceOutcome = "witnessed_references" | "references_absent" | "declaration_absent";
type Disposition = "syntax_excluded" | "confirmed_target" | "confirmed_other" | "unresolved" | "unvisited";

export function runLocalNamedReferences(input: {
  repo: string; file: string; name: string; mode: "one" | "all"; receiptRef: string;
  text: string; source: SourceEvidence; declarations: readonly Declaration[]; tensors: UnifiedTensors;
}) {
  const { repo, file, name, mode, receiptRef, text, source, declarations, tensors } = input;
  const verifier = localNamedReferenceVerifier(resolve(repo, file), text, name, declarations.length > 0);
  const declarationsByName = new Map(declarations.map(declaration => [spanKey(declaration.nameSpan), declaration]));
  const tokens = [...source.lexicalIndex.namedReferenceTokens ?? []].sort((a, b) => a.start - b.start);
  const independent = new Map(verifier?.census.map(token => [token.start, token]));
  const censusMatches = verifier !== null && tokens.length === independent.size && tokens.every(token => {
    const original = independent.get(token.start);
    const legacy = tsJsCodePointOffsets(text, token.span);
    return original?.end === token.end && isDeepStrictEqual(original.editorSpan, token.editorSpan)
      && legacy?.offset === token.start && legacy.endOffset === token.end;
  });
  const ledger: { token: { start: number; end: number; span: TsJsSpan; role: TsJsNamedReferenceToken["role"]; sourceToken: string };
    disposition: Disposition; reason: string | null; decision?: ReturnType<typeof selectBinding> }[] = [];
  const references: { file: string; span: TsJsSpan; sourceToken: string; role: "value" | "type"; declarationRef: string;
    declarationSpan: TsJsSpan; declarationNameSpan: TsJsSpan; sourceReceiptRef: string; candidateRef: string }[] = [];

  function selectBinding(token: TsJsNamedReferenceToken) {
    const candidates = localObservedSymbolBindingGroup(source, file, token, receiptRef);
    const { scores, selected, reason } = scoreTsJsSymbolGroup(candidates, tensors);
    const submitted = selected?.action.kind === "verify_binding" ? selected.action.declaration : null;
    const verified = submitted === null ? null : verifier?.verify(token, submitted) ?? null;
    return { candidates, scores, selected: selected?.candidateRef ?? null, submitted, verified, reason,
      ...(submitted === null || verified === null || submitted.kind === verified.kind ? {}
        : { declarationKindMapping: { positional: submitted.kind, verified: verified.kind } }) };
  }

  for (const token of tokens.slice(0, referenceLimit)) {
    const observation = { start: token.start, end: token.end, span: token.editorSpan, role: token.role,
      sourceToken: token.sourceToken };
    const independentlyExcluded = independent.get(token.start)?.excluded === true;
    const declared = declarationsByName.has(spanKey(token.editorSpan));
    if ((declared || token.staticKey) && independentlyExcluded) {
      ledger.push({ token: observation, disposition: "syntax_excluded", reason: null });
      continue;
    }
    if (mode === "one" && references.length > 0) {
      ledger.push({ token: observation, disposition: "unvisited", reason: "one_witness_reached" });
      continue;
    }
    if (verifier === null || token.role === "unsupported" || independentlyExcluded) {
      ledger.push({ token: observation, disposition: "unresolved",
        reason: verifier === null ? "local_reference_context_unconfirmed" : "reference_role_unconfirmed" });
      continue;
    }
    const decision = selectBinding(token);
    const { verified } = decision;
    if (verified === null) {
      ledger.push({ token: observation, disposition: "unresolved",
        reason: decision.reason ?? (decision.submitted === null ? "model_abstained" : "submitted_binding_unconfirmed"), decision });
      continue;
    }
    const declaration = declarationsByName.get(spanKey(verified.nameSpan));
    if (declaration === undefined) {
      ledger.push({ token: observation, disposition: "confirmed_other", reason: null, decision });
      continue;
    }
    if (!isDeepStrictEqual(verified, { name: declaration.name, kind: declaration.kind, sourceToken: declaration.sourceToken,
      span: declaration.span, nameSpan: declaration.nameSpan })) {
      ledger.push({ token: observation, disposition: "unresolved", reason: "declaration_identity_unconfirmed", decision });
      continue;
    }
    ledger.push({ token: observation, disposition: "confirmed_target", reason: null, decision });
    references.push({ file, span: token.editorSpan, role: token.role, sourceToken: token.sourceToken,
      declarationRef: declaration.ref, declarationSpan: declaration.span, declarationNameSpan: declaration.nameSpan,
      sourceReceiptRef: receiptRef, candidateRef: decision.selected! });
  }

  const counts = { syntaxExcluded: 0, confirmedTarget: 0, confirmedOther: 0, unresolved: 0, unvisited: tokens.length - ledger.length };
  const counter = { syntax_excluded: "syntaxExcluded", confirmed_target: "confirmedTarget", confirmed_other: "confirmedOther",
    unresolved: "unresolved", unvisited: "unvisited" } as const;
  for (const item of ledger) counts[counter[item.disposition]]++;
  const complete = censusMatches && counts.unvisited === 0 && counts.unresolved === 0;
  const witnessed = references.length > 0;
  const permittedOutcome: ReferenceOutcome | null = witnessed && (mode === "one" || complete) ? "witnessed_references"
    : !complete ? null : declarations.length === 0 ? "declaration_absent" : "references_absent";
  const action = permittedOutcome === null ? "insufficient_evidence" : "finish";
  const terminalCandidate = { candidateRef: JSON.stringify([receiptRef, "reference", action]), action,
    vector: encodeNamedDeclarationAction(action, { remaining: counts.unvisited > 0, incomplete: !complete,
      pending: counts.unresolved > 0 || counts.unvisited > 0, witnessed, one: mode === "one" }), missingMode: [] };
  const terminal = scoreTsJsSymbolGroup([terminalCandidate], tensors);
  return {
    outcome: terminal.selected?.action === "finish" ? permittedOutcome : null,
    reason: terminal.reason ?? (permittedOutcome !== null ? null
      : !censusMatches ? "reference_census_unconfirmed" : "reference_obligations_open"),
    sourceReceiptRef: receiptRef, declarations: declarations.map(declaration => declaration.ref), references, ledger,
    coverage: { complete, candidates: tokens.length, independentCandidates: independent.size, ...counts,
      firstUnvisitedSpan: ledger.find(item => item.disposition === "unvisited")?.token.span ?? tokens[referenceLimit]?.editorSpan ?? null },
    terminal: { candidates: [terminalCandidate], scores: terminal.scores, selected: terminal.selected?.candidateRef ?? null },
  };
}
