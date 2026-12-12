import { realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, extname, isAbsolute, join, relative, sep } from "node:path";
import ts from "typescript";
import { git, isConfig, scriptExtensions } from "./inputs.mjs";

const declarationKinds = new Map([
  [ts.SyntaxKind.FunctionDeclaration, "function"],
  [ts.SyntaxKind.ClassDeclaration, "class"],
  [ts.SyntaxKind.InterfaceDeclaration, "interface"],
  [ts.SyntaxKind.TypeAliasDeclaration, "type"],
  [ts.SyntaxKind.EnumDeclaration, "enum"],
  [ts.SyntaxKind.ModuleDeclaration, "namespace"],
]);

const position = (source, node) => {
  const at = source.getLineAndCharacterOfPosition(node.getStart(source));
  return { file: source.fileName, line: at.line + 1, column: at.character + 1 };
};

export function parseScript(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const rows = [];
  const modules = [];
  const gaps = source.parseDiagnostics.map(diagnostic => {
    const at = source.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    return { file, line: at.line + 1, column: at.character + 1, code: "TSJS_PARSE_ERROR", detail: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n") };
  });
  if (gaps.length) return { rows, modules, gaps };

  function declare(name, declaration, kind) {
    if (name && ts.isBindingPattern(name)) {
      for (const element of name.elements) {
        if (ts.isBindingElement(element)) declare(element.name, element, kind);
      }
      return;
    }
    const target = name?.text
      ?? (declaration.modifiers?.some(item => item.kind === ts.SyntaxKind.DefaultKeyword) ? "default" : undefined);
    if (target !== undefined) {
      rows.push({ kind: "declares", from: file, to: target, evidence: "ast", declarationKind: kind, source: position(source, name ?? declaration) });
    }
  }

  for (const node of source.statements) {
    const kind = declarationKinds.get(node.kind);
    if (kind) declare(node.name, node, kind);
    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) declare(declaration.name, declaration, "binding");
    }
    if (ts.isExportAssignment(node) && !node.isExportEquals) declare(undefined, node, "default_export");
    const specifier = node.moduleSpecifier;
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && specifier && ts.isStringLiteral(specifier)) {
      modules.push({ kind: ts.isImportDeclaration(node) ? "imports" : "reexports", specifier: specifier.text, source: position(source, specifier) });
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const reference = node.moduleReference.expression;
      if (reference && ts.isStringLiteral(reference)) {
        modules.push({ kind: "imports", specifier: reference.text, source: position(source, reference), requireMode: true });
      }
    }
  }

  const pending = [source];
  const directRequires = new Set();
  const requires = [];
  let requireMayBeShadowed = false;
  while (pending.length) {
    const node = pending.pop();
    if (ts.isCallExpression(node)) {
      const call = node.expression;
      if (call.kind === ts.SyntaxKind.ImportKeyword) {
        gaps.push({ ...position(source, call), code: "DYNAMIC_MODULE_TARGET" });
      }
      if (ts.isIdentifier(call) && call.text === "require") {
        directRequires.add(call);
        requires.push(node);
      }
    }
    if (ts.isIdentifier(node) && ((node.text === "require" && !directRequires.has(node)) || node.text === "eval") ||
        ts.isWithStatement(node)) requireMayBeShadowed = true;
    if (node.kind === ts.SyntaxKind.ImportType) {
      gaps.push({ ...position(source, node), code: "IMPORT_TYPE_TARGET_UNVERIFIED" });
    }
    ts.forEachChild(node, child => { pending.push(child); });
  }
  for (const node of requires) {
    const literal = node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0]) ? node.arguments[0] : null;
    if (requireMayBeShadowed || !literal || (ts.isExternalModule(source) && extname(file) !== ".cjs")) {
      gaps.push({ ...position(source, node.expression), code: "COMMONJS_BINDING_UNVERIFIED" });
      continue;
    }
    modules.push({ kind: "imports", specifier: literal.text, source: position(source, literal), requireMode: "js" });
  }
  return { rows, modules, gaps };
}

export function directories(files) {
  const result = new Set(["."]);
  for (const path of files) {
    for (let parent = dirname(path); !result.has(parent); parent = dirname(parent)) result.add(parent);
  }
  return result;
}

const defaultOptions = {
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowJs: true, resolveJsonModule: false,
};

const nodeEsmOptions = {
  module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, allowJs: true,
};

