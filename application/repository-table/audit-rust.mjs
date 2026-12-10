import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Parser from "tree-sitter";
import rust from "tree-sitter-rust";

const runCompiler = promisify(execFile);
const comments = new Set(["line_comment", "block_comment"]);
const opaqueNodes = new Set([
  "attribute_item", "inner_attribute_item", "macro_invocation", "macro_definition", "use_declaration",
  "extern_crate_declaration", "mod_item", "impl_item", "trait_item", "foreign_mod_item",
]);

function location(node) {
  return { line: node.startPosition.row + 1, column: node.startPosition.column + 1 };
}

const identifier = node => node.text.replace(/^r#/u, "").normalize("NFC");

export async function observeRust({ file, source, names }) {
  const parser = new Parser();
  parser.setLanguage(rust);
  const tree = parser.parse(source);
  const root = tree.rootNode;
  const declarations = [];
  const calls = [];
  const gaps = [];
  const targets = new Set(names);
  const gap = (node, code) => gaps.push({ file, ...location(node), code });
  if (root.hasError) {
    gap(root, "RUST_AUDIT_PARSE_FAILED");
    return { declarations, calls, gaps };
  }
  const functions = new Map();
  for (const item of root.namedChildren) {
    if (comments.has(item.type)) continue;
    if (item.type !== "function_item") {
      gap(item, "RUST_AUDIT_SOURCE_BOUNDARY_OPEN");
      continue;
    }
    const name = item.childForFieldName("name");
    if (!name) {
      gap(item, "RUST_AUDIT_DECLARATION_UNBOUND");
      continue;
    }
    const key = identifier(name);
    declarations.push({ symbol: key, ...location(name) });
    functions.set(key, item);
  }
  // Compilation attributes and namespace providers can change this unit's active definitions.
  if (gaps.length || declarations.length !== functions.size) {
    if (declarations.length !== functions.size) gap(root, "RUST_AUDIT_DECLARATION_AMBIGUOUS");
    return { declarations, calls, gaps };
  }

  for (const [caller, item] of functions) {
    const body = item.childForFieldName("body");
    if (!body) {
      gap(item, "RUST_AUDIT_BODY_UNOBSERVED");
      continue;
    }
    const candidateCalls = [];
    const possibleBindings = new Map();
    const pending = [item];
    let scopeOpaque = false;
    while (pending.length) {
      const node = pending.pop();
      if (opaqueNodes.has(node.type) || (node.type === "function_item" && node.id !== item.id)) {
        scopeOpaque = true;
        gap(node, "RUST_AUDIT_BINDING_SCOPE_OPEN");
        continue;
      }
      if (node.type === "closure_expression" || node.type === "async_block") {
        gap(node, "RUST_AUDIT_DEFERRED_CALL_UNBOUND");
        continue;
      }
      if (node.type === "call_expression") {
        const callee = node.childForFieldName("function");
        const symbol = callee?.type === "identifier" ? identifier(callee) : null;
        if (!functions.has(symbol)) {
          gap(node, "RUST_AUDIT_CALL_TARGET_UNBOUND");
        } else if (targets.has(symbol)) {
          candidateCalls.push({ caller, callee: symbol, ...location(callee) });
        }
      }
      if (node.type === "identifier" && targets.has(identifier(node))) {
        const parent = node.parent;
        const isDeclaration = parent?.id === item.id && item.childForFieldName("name")?.id === node.id;
        const isCallee = parent?.type === "call_expression" && parent.childForFieldName("function")?.id === node.id;
        if (!isDeclaration && !isCallee) {
          // In this restricted module, an arbitrary occurrence could shadow or export the effect.
          possibleBindings.set(identifier(node), node);
          gap(node, "RUST_AUDIT_PROTECTED_REFERENCE_UNBOUND");
        }
      }
      pending.push(...node.namedChildren);
    }
    if (!scopeOpaque) calls.push(...candidateCalls.filter(call => !possibleBindings.has(call.callee)));
  }
  // A clean syntactic census can be checked in an isolated crate without loading project code.
  // A partial census retains its independent binding evidence and cannot certify closure.
  if (gaps.length === 0) {
    const directory = await mkdtemp(join(tmpdir(), "nn-code-audit-rust-"));
    try {
      await writeFile(join(directory, "source.rs"), source);
      await runCompiler("rustc", [
        "--edition", "2021", "--crate-type", "lib", "--emit", "metadata",
        "--crate-name", "nn_code_audit", "source.rs", "-o", "check.rmeta",
      ], { cwd: directory, timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
    } catch (error) {
      return { declarations, calls: [], gaps: [{
        file, code: "RUST_AUDIT_COMPILER_UNRESOLVED", detail: (error.stderr?.trim() || error.message).slice(0, 512),
      }] };
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  return { declarations, calls, gaps };
}
