import type { SyntaxSymbolTableResult } from "../filters/syntax-symbol-table-policy.js";
import {
  freeUnifiedRelationFacts,
  type UnifiedCallSiteFact,
  type UnifiedImportFact,
  type UnifiedObserved,
  type UnifiedRelationFacts,
  type UnifiedSymbolFact,
} from "./unified-relation-facts.js";

export const SYNTAX_UNIFIED_ADAPTER_SCHEMA = "nnanything.unified.relation-facts.v1";

function known<T>(value: T, evidenceRefs: readonly string[]): UnifiedObserved<T> {
  return Object.freeze({ state: "known", value, evidenceRefs: Object.freeze([...evidenceRefs]) });
}

export function mapSyntaxSymbolTableToUnifiedFacts(
  episodeRef: string,
  table: SyntaxSymbolTableResult,
): UnifiedRelationFacts {
  const lang = table.language;
  const missing = [];
  for (const failed of table.coverage.scopeFilesFailed) {
    missing.push({
      targetRef: `${lang}:file:${failed.file}`,
      fieldRef: "parse",
      reason: "observation_failed" as const,
    });
  }
  for (const skipped of table.coverage.skipped) {
    missing.push({
      targetRef: `${lang}:file:${skipped.file}`,
      fieldRef: "parse",
      reason: "contract_mismatch" as const,
    });
  }
  if (table.coverage.truncated) {
    missing.push({
      targetRef: `${lang}:coverage:${episodeRef}`,
      fieldRef: "coverage",
      reason: "candidate_truncated" as const,
    });
  }
  missing.push({
    targetRef: `${lang}:imports:${episodeRef}`,
    fieldRef: "semanticBinding",
    reason: "not_observed" as const,
  });

  const symbols: UnifiedSymbolFact[] = table.symbols.map((sym) => {
    const ev = [`${lang}:symbol:${sym.file}:${sym.symbolId}`];
    return {
      factKind: "local",
      symbolRef: `${lang}:symbol:${sym.file}:${sym.symbolId}`,
      name: known(sym.name, ev),
      kind: known(sym.kind, ev),
      declaredIn: known(sym.ownerType ?? sym.file, ev),
      moduleRef: known(sym.file, ev),
      lexicalScope: sym.lexicalScope.map((s) => known(s, ev)),
      visibility: known(sym.visibility, ev),
    };
  });

  const callSites: UnifiedCallSiteFact[] = [];
  for (const sym of table.symbols) {
    if (sym.kind !== "function" && sym.kind !== "method") continue;
    const ev = [`${lang}:symbol:${sym.file}:${sym.symbolId}`];
    callSites.push({
      factKind: "call_site",
      callSiteRef: `${lang}:call-site:${sym.file}:${sym.symbolId}`,
      calleeName: known(sym.name, ev),
      lexicalScope: known(sym.lexicalScope[sym.lexicalScope.length - 1] ?? "", ev),
      observationStrength: known(sym.parseStatus === "complete" ? "complete" : "partial", ev),
    });
  }

  const imports: UnifiedImportFact[] = table.imports.map((imp, idx) => {
    const ev = [`${lang}:import:${imp.file}:${imp.line}:${idx}`];
    const primaryName = imp.importedNames[0] ?? imp.rawSpecifier;
    return {
      factKind: "import",
      edgeRef: `${lang}:import:${imp.file}:${imp.line}:${idx}`,
      sourceName: known(primaryName, ev),
      sourceModule: known(imp.file, ev),
      targetName: known(primaryName, ev),
      targetModule: known(imp.rawSpecifier, ev),
      moduleSpecifierRaw: known(imp.rawSpecifier, ev),
      localAlias: known(primaryName, ev),
      hopDepth: known(1, ev),
      visibility: known("public", ev),
    };
  });

  const conflicts = table.coverage.partial
    ? table.coverage.partialReasons.map((reason) => `partial:${reason}`)
    : [];

  return freeUnifiedRelationFacts({
    schema: SYNTAX_UNIFIED_ADAPTER_SCHEMA,
    episodeRef,
    languageAgnostic: true,
    symbols,
    imports,
    callSites,
    missing,
    unsupported: [],
    conflicts,
  }) as UnifiedRelationFacts;
}