function exactNodeEsmPath(file, specifier) {
  if (extname(file) !== ".mjs" || !/^\.\.?\//.test(specifier) ||
      !/\.[cm]?js$/.test(specifier) || /[\x00-\x1f\x7f?#%\\]/.test(specifier)) return null;
  return join(dirname(file), specifier);
}

function findNearest(file, files, excluded, candidates) {
  for (let directory = dirname(file); ; directory = dirname(directory)) {
    for (const name of candidates) {
      const path = join(directory, name);
      if (Object.hasOwn(files, path) || excluded.has(path)) return path;
    }
    if (directory === ".") return null;
  }
}

const location = (repo, path) => {
  const rel = isAbsolute(path) ? relative(repo, path) : path;
  return rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) ? null : rel || ".";
};

export function createResolver(repo, files, dirs, excludedConfigs) {
  const configs = new Map();
  const unavailable = new Set(excludedConfigs);
  for (const [path, entry] of Object.entries(files)) {
    if (!isConfig(path)) continue;
    if (typeof entry.text !== "string") {
      unavailable.add(path);
      continue;
    }
    if (path === "package.json" || path.endsWith("/package.json")) {
      try {
        const value = JSON.parse(entry.text);
        if (value === null || typeof value !== "object" || Array.isArray(value)) unavailable.add(path);
      } catch {
        unavailable.add(path);
      }
    }
  }
  const paths = Object.keys(files);
  const host = {
    getCurrentDirectory: () => repo,
    useCaseSensitiveFileNames: true,
    realpath: path => path,
    fileExists(path) { return Object.hasOwn(files, location(repo, path)); },
    directoryExists(path) { return dirs.has(location(repo, path)); },
    readFile(path) {
      const rel = location(repo, path);
      return rel !== null && Object.hasOwn(files, rel) && isConfig(rel) ? files[rel].text : undefined;
    },
    readDirectory(root, extensions, exclude, include, depth) {
      return ts.matchFiles(root, extensions, exclude, include, true, repo, depth, path => {
        const rel = location(repo, path);
        return {
          files: paths.filter(item => dirname(item) === rel).map(item => item.slice(rel === "." ? 0 : rel.length + 1)),
          directories: [...dirs].filter(item => item !== rel && dirname(item) === rel)
            .map(item => item.slice(rel === "." ? 0 : rel.length + 1)),
        };
      }, path => path);
    },
  };

  function configFor(file) {
    const config = findNearest(file, files, unavailable, ["tsconfig.json", "jsconfig.json"]);
    if (config === null) return { config, options: defaultOptions, members: null, error: null };
    if (unavailable.has(config)) return { config, error: "Nearest project configuration has no usable indexed content", members: null };
    if (configs.has(config)) return configs.get(config);
    const absolute = join(repo, config);
    const read = ts.readConfigFile(absolute, host.readFile);
    const parsed = read.error ? undefined : ts.parseJsonConfigFileContent(read.config, host, dirname(absolute), {}, absolute);
    const error = read.error ?? parsed?.errors.find(item => item.code !== 18003);
    const record = {
      config,
      options: parsed?.options,
      members: new Set(parsed?.fileNames ?? []),
      error: error ? ts.flattenDiagnosticMessageText(error.messageText, "\n")
        : parsed?.projectReferences?.length ? "Project references are outside this indexer's binding scope" : null,
    };
    configs.set(config, record);
    return record;
  }

  return (file, modules) => {
    const rows = [];
    const gaps = [];
    const excluded = [];
    const inputs = new Set();
    const probes = new Set();
    if (modules.length === 0) return { rows, gaps, excluded, inputs: [], probes: [] };
    const absolute = join(repo, file);
    const project = configFor(file);
    const outsideProject = project.members !== null && !project.members.has(absolute);
    const excludedProbes = new Set();
    function observeInput(path) {
      const rel = location(repo, path);
      if (rel === null) return;
      inputs.add(rel);
      if (unavailable.has(rel)) excludedProbes.add(rel);
    }
    const resolutionHost = {
      ...host,
      fileExists(path) {
        observeInput(path);
        return host.fileExists(path);
      },
      readFile(path) {
        observeInput(path);
        return host.readFile(path);
      },
      directoryExists(path) {
        const rel = location(repo, path);
        if (rel !== null) probes.add(rel);
        return host.directoryExists(path);
      },
    };
    if (project.config) inputs.add(project.config);
    const manifest = findNearest(file, files, unavailable, ["package.json"]);
    let packageType;
    let brokenManifest = false;
    if (manifest) {
      inputs.add(manifest);
      try {
        const value = JSON.parse(files[manifest].text);
        if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected package object");
        packageType = value.type;
      } catch {
        brokenManifest = true;
      }
    }
    for (const edge of modules) {
      if (edge.specifier.startsWith("node:") && isBuiltin(edge.specifier)) {
        excluded.push({ ...edge.source, specifier: edge.specifier, reason: "NODE_BUILTIN" });
        continue;
      }
      if (brokenManifest) {
        gaps.push({ ...edge.source, code: "PACKAGE_CONFIG_UNVERIFIED", config: manifest, specifier: edge.specifier });
        continue;
      }
      const nodeTarget = outsideProject && !edge.requireMode ? exactNodeEsmPath(file, edge.specifier) : null;
      if (project.error || (outsideProject && nodeTarget === null)) {
        gaps.push({ ...edge.source, code: "PROJECT_CONFIG_UNVERIFIED", config: project.config,
          detail: project.error ?? "Source is outside the nearest compiler project's file set", specifier: edge.specifier });
        continue;
      }
      if (!project.config && !edge.specifier.startsWith(".")) {
        gaps.push({ ...edge.source, code: "LOCAL_MODULE_CONFIG_REQUIRED", specifier: edge.specifier });
        continue;
      }
      if (edge.requireMode === "js" && extname(file) !== ".cjs" && (extname(file) !== ".js" || packageType !== "commonjs")) {
        gaps.push({ ...edge.source, code: "COMMONJS_BINDING_UNVERIFIED", specifier: edge.specifier, config: manifest });
        continue;
      }
      const config = nodeTarget === null ? project.config : null;
      const options = nodeTarget !== null ? nodeEsmOptions : !project.config && edge.requireMode === "js"
        ? { ...defaultOptions, module: ts.ModuleKind.Node16, moduleResolution: ts.ModuleResolutionKind.Node16 }
        : project.options;
      excludedProbes.clear();
      const mode = nodeTarget !== null ? ts.ModuleKind.ESNext : edge.requireMode ? ts.ModuleKind.CommonJS
        : ts.getImpliedNodeFormatForFile(absolute, undefined, resolutionHost, options);
      const resolved = ts.resolveModuleName(edge.specifier, absolute, options, resolutionHost, undefined, undefined, mode).resolvedModule;
      if (excludedProbes.size) {
        gaps.push({ ...edge.source, code: "MODULE_CONFIG_OUTSIDE_INDEX", specifier: edge.specifier, configs: [...excludedProbes] });
        continue;
      }
      const target = resolved && location(repo, resolved.resolvedFileName);
      if (!target || (nodeTarget !== null && target !== nodeTarget) ||
          !Object.hasOwn(files, target) || !scriptExtensions.includes(extname(target))) {
        gaps.push({ ...edge.source, code: "MODULE_TARGET_UNRESOLVED", specifier: edge.specifier, config });
        continue;
      }
      inputs.add(target);
      if (!files[target].syntax || files[target].syntax.gaps.some(gap => gap.code === "TSJS_PARSE_ERROR")) {
        gaps.push({ ...edge.source, code: "MODULE_TARGET_SOURCE_UNVERIFIED", specifier: edge.specifier, target, config });
        continue;
      }
      rows.push({
        kind: edge.kind, from: file, to: target, source: edge.source, specifier: edge.specifier,
        evidence: "compiler", config, packageConfig: manifest,
        resolution: nodeTarget !== null ? "node_esm_exact"
          : config ? "project" : edge.requireMode === "js" ? "node16_require" : "default_bundler",
      });
    }
    return { rows, gaps, excluded, inputs: [...inputs], probes: [...probes] };
  };
}

const endpoints = {
  objects: ["Object", "Owner"], relations: ["From", "To"], transitions: ["From", "To"],
  decisions: ["Object", "Op"], protocols: ["WireKey", "TargetOp"], events: ["Producer", "Consumer"],
  permissions: ["Actor", "Target"], resources: ["Resource", "Owner"], config: ["Key", "SourcePriority"],
};

export function tablesOf(file, captured, freshness) {
  return Object.entries(captured.tables ?? {}).flatMap(([kind, entries]) => entries.map(data => {
    const [from, to] = endpoints[kind];
    const locator = data.Source?.startsWith(file + ":") ? Number(data.Source.slice(file.length + 1)) : null;
    const source = locator ? { file, line: locator } : { file };
    return {
      kind, from: data[from] || file, to: data[to] || null, object: data.Object ?? data.Event,
      source, evidence: freshness === undefined ? "source_table" : "project_map", freshness, data,
    };
  }));
}

export function mapFreshness(repo, meta, context) {
  const anchors = typeof meta.source_paths === "string" ? [meta.source_paths] : meta.source_paths;
  if (meta.mode === "extracted" || !meta.updated_at || !context.commit || !/^[0-9a-f]{4,64}$/i.test(meta.verified_commit ?? "") ||
      !Array.isArray(anchors) || !anchors.length || anchors.some(path => typeof path !== "string" || isAbsolute(path) ||
        path.split("/").some(part => part === "." || part === ".." || part === ".git" || part === ""))) return "unknown";
  for (const path of anchors) {
    const absolute = join(repo, path);
    try {
      if (realpathSync(absolute) !== absolute) return "unknown";
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return "stale";
      throw error;
    }
  }
  try {
    git(repo, ["rev-parse", "--verify", "--quiet", meta.verified_commit + "^{commit}"]);
  } catch (error) {
    if (error.status === 1) return "unknown";
    throw error;
  }
  const dirty = git(repo, ["--literal-pathspecs", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...anchors]);
  const committed = git(repo, ["--literal-pathspecs", "diff", "--name-only", "-z", meta.verified_commit, context.commit, "--", ...anchors]);
  if (dirty.length || committed.length) return "stale";
  return "fresh";
}
