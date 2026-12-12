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
  "attribute_item", "inner_attribute_item", "macro_definition", "use_declaration",
  "extern_crate_declaration", "mod_item", "impl_item", "trait_item", "foreign_mod_item", "type_item",
]);
const dataItems = new Set(["struct_item", "enum_item", "union_item", "type_item", "const_item", "static_item"]);
const inertAttributes = new Set(["allow", "warn", "deny", "forbid", "doc", "inline", "cold", "must_use", "deprecated", "track_caller"]);
const compilerScopeNodes = ["macro_invocation", "macro_definition", "extern_crate_declaration", "mod_item",
  "inner_attribute_item", "attribute_item", "foreign_mod_item"];

function location(node) {
  return { line: node.startPosition.row + 1, column: node.startPosition.column + 1 };
}

const identifier = node => node.text.replace(/^r#/u, "").normalize("NFC");
const shortName = name => name.split("::").at(-1);
const ownerName = node => node?.type === "type_identifier" ? identifier(node) : null;
const named = (node, field) => {
  const name = node.childForFieldName(field);
  return name ? identifier(name) : null;
};

function receiverOf(item) {
  const parameter = item.childForFieldName("parameters")?.namedChildren.find(node => node.type === "self_parameter");
  if (!parameter) return null;
  if (!parameter.children.some(node => node.type === "&")) return "value";
  return parameter.namedChildren.some(node => node.type === "mutable_specifier") ? "mutable" : "shared";
}

function importNames(node) {
  if (node.type === "use_list") return node.namedChildren.flatMap(importNames);
  if (node.type === "scoped_use_list") {
    const parent = node.childForFieldName("path");
    return importNames(node.childForFieldName("list")).map(name => name === "self"
      ? named(parent, "name") ?? identifier(parent) : name);
  }
  if (node.type === "use_as_clause") return [named(node, "alias")];
  if (node.type === "use_wildcard") return ["*"];
  return [named(node, "name") ?? identifier(node)];
}

function units(parent) {
  const rows = [];
  let attributes = [];
  for (const item of parent.namedChildren) {
    if (comments.has(item.type)) continue;
    if (item.type === "attribute_item") {
      attributes.push(item);
      continue;
    }
    rows.push({ item, attributes });
    attributes = [];
  }
  return rows;
}

function hasClosedRustHeader(item) {
  const body = item.childForFieldName("body");
  return body?.hasError && body.firstChild?.type === "{" && body.lastChild?.type === "}" && !body.lastChild.isMissing &&
    item.children.every(child => child.id === body.id || (!child.hasError && !child.isMissing));
}

function isolatedBodyErrors(root) {
  let found = false;
  function local(item) {
    if (!item.hasError) return !item.isMissing;
    if (!hasClosedRustHeader(item)) return false;
    if (item.type === "function_item") {
      found = true;
      return true;
    }
    return item.type === "impl_item" && item.childForFieldName("body").namedChildren.every(local);
  }
  return root.children.every(local) && found;
}

export async function observeRust({ file, source, names }) {
  const parser = new Parser();
  parser.setLanguage(rust);
  const tree = parser.parse(source);
  const root = tree.rootNode;
  const declarations = [];
  const calls = [];
  const gaps = [];
  const targets = new Set(names);
  const targetNames = new Set(names.map(shortName));
  const gap = (node, code) => gaps.push({ file, ...location(node), code });
  if (root.hasError && !isolatedBodyErrors(root)) {
    gap(root, "RUST_AUDIT_PARSE_FAILED");
    return { declarations, calls, gaps };
  }
  const functions = new Map();
  const imported = new Set();
  const testOnly = [];
  let moduleBindingOpen = false;
  const mentionsTarget = node => node.descendantsOfType(["identifier", "field_identifier", "shorthand_field_identifier"])
    .some(name => targetNames.has(identifier(name)));
  function eligible(attributes, item) {
    if (attributes.some(attribute => /^#\[\s*cfg\s*\(\s*test\s*\)\s*\]$/u.test(attribute.text))) {
      testOnly.push([attributes[0].startIndex, item.endIndex]);
      return false;
    }
    const open = attributes.filter(attribute => !inertAttributes.has(attribute.namedChild(0)?.namedChild(0)?.text));
    for (const attribute of open) gap(attribute, "RUST_AUDIT_ATTRIBUTE_UNASSESSED");
    // A derive cannot rewrite this file's other items. Keep the gap for generated code.
    return open.length === 0 || (dataItems.has(item.type) && open.every(attribute =>
      attribute.namedChild(0)?.namedChild(0)?.text === "derive"));
  }
  function declare(item, owner) {
    const name = item.childForFieldName("name");
    if (!name) {
      gap(item, "RUST_AUDIT_DECLARATION_UNBOUND");
      return;
    }
    const symbol = identifier(name);
    const identity = owner ? owner + "::" + symbol : symbol;
    const definition = { symbol, identity, ...location(name) };
    declarations.push(definition);
    functions.set(identity, { item, definition, owner, receiver: receiverOf(item) });
  }
  for (const { item, attributes } of units(root)) {
    if (!eligible(attributes, item)) continue;
    if (item.type === "function_item") declare(item, null);
    else if (item.type === "use_declaration") {
      const argument = item.childForFieldName("argument");
      const importedNames = argument ? importNames(argument) : [];
      for (const name of importedNames) imported.add(name);
      if (importedNames.some(name => name === "*" || targetNames.has(name))) gap(item, "RUST_AUDIT_IMPORT_SCOPE_UNRESOLVED");
    } else if (item.type === "impl_item") {
      const owner = ownerName(item.childForFieldName("type"));
      const body = item.childForFieldName("body");
      if (!owner || !body || item.childForFieldName("trait")) gap(item, "RUST_AUDIT_IMPL_IDENTITY_UNRESOLVED");
      else for (const method of units(body)) {
        if (!eligible(method.attributes, method.item)) continue;
        if (method.item.type === "function_item") declare(method.item, owner);
        else if (!dataItems.has(method.item.type) || mentionsTarget(method.item)) gap(method.item, "RUST_AUDIT_IMPL_ITEM_UNRESOLVED");
      }
    } else if (!dataItems.has(item.type) || mentionsTarget(item)) {
      gap(item, "RUST_AUDIT_SOURCE_BOUNDARY_OPEN");
      if (["inner_attribute_item", "macro_invocation"].includes(item.type)) moduleBindingOpen = true;
    }
  }
  if (declarations.length !== functions.size || moduleBindingOpen) {
    if (declarations.length !== functions.size) gap(root, "RUST_AUDIT_DECLARATION_AMBIGUOUS");
    return { declarations, calls, gaps };
  }

  for (const [callerIdentity, { item, owner, receiver, definition }] of functions) {
    const body = item.childForFieldName("body");
    if (!body || body.hasError) {
      gap(item, body ? "RUST_AUDIT_BODY_PARSE_FAILED" : "RUST_AUDIT_BODY_UNOBSERVED");
      continue;
    }
    const candidateCalls = [];
    const possibleBindings = new Set();
    const directNames = new Set();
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
      if (node.type === "macro_invocation") {
        gap(node, "RUST_AUDIT_MACRO_UNASSESSED");
        if (node.parent?.type === "block" || node.parent?.type === "expression_statement" || mentionsTarget(node)) scopeOpaque = true;
        continue;
      }
      if (node.type === "call_expression") {
        const callee = node.childForFieldName("function");
        const name = callee?.type === "identifier" ? callee : callee?.childForFieldName("name") ?? callee?.childForFieldName("field");
        const symbol = name ? identifier(name) : null;
        const receiverNode = callee?.childForFieldName("value");
        const qualifier = callee?.childForFieldName("path");
        let identity = null;
        if (callee?.type === "identifier" && !imported.has(symbol)) identity = symbol;
        if (callee?.type === "scoped_identifier" && qualifier?.text === "self") identity = symbol;
        if (callee?.type === "scoped_identifier" && owner && qualifier?.text === "Self") identity = owner + "::" + symbol;
        if (callee?.type === "field_expression" && owner && receiver && receiverNode?.text === "self"
          && functions.get(owner + "::" + symbol)?.receiver === receiver) identity = owner + "::" + symbol;
        if (name) directNames.add(name.id);
        if (!functions.has(identity)) {
          gap(node, "RUST_AUDIT_CALL_TARGET_UNBOUND");
        } else if (targets.has(symbol) || targets.has(identity)) {
          candidateCalls.push({ caller: definition.symbol, callerIdentity, callee: symbol, calleeIdentity: identity,
            evidence: "rust_ast_binding", ...location(name) });
        }
      }
      if (["identifier", "field_identifier", "shorthand_field_identifier"].includes(node.type) && targetNames.has(identifier(node))) {
        const parent = node.parent;
        const isDeclaration = parent?.id === item.id && item.childForFieldName("name")?.id === node.id;
        const isCallee = directNames.has(node.id);
        if (!isDeclaration && !isCallee) {
          // In this restricted module, an arbitrary occurrence could shadow or export the effect.
          if (node.type !== "field_identifier") possibleBindings.add(identifier(node));
          gap(node, "RUST_AUDIT_PROTECTED_REFERENCE_UNBOUND");
        }
      }
      pending.push(...node.namedChildren);
    }
    if (!scopeOpaque) calls.push(...candidateCalls.filter(call => call.calleeIdentity.includes("::")
      || !possibleBindings.has(call.callee)));
  }
  // A clean syntactic census can be checked in an isolated crate without loading project code.
  // A partial census retains its independent binding evidence and cannot certify closure.
  if (gaps.length === 0) {
    const unconfined = root.descendantsOfType(compilerScopeNodes).find(node =>
      !testOnly.some(([start, end]) => node.startIndex >= start && node.endIndex <= end) &&
      !(node.type === "attribute_item" && inertAttributes.has(node.namedChild(0)?.namedChild(0)?.text) && !node.text.includes("!")));
    if (unconfined) {
      gap(unconfined, "RUST_AUDIT_COMPILER_SCOPE_UNASSESSED");
      return { declarations, calls, gaps };
    }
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
