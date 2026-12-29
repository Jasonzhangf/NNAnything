import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

// Isolated composition tests, not evidence that the public CLI adapter is wired.
// Uses the production symbol_list::scan and production S7 module. Backend receipts
// below are explicitly fixtures; persisted trace replay belongs to Lead integration.
test("S7 graph and production module: bounded multi-hop impact, honest gaps and receipt contracts", { timeout: 240000 }, t => {
  const graph = JSON.parse(readFileSync("workflows/code-diff-impact.graph.json", "utf8"));
  assert.equal(graph.nodes.length, 4);
  assert.equal(graph.edges.length, 4);
  const validation = spawnSync("dagpipe", ["graph", "validate", "workflows/code-diff-impact.graph.json"], { encoding: "utf8" });
  assert.equal(validation.status, 0, validation.stderr);
  const dir = mkdtempSync(join(tmpdir(), "nn-code-impact-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const native = join(dir, "scripts", "native");
  cpSync(resolve("scripts/native"), native, { recursive: true, filter: p => !p.includes("/target") });
  cpSync(resolve("lib/adapters/computer-use"), join(dir, "lib/adapters/computer-use"), { recursive: true });
  mkdirSync(join(dir, "workflows"));
  writeFileSync(join(dir, "workflows/code-diff-impact.graph.json"), JSON.stringify(graph));
  cpSync(resolve("workflows/code-locate-read.graph.json"), join(dir, "workflows/code-locate-read.graph.json"));
  appendFileSync(join(native, "nn_code.rs"), `\n#[path="diff_impact.rs"] mod s7_test_module;\n${harness}`);
  const run = spawnSync("cargo", ["test", "--locked", "--bin", "nn-code", "s7_contract_tests", "--target-dir", join(dir, "target"), "--", "--nocapture"], {
    cwd: native, encoding: "utf8", timeout: 220000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, S7_TEST_REPO: dir }
  });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /test result: ok/);
});

const harness = String.raw`
#[cfg(test)] mod s7_contract_tests {
    use super::s7_test_module::*;
    use std::path::PathBuf;
    fn decl(name: &str) -> Declaration {
        Declaration { file: format!("{name}.ts"), line: 1, name: name.into() }
    }
    struct Fixture { seen: Vec<(String, QueryKind, usize)>, empty_id: bool, flow: bool }
    impl Backend for Fixture {
        fn diff_ranges(&mut self, _: &Request) -> Result<DiffReceipt, String> {
            Ok(DiffReceipt { stdout: "diff --git a/seed.ts b/seed.ts\n--- a/seed.ts\n+++ b/seed.ts\n@@ -2 +2 @@\n-old\n+new\n".into(), ..DiffReceipt::default() })
        }
        fn query(&mut self, q: &ChildQuery<'_>) -> Result<ChildReceipt, String> {
            self.seen.push((q.declaration.name.clone(), q.kind, q.max_steps));
            let caller = match q.declaration.name.as_str() { "seed" => Some("direct"), "direct" => Some("indirect"), _ => None };
            let edges = caller.filter(|_| q.kind == QueryKind::Callers).map(|name|
                CallEdge { caller: decl(name), callee: q.declaration.clone() }).into_iter().collect();
            Ok(ChildReceipt { run_id: if self.empty_id { String::new() } else { format!("fixture-{}-{:?}", q.declaration.name, q.kind) },
                edges, gaps: Vec::new(), coverage_complete: true, steps_used: 1 })
        }
    }
    fn request(tag: &str) -> Request {
        let repo = PathBuf::from(std::env::var("S7_TEST_REPO").unwrap()).join(tag);
        std::fs::create_dir_all(&repo).unwrap();
        let repo = repo.canonicalize().unwrap();
        for name in ["seed", "direct", "indirect"] {
            std::fs::write(repo.join(format!("{name}.ts")), format!("export function {name}() {{\n  return 2;\n}}\nexport function untouched() {{}}\n")).unwrap();
        }
        Request { repo, base: "HEAD".into(), head: String::new(), scopes: Vec::new(), max_depth: 3,
            max_declarations: 8, max_steps_per_declaration: 4, include_flow: false }
    }
    fn backend() -> Fixture { Fixture { seen: Vec::new(), empty_id: false, flow: false } }
    #[test] fn body_change_reaches_direct_and_indirect_callers() {
        let mut b = backend();
        let r = execute(&request("multi"), &mut b).unwrap();
        assert_eq!(r.declarations, vec![decl("seed")]);
        assert_eq!(r.edges.len(), 2);
        assert_eq!(b.seen.iter().map(|q| q.0.as_str()).collect::<Vec<_>>(), ["seed", "direct", "indirect"]);
        assert_eq!(r.child_run_ids.len(), 3);
        assert_eq!(r.executed_nodes, ["GitDiffRanges", "LocateChangedDeclarations", "BatchCallersAndFlow", "MergeImpactReport"]);
        assert!(!r.coverage_complete); // inventory/macro uncertainty never silently becomes complete
        assert!(r.gaps.iter().any(|g| g.contains("macro_context_unknown")));
    }
    #[test] fn depth_and_declaration_caps_stop_expansion() {
        let mut q = request("caps"); q.max_depth = 1;
        let mut b = backend(); let r = execute(&q, &mut b).unwrap();
        assert_eq!(b.seen.len(), 1); assert!(r.gaps.iter().any(|g| g.starts_with("max_depth:")));
        q.max_depth = 3; q.max_declarations = 1;
        let mut b = backend(); let r = execute(&q, &mut b).unwrap();
        assert_eq!(b.seen.len(), 1); assert!(r.gaps.contains(&"declaration_cap".into()));
    }
    #[test] fn flow_shares_budget_and_revision_head_reports_snapshot_gap() {
        let mut q = request("flow"); q.include_flow = true; q.max_steps_per_declaration = 1; q.head = "topic".into();
        let mut b = backend(); let r = execute(&q, &mut b).unwrap();
        assert!(b.seen.iter().all(|q| q.1 == QueryKind::Callers && q.2 == 1));
        assert!(r.gaps.contains(&"revision_head_not_checkout_snapshot".into()));
        assert!(r.gaps.iter().any(|g| g.starts_with("declaration_step_cap:")));
        q.max_steps_per_declaration = 2;
        let mut b = backend(); execute(&q, &mut b).unwrap();
        assert!(b.seen.iter().any(|q| q.1 == QueryKind::ValueFlow && q.2 == 1));
    }
    #[test] fn rejects_missing_episode_id_and_invalid_budget() {
        let q = request("bad"); let mut b = backend(); b.empty_id = true;
        assert_eq!(execute(&q, &mut b).err().unwrap(), "CHILD_RUN_ID_REQUIRED");
        let mut q = q; q.max_depth = 4;
        assert_eq!(execute(&q, &mut b).err().unwrap(), "INVALID_DIFF_IMPACT_BUDGET");
    }
}
`;
