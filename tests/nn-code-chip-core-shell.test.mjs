import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Use the real architectural checker, rather than pinning implementation text.
// Keeping both files classified pure prevents making this test pass by deleting
// their purity declarations. I/O belongs in an unmarked imperative shell.
test("core-shell fitness: scoring and modular policy remain governed pure circuits", () => {
  const run = spawnSync("chip-netlist", ["build", "--root", ROOT, "--enforce-zero-branch"], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(run.error);
  const netlist = JSON.parse(run.stdout);
  for (const file of ["scripts/native/code_chips.rs", "scripts/native/modular_chips.rs"]) {
    assert.ok(netlist.circuit_pure_files.includes(file), `${file} must retain pure governance`);
    assert.deepEqual(netlist.zero_branch_errors.filter(row => row.file === file), [], file);
  }
  assert.equal(run.status, 0, run.stderr);
});

// This is an architectural boundary, not a source-text snapshot. The pure policy
// owner must remain callable without a filesystem, subprocess, or database, while
// the imperative shell may own those effects and must not gain a purity exemption.
test("core-shell fitness: modular policy has no I/O ownership", () => {
  const core = readFileSync(join(ROOT, "scripts", "native", "modular_chips.rs"), "utf8")
    .split("#[cfg(test)]")[0].replace(/\/\/.*$/gm, "");
  assert.doesNotMatch(core, /\b(?:if|else|match|for|while)\b/);
  const declarations = readFileSync(join(ROOT, "scripts", "native", "modular_chips.rs"), "utf8");
  assert.match(declarations, /@table:decisions object=HarvestOperatorRoute module=nn-code-modular-chips/);
  assert.doesNotMatch(core, /\b(?:std::(?:fs|process)|crate::sqlite)\b|\b(?:fs|process)::/);
  const shell = readFileSync(join(ROOT, "scripts", "native", "modular_chips_shell.rs"), "utf8");
  assert.match(shell, /\bfn load_from_dir\b/);
  const run = spawnSync("chip-netlist", ["build", "--root", ROOT], {
    encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
  });
  assert.ifError(run.error);
  const netlist = JSON.parse(run.stdout);
  assert.ok(!netlist.circuit_pure_files.includes("scripts/native/modular_chips_shell.rs"));
});

// Compile production code in a disposable copy. The only appended code is tests;
// neither the shared writer's sources nor installed binaries/models are changed.
// Each score call uses a fresh in-memory SQLite schema. No query or foundry runs.
test("core-shell behavior: modular precedence, canonical audit vectors and fallback", { timeout: 300000 }, t => {
  const work = mkdtempSync(join(tmpdir(), "nncode-core-shell-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const native = join(work, "scripts", "native");
  cpSync(join(ROOT, "scripts", "native"), native, {
    recursive: true, filter: file => !file.includes("/target"),
  });
  cpSync(join(ROOT, "lib"), join(work, "lib"), { recursive: true });
  cpSync(join(ROOT, "workflows"), join(work, "workflows"), { recursive: true });
  appendFileSync(join(native, "code_chips.rs"), harness);
  const run = spawnSync("cargo", ["test", "--offline", "--locked", "--bin", "nn-code",
    "repair_core_shell_contract", "--target-dir", join(work, "target"), "--", "--nocapture"], {
    cwd: native, encoding: "utf8", timeout: 280000, maxBuffer: 8 * 1024 * 1024,
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /5 passed; 0 failed/);
});

test("core-shell behavior: two-step check harvest keeps diagnose ranking on both routes", { timeout: 300000 }, t => {
  const work = mkdtempSync(join(tmpdir(), "nncode-check-harvest-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const native = join(work, "scripts", "native");
  cpSync(join(ROOT, "scripts", "native"), native, {
    recursive: true, filter: file => !file.includes("/target"),
  });
  cpSync(join(ROOT, "lib"), join(work, "lib"), { recursive: true });
  cpSync(join(ROOT, "workflows"), join(work, "workflows"), { recursive: true });
  appendFileSync(join(native, "modular_chips_shell.rs"), harvestHarness);
  const run = spawnSync("cargo", ["test", "--offline", "--locked", "--bin", "nn-code",
    "harvest_check_contract", "--target-dir", join(work, "target"), "--", "--nocapture"], {
    cwd: native, encoding: "utf8", timeout: 280000, maxBuffer: 8 * 1024 * 1024,
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /2 passed; 0 failed/);
});

const harvestHarness = String.raw`
#[cfg(test)]
mod harvest_check_contract {
    use super::*;

    fn check_route(only_run_id: Option<&str>, route: &str) {
        let db = Db::open_unified(Path::new(":memory:")).unwrap();
        let root = std::env::current_dir().unwrap();
        let root_sql = root.to_string_lossy().replace('\'', "''");
        // Achieved, unqueued and exactly two steps: only the check-specific
        // selection rule can admit this episode on the queued route.
        // An explicitly supplied current-schema column avoids exercising the
        // additive unified migration here; the check harvest is the subject.
        db.exec("ALTER TABLE decision_steps ADD COLUMN candidate_costs_json TEXT NOT NULL DEFAULT '[]'").unwrap();
        db.exec(&format!("INSERT INTO episodes
            (run_id, repo_id, repo_root, query_kind, target_symbol, language_filter,
             authorized_scopes, result_mode, anchor_file, steps_executed, model_id,
             model_blake3, status, flywheel_queued, started_at_ms)
            VALUES ('check-fixture', 'fixture', '{root_sql}', 'check', 'fixture', 'ts',
                    '[]', 'one', 'modular_chips.rs', 2, 'fixture', 'fixture', 'achieved', 0, 1)")).unwrap();
        // Check ranking actions are not AtomicOp disambiguation actions.
        db.exec("INSERT INTO decision_steps
            (run_id, step_idx, cand_idx, candidate_ref, op, target_arg,
             features_blob, model_score, is_selected)
            VALUES ('check-fixture', 1, 0, 'diagnostic-a', 'diagnose', '{}', X'', 1.0, 1),
                   ('check-fixture', 1, 1, 'diagnostic-b', 'diagnose', '{}', X'', 0.0, 0)").unwrap();
        let foundry = root.join(format!("check-foundry-{route}"));
        let result = harvest_episodes_to_foundry(&db, &foundry, only_run_id, 10).unwrap();
        assert_eq!(result.episodes_scanned, 1, "{route}: check episode must be selected");
        assert_eq!(result.shards_written, 1, "{route}: check candidates must compete");
        assert_eq!(result.by_operator.get("op-diagnose-rank"), Some(&1));
        let daily = foundry.join("operators/op-diagnose-rank/02_daily_shards");
        let shard = fs::read_dir(daily).unwrap().next().unwrap().unwrap().path();
        let rows = fs::read_to_string(shard).unwrap();
        let row = parse_json(rows.trim()).unwrap();
        assert_eq!(row.field_str("query_kind"), Some("check"));
        assert_eq!(row.field_str("op_id"), Some("op-diagnose-rank"));
        assert_eq!(row.field_str("run_id"), Some("check-fixture"));
    }

    #[test]
    fn explicit_run_harvests_check() { check_route(Some("check-fixture"), "explicit"); }

    #[test]
    fn queued_harvests_two_step_check() { check_route(None, "queued"); }
}
`;

const harness = String.raw`
#[cfg(test)]
mod repair_core_shell_contract {
    use super::*;
    use crate::encoder64::{CandidateTargetFeatures, Lang, QueryKind};
    use crate::modular_chips::{LoadedOperatorChip, OperatorChipBundle, OperatorId};
    use std::path::PathBuf;

    fn fixture_db() -> crate::sqlite::Db {
        crate::sqlite::Db::open_unified(std::path::Path::new(":memory:")).expect("fresh isolated schema")
    }

    fn episode() -> EpisodeMeta {
        EpisodeMeta {
            run_id: "isolated-core-shell".into(), repo_id: "fixture".into(),
            repo_root: PathBuf::from("."), query_kind: QueryKind::Symbols,
            target_symbol: "fixture".into(), lang: Lang::Ts,
            authorized_scopes: vec![".".into()], result_mode_all: false,
            anchor_file: None, anchor_line: None, anchor_col: None,
            max_depth: 2, max_steps: 16, steps_executed: 2,
        }
    }
    fn model() -> Model {
        let mut m = crate::nnbin::create_xavier_model(73, "fixture", "test");
        m.w1.fill(0.0); m.b1.fill(0.0); m.w2.fill(0.0);
        m.b2.fill(0.0); m.wout.fill(0.0); m.bout = 0.0;
        m
    }
    fn chip(id: OperatorId) -> LoadedOperatorChip {
        let mut m = crate::nnbin::migrate_v1_to_v2(&model());
        // Slot 20 is the operator's exact-identifier observation.
        // This intentionally disagrees with the flat baseline's first-wins tie.
        m.w1[20] = 1.0; m.w2[0] = 1.0; m.wout[0] = 1.0;
        LoadedOperatorChip { spec: id.spec(), path: PathBuf::from("fixture.nnbin"), bytes_len: 0, model: m }
    }
    fn candidates() -> Vec<CandidateAction> {
        [false, true].into_iter().enumerate().map(|(i, exact_ident)| CandidateAction {
            op: AtomicOp::VerifyDeclAt, target_arg: "{}".into(),
            candidate_ref: format!("fixture-{i}"),
            target_features: CandidateTargetFeatures {
                line_exact_ident: exact_ident, line_has_decl_kw: true,
                slice_unobserved: true,
                ..Default::default()
            },
        }).collect()
    }
    fn facts() -> TableGlobalStats {
        TableGlobalStats { max_steps: 16, steps_executed: 2, unverified_hits: 2, ..Default::default() }
    }
    fn ranked(ep: &EpisodeMeta, baseline: &Model, bundle: Option<&OperatorChipBundle>, facts: TableGlobalStats, candidates: Vec<CandidateAction>) -> (Vec<([f64; 64], f64)>, usize) {
        let db = fixture_db();
        let query = Query { db: &db, ep: ep.clone(), model: baseline, chips: bundle, declarations_only: true };
        match score(&query, Stage::Enabled(Options { facts, candidates, abstention: None })).unwrap() {
            Continue(Stage::Ranked(_, scores, best)) => (scores, best),
            _ => panic!("score must return Ranked without executing or recording"),
        }
    }
    #[test]
    fn modular_selection_preserves_candidate_order_and_canonical_audit_vectors() {
        let ep = episode(); let baseline = model(); let candidates = candidates(); let facts = facts();
        let mut bundle = OperatorChipBundle::default();
        bundle.chips.insert(OperatorId::SymbolDisambig, chip(OperatorId::SymbolDisambig));
        let (scores, best) = ranked(&ep, &baseline, Some(&bundle), facts.clone(), candidates.clone());
        assert_eq!(best, 1, "available matching chip must override flat first-wins ranking");
        for (i, (vector, _)) in scores.iter().enumerate() {
            assert_eq!(*vector, encode_candidate_64(ep.query_kind, ep.result_mode_all, candidates[i].op, ep.lang, &facts, &candidates[i].target_features), "audit stores canonical inputs, not operator projections");
        }
        assert!(scores[1].1 > scores[0].1);
        let (_, reversed_best) = ranked(&ep, &baseline, Some(&bundle), facts, candidates.into_iter().rev().collect());
        assert_eq!(reversed_best, 0, "ranking must follow candidate identity after permutation");
    }
    #[test]
    fn missing_wrong_operator_and_noncompeting_boundaries_use_flat_baseline() {
        let ep = episode(); let baseline = model(); let mut bundle = OperatorChipBundle::default();
        assert_eq!(ranked(&ep, &baseline, None, facts(), candidates()).1, 0);
        assert_eq!(ranked(&ep, &baseline, Some(&bundle), facts(), candidates()).1, 0);
        bundle.chips.insert(OperatorId::CallHopRank, chip(OperatorId::CallHopRank));
        assert_eq!(ranked(&ep, &baseline, Some(&bundle), facts(), candidates()).1, 0, "wrong operator cannot substitute for requested chip");
        bundle.chips.insert(OperatorId::SymbolDisambig, chip(OperatorId::SymbolDisambig));
        assert_eq!(ranked(&ep, &baseline, Some(&bundle), TableGlobalStats::default(), candidates()).1, 0, "no open work means flat baseline");
        let (single, _) = ranked(&ep, &baseline, Some(&bundle), facts(), vec![candidates().remove(1)]);
        assert_eq!(single[0].1, 0.0, "one eligible candidate must use the flat scorer");
    }
    #[test]
    fn evaluator_authorization_accepts_only_explicit_true() {
        use crate::modular_chips::authorize_evaluator_receipt;
        let spec = OperatorId::SymbolDisambig.spec();
        assert!(authorize_evaluator_receipt(spec, Some(true)).is_ok());
        for allowed in [None, Some(false)] {
            let error = authorize_evaluator_receipt(spec, allowed).unwrap_err();
            assert_eq!(error, format!("UNBLESSED_CARTRIDGE_REFUSED ({}): receipt_evaluator.json has allowed != true", spec.wire));
        }
    }
    #[test]
    fn shard_eligibility_covers_candidate_competition_and_status_boundaries() {
        use crate::modular_chips::{daily_shard_eligible, harvest_operator_route};
        for decoded in [None, Some(QueryKind::Symbols), Some(QueryKind::Calls),
            Some(QueryKind::ValueFlowOrigin), Some(QueryKind::ValueFlowSink)] {
            assert_eq!(harvest_operator_route(true, decoded).unwrap(),
                Some((OperatorId::DiagnoseRank, QueryKind::Symbols)));
            assert_eq!(harvest_operator_route(false, decoded).unwrap(),
                decoded.map(|qk| (OperatorId::from_query_kind(qk), qk)));
        }
        for raw in ["symbols", "calls", "call-depth", "value_flow_origin", "value_flow_sink"] {
            let qk = QueryKind::from_str(raw).unwrap();
            assert_eq!(harvest_operator_route(false, Some(qk)).unwrap(),
                Some((OperatorId::from_query_kind(qk), qk)));
        }
        assert_eq!(harvest_operator_route(false, QueryKind::from_str("unsupported")).unwrap(), None);
        for status in ["achieved", "incomplete", "not_found", ""] {
            for candidates in [0, 1, 2, 3] {
                for competing in [0, 1, 2, 3] {
                    let expected = candidates >= 2 && (competing >= 2 || status != "achieved");
                    assert_eq!(daily_shard_eligible(candidates, competing, status).unwrap(), expected,
                        "candidates={candidates}, competing={competing}, status={status}");
                }
            }
        }
    }
    #[test]
    fn selected_modular_scoring_errors_are_not_hidden_by_flat_fallback() {
        let ep = episode(); let baseline = model(); let mut bundle = OperatorChipBundle::default();
        let mut broken = chip(OperatorId::SymbolDisambig); broken.model.bout = f64::NAN;
        bundle.chips.insert(OperatorId::SymbolDisambig, broken);
        let db = fixture_db();
        let query = Query { db: &db, ep: ep.clone(), model: &baseline, chips: Some(&bundle), declarations_only: true };
        let result = score(&query, Stage::Enabled(Options { facts: facts(), candidates: candidates(), abstention: None }));
        assert!(matches!(result, Err(ref err) if err.contains("NON_FINITE_MODEL_SCORE")), "selected chip failure must propagate");
    }
}
`;
