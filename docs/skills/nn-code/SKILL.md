---
name: nn-code
description: 代码查找的必用入口。查询固定字面量、符号声明和引用、调用链、写入来源或值的去向时，按本 Skill 运行全局 nn-code 和对应模型，读取确认结果、覆盖范围及未知原因。
---

# 使用 nn-code

## 什么时候必须用

TS、JS、Python、Rust、C++ 和 Swift 的代码查询按下表选择首个查询命令。

| 想知道什么 | 首个命令 |
| --- | --- |
| 一个固定词句在哪些行出现 | `nn-code search`。适用于单范围、大小写敏感的单行字面量。 |
| 符号在哪里声明，哪些位置引用该声明 | `nn-code symbols`。查引用时加 `--include-references` 或使用下面的语言专用入口。 |
| 某个调用点连到哪里，或入口后面有哪些调用 | `nn-code calls`。同一次命令传入证据范围及 `--max-depth`。 |
| 当前值来自哪次写入，某次写入流向哪里 | `nn-code value-flow`。给出准确位置和 `origin` 或 `sink`。 |

优先用已知文件和行列直接构造请求。找文件、补未知锚点、做正则或使用自定义 glob 时可以直接用 `rg`。
拿到 `partial`、`incomplete` 或 `rejected`，先读回执的范围和原因。只对未闭合部分补查。工具或包缺失时记录具体原因后继续查证。
正常工作使用默认日志。验收、性能对照和故障复现可用独立日志目录。

## 从当前安装取得模型

本机从 PATH 运行 `nn-code`。安装包的 `model-catalog.json` 列出模型路径和版本。
以下命令解析当前二进制所在的本地发布包。使用显式模型包调用。运行需要本机 `node`，搜索需要 `rg`。
按语言使用本机的 Python、Rust、Clang 或 Xcode Swift 工具链。

```sh
export REPO='/absolute/path/to/repo'
NN_CODE_BIN=$(command -v nn-code)
NN_RELEASE=$(node -p 'require("node:path").resolve(require("node:fs").realpathSync(process.argv[1]), "../../..")' "$NN_CODE_BIN")
test -r "$NN_RELEASE/model-catalog.json"
export NN_MODELS="$NN_RELEASE/models"
```

`--scope`、`--anchor-file` 和 `--entry-file` 均用仓库相对路径。行和调用参数中的字符列从 1 开始。
示例中的文件、符号名和行列需要换成目标仓库的实际位置。`--result-mode all` 在支持该参数的查询上要求范围闭合。
`--result-mode one` 可在取得一个已核验见证后结束。`origin` 从读点查到达写，`sink` 从写点查后续消费。
同一个请求可完成该路由支持的多跳。用 `--max-depth` 设定请求范围。

## 字面搜索和 RG 对照

```sh
nn-code search --repo "$REPO" --scope src --pattern 'loadConfig' \
  --fixed-strings --model-package "$NN_MODELS/search/candidate.json"
```

`--scope` 可以是一个目录或一个明确文件。模型入口支持一个非空、单行、区分大小写的字面量，目录使用 RG 默认的忽略规则。
需要与直接 RG 比较时，在同一源码快照上比较退出状态、仓库相对路径、行、原文和匹配跨度。

```sh
rg --no-config --json -n -F --no-follow -e 'loadConfig' -- "$REPO/src"
```

模型选择实际搜索、补查和终止，回执中的 `trace.commands` 记录执行过的 RG 和原始退出。
普通 `matches` 每行一个条目，保留该行的原始换行。非 UTF-8 行用 `text: null` 和 Base64 `textBytes`。非 UTF-8 路径用 `file: null` 和 Base64 `fileBytes`，路径基准见对应命令的 `cwd`。完整匹配跨度和原始载荷见 `rgMatches`。
对输出可能截断的查询，可加 `--stdout-byte-grant 2420,400000`。给两档递增的字节上限后，模型可在同一命令内针对实际截断补查一次。
两次仍有覆盖缺口时返回 `incomplete`，已获得的匹配可作为前缀。退出 0 表示完整命中，1 表示完整无匹配。
正则、忽略大小写、自定义 glob 和多个 search scope 使用相应的 `rg` 命令。文本匹配由实际 RG 提供。

## TypeScript 和 JavaScript

同一组模型包用于两种语言。`.js` 和 `.mjs` 均设置 `NN_LANGUAGE=js`，并传入源文件的实际路径。工具按 ES 模块观察 `.mjs`，包括没有显式 import 或 export 的文件。
单文件具名引用支持 `.ts`、`.js` 和 `.mjs` 实现文件。`REFERENCE_SOURCE_EXTENSION_UNSUPPORTED` 表示文件种类超出该路由的支持域。`REFERENCE_SCOPE_REQUIRES_SINGLE_FILE` 表示该请求须改用明确文件。
查询单个 `.mjs` 的本地声明及引用时，无关静态导入可以保留在原文件中。导入声明中出现查询名称、动态导入或模块语法无法核实时，读取 `trace.referencePhase` 了解未决范围。
跨文件具名重导出使用三或四个受支持的实现文件。把使用位置、目标声明、重导出链条及实际需要的项目配置列入 scope。遇到扩展名不受支持时，回执给出具体文件。

```sh
NN_LANGUAGE=ts
NN_FILE=src/main.ts
nn-code symbols --repo "$REPO" --language "$NN_LANGUAGE" --scope src \
  --symbol loadConfig --result-mode all --model-package "$NN_MODELS/tsjs/symbols/candidate.json"
nn-code symbols --repo "$REPO" --language "$NN_LANGUAGE" --scope "$NN_FILE" \
  --scope src/config.ts --scope src/exports.ts --scope tsconfig.json --symbol loadConfig --include-references \
  --result-mode all --model-package "$NN_MODELS/tsjs/references/candidate.json"
nn-code calls --repo "$REPO" --language "$NN_LANGUAGE" --scope "$NN_FILE" --scope src/config.ts \
  --entry-file "$NN_FILE" --entry-symbol run --result-mode all --max-depth 2 \
  --model-package "$NN_MODELS/tsjs/calls/candidate.json"
nn-code value-flow --repo "$REPO" --language "$NN_LANGUAGE" --scope "$NN_FILE" \
  --anchor-file "$NN_FILE" --anchor-symbol result --anchor-line 12 --anchor-column 10 \
  --direction origin --max-depth 1 --model-package "$NN_MODELS/tsjs/values/candidate.json"
```

具名调用入口使用文件顶层有实现的函数声明。用 `--anchor-file`、`--anchor-line`、`--anchor-column` 可以从该受支持函数体内的确切调用点起步。遇到 `MODEL_CALL_ENTRY_UNSUPPORTED` 或 `MODEL_CALL_ENTRY_UNOBSERVED`，从 `trace.entry` 查源文件回执和同名声明位置。用已核验位置调整请求或保留未知。
对 `.js` 或 `.mjs` 的有界静态调用链，可逐个传入入口、中间文件和目标文件作为 scope，并在同一次请求内设置所需深度。
如果 JavaScript 同文件无实参调用的语义诊断只涉及独立函数，`calls` 可返回通过模型选择和编译器绑定核对的调用边。用 `--full` 查看保留的诊断及证据。影响绑定的诊断仍会使该调用未决。
TypeScript 的一跳具名调用支持同一编译项目内的工作区包显式导出子路径。用 `--scope` 传入调用方、物理目标源码、物理包的 `package.json` 以及共同的 `tsconfig.json`。用 `--max-depth 1` 查询。回执中的 `workspace_export` 记下包入口、配置和目标。包链接越界、配置覆盖模块解析、跨编译项目或核验期间源码或配置变化时，受影响的边保持未决。
编译核验需要项目配置时，为每个实际需要的 `package.json`、`tsconfig.json` 或 `jsconfig.json` 追加一个仓库相对的 `--scope`。例如 `--scope packages/cli/tsconfig.json`。同时列出所需源码的范围。配置会供编译器核验调用关系。编译器仍无法绑定时，用回执中的读取与诊断说明哪些位置未决。
如果同语言调用的编译回执指出必要源码依赖为 `SOURCE_NOT_IN_OBSERVED_SET`，同时把该文件加入 `--scope` 和 `--read-file`，例如 `--scope src/types.ts --read-file src/types.ts`。多个依赖重复传入。模型按原调用证据选择，编译器才读取这些依赖作核验。读取结果见核验收据。依赖无法读取或编译器仍无法绑定时，相关调用返回未决。
调用链返回 `MODEL_CALL_COVERAGE_INCOMPLETE` 时，用 `coverage.openGapRefs` 对照顶层 `gaps`。缺口记录包含观察位置和源回执，`trace.observations` 保留候选无法纳入的具体原因。已核验的边仍在 `edges`。
支持的局部值流可从写点用
`sink` 追后续读取和同文件调用参数。对已支持的同步调用返回来源，从精确读点用 `origin --max-depth 3`，
并传 `--calls-model-package "$NN_MODELS/tsjs/calls/candidate.json"`。两跳参数流也需该子模型。
静态属性来源使用 `--property-origin` 和 `tsjs/properties/candidate.json`。
这些局部值流入口接受 `.mjs`。发现无效的 ES 模块语法时，回执保留读取证据与失败原因。动态绑定等无法核验的语义返回未决。

## Python

声明查询使用显式的 `.py` 文件。静态导入和两跳调用查询同时声明模块根及读取范围。
已验收的两跳入口覆盖最多三个平面源文件里的普通同步函数和可直接核验的调用。局部值流使用单文件直线赋值。

```sh
nn-code symbols --repo "$REPO" --language python --scope entry.py --scope helpers.py \
  --symbol load_config --result-mode all --model-package "$NN_MODELS/python/symbols/candidate.json"
nn-code symbols --repo "$REPO" --language python --module-root . \
  --scope entry.py --scope helpers.py --anchor-file entry.py --anchor-line 4 --anchor-column 12 \
  --follow-static-import --model-package "$NN_MODELS/python/symbols/candidate.json" \
  --alias-model-package "$NN_MODELS/python/aliases/candidate.json"
nn-code calls --repo "$REPO" --language python --module-root . \
  --scope entry.py --scope helpers.py --scope leaf.py --entry-file entry.py --entry-symbol run \
  --max-depth 2 --result-mode all --model-package "$NN_MODELS/python/calls/candidate.json" \
  --symbols-model-package "$NN_MODELS/python/symbols/candidate.json" \
  --alias-model-package "$NN_MODELS/python/aliases/candidate.json"
nn-code value-flow --repo "$REPO" --language python --scope entry.py \
  --anchor-file entry.py --anchor-symbol result --anchor-line 12 --anchor-column 12 \
  --direction origin --max-depth 1 --result-mode all --model-package "$NN_MODELS/python/values/candidate.json"
```

## Rust

文件版覆盖已支持的普通函数、同文件直接引用和局部读写。如果文件含宏、属性或其他未评估的作用域，`RUST_CALLER_SCOPE_UNASSESSED` 表示当前请求无法闭合引用或调用范围。保留读取回执并按未知处理。下列 `origin` 以准确的读点为锚。
用声明 v3 包查询具名普通顶层函数时，支持文件级 `//!`、`/*! … */` 文档和函数级 `///`、`/** … */` 文档。范围内各顶层项仍须通过完整性和资格核验。显式 `#[doc]`、`#![doc]`、条件属性、宏和其他范围缺口可能得到未决。从 `modelSelections` 与 `trace` 核对模型选择、属性观察和实际停止原因。旧 v2 包支持函数级文档。
文件版调用的 `--max-depth` 为 1 或 2。请求被拒绝时，读取 `parameterErrors` 中已定位的参数和要求。

```sh
nn-code symbols --repo "$REPO" --language rust --scope src/lib.rs \
  --symbol target --result-mode all --model-package "$NN_MODELS/rust/declarations/candidate.json"
nn-code symbols --repo "$REPO" --language rust --scope src/lib.rs --symbol target \
  --include-references --model-package "$NN_MODELS/rust/call/candidate.json"
nn-code calls --repo "$REPO" --language rust --scope src/lib.rs \
  --entry-file src/lib.rs --entry-symbol entry --max-depth 2 \
  --model-package "$NN_MODELS/rust/call/candidate.json"
nn-code value-flow --repo "$REPO" --language rust --scope src/lib.rs \
  --anchor-file src/lib.rs --anchor-symbol value --anchor-line 4 --anchor-column 9 \
  --direction origin --model-package "$NN_MODELS/rust/rust-origin/candidate.json"
```

`sink` 改用写点并同时传 `--sink-selector-package "$NN_MODELS/rust/rust-sink/candidate.json"`，
保留 `rust/rust-origin/candidate.json` 作为主模型包。跨一级外部模块的固定 Git 树调用从 crate root 进入，深度为 2。scope 使用一个逗号分隔参数，包含 crate root 及最多两个候选文件。revision 使用 `HEAD`、完整提交 ID 或完整的 `refs/heads/`、`refs/tags/` 引用。
固定树路由的入口是 crate root 文件中的普通顶层函数。root 须符合单外部模块和单显式导入的范围。遇到 `RUST_AST_OUTPUT_LIMIT`，从 `trace.astObservations` 读取停止文件，并在固定版本核对入口文件与范围。结果在此处保持未决。

```sh
nn-code calls --repo "$REPO" --language rust --revision HEAD --crate-root src/lib.rs \
  --scope src/lib.rs,src/transport.rs,src/transport/mod.rs --entry-file src/lib.rs \
  --entry-symbol entry --max-depth 2 --model-package "$NN_MODELS/rust/pinned/candidate.json" \
  --module-layout-model-package "$NN_MODELS/rust/rust-module/candidate.json" \
  --calls-model-package "$NN_MODELS/rust/call/candidate.json"
```

## C++

具名声明、直接引用、调用和局部整数值流使用明确授权的单个翻译单元。调用使用起始 callee 的准确位置。
两跳示例使用 `cpp/two-hop`，查一跳使用 `--max-depth 1` 和 `cpp/call`。

```sh
NN_FILE=src/main.cpp
nn-code symbols --repo "$REPO" --language cpp --scope "$NN_FILE" \
  --symbol target --result-mode all --model-package "$NN_MODELS/cpp/declaration/candidate.json"
nn-code symbols --repo "$REPO" --language cpp --scope "$NN_FILE" --symbol target \
  --include-references --result-mode all --model-package "$NN_MODELS/cpp/refs/candidate.json"
nn-code calls --repo "$REPO" --language cpp --scope "$NN_FILE" --anchor-file "$NN_FILE" \
  --anchor-line 4 --anchor-column 21 --max-depth 2 --model-package "$NN_MODELS/cpp/two-hop/candidate.json"
nn-code value-flow --repo "$REPO" --language cpp --scope "$NN_FILE" --anchor-file "$NN_FILE" \
  --anchor-line 5 --anchor-column 47 --direction origin --max-depth 1 \
  --model-package "$NN_MODELS/cpp/origin/candidate.json"
```

从局部写找覆盖写前的首个直接读，用写点、`--direction sink` 和 `cpp/sink/candidate.json`。

## Swift

支持单个自包含 Swift 文件里的普通自由函数、直接调用和直线局部整数值流。

```sh
NN_FILE=Sources/Job.swift
NN_SWIFT_MODEL="$NN_MODELS/swift/query/candidate.json"
nn-code symbols --repo "$REPO" --language swift --scope "$NN_FILE" \
  --symbol loadConfig --include-references --result-mode all --model-package "$NN_SWIFT_MODEL"
nn-code calls --repo "$REPO" --language swift --scope "$NN_FILE" --anchor-file "$NN_FILE" \
  --anchor-line 4 --anchor-column 35 --max-depth 2 --model-package "$NN_SWIFT_MODEL"
nn-code value-flow --repo "$REPO" --language swift --scope "$NN_FILE" --anchor-file "$NN_FILE" \
  --anchor-line 7 --anchor-column 12 --direction origin --max-depth 1 --model-package "$NN_SWIFT_MODEL"
```

只查声明时省略 `--include-references`。找覆盖写前的首个直接读时改用写点和 `sink`。
默认实参、动态调用、外部模块及不透明控制流可能使范围保持未决。输出保留仍被核验的直接边。
若外层执行环境拒绝 Swift 的编译器子沙箱，`SWIFT_COMPILER_UNAVAILABLE` 会保留真实编译器退出和 stderr。
以 `trace.compiler` 判断这是环境错误还是源码诊断。只有已核验的边可作为结果。

## 模型如何使用回执

读取 stdout 原始 JSON、退出码和 stderr。即使退出码非零，也解析 stdout。字段随语言和操作而异。

| 回执 | 可使用的结论 |
| --- | --- |
| 搜索 `matches` / `not_found`，覆盖 `complete` | 分别表示完整命中或完整无匹配。匹配内容保存在 `matches`，原始匹配跨度保存在 `rgMatches`。 |
| 语义 `achieved` | 使用已确认的声明、边或值流关系。只在相应语义的覆盖已闭合时，用 `outcome: not_found` 或闭合的空结果说明缺失。深度限制下只说明已请求范围。 |
| `partial` / `incomplete`，或覆盖有缺口 | 保留已核验前缀，剩余问题标记未知。用 `reasonCode` 或 `reasons`、范围缺口及 `trace.stoppedAt` 解释停止。 |
| `rejected` | 报告参数、权限、模型包或工具失败。若在读源前被拒，执行过程只到该关口。 |

先读取最终 `status` 和覆盖，再用 `reasons` 解释过程。补查成功后，`reasons` 仍可能保留首轮截断。
从 `model`、`modelSelections` 或对应的 `trace` 阶段提取实际加载的包、读源、选择、编译核验和停止原因。
候选分数用于排序。源码关系以已核验的证据为准。
上层模型可以据此选择把已核验结论交给用户、在明确授权下补范围或换正确的锚点，或保留未知。
例如调用第二跳未决时，报告第一跳已确认，再指出哪一个分支无法证明。若源码变化导致撤回，以回执中仍有效的结果为准。
`--evidence-only` 是已有的编译器或直接文本对照，`--candidate-view` 是旧候选诊断。模型路径的验证应保留真实模型调用回执。

独立压力套件中的已确认答案逐条对照真值。结论的适用范围是对应包、操作、语言、输入切片和覆盖。
`uncalibrated` 的模型分数没有概率含义。六语言 CLI 的安装实测与各路由的独立语义压力分别留证。

## 请求历史和样本

每次查询默认在 `~/.nn-node/logs/<runId>/` 写入 `request.json`、`response.json` 和 `candidates.jsonl`。有 stderr 时另外保存 `stderr.log`。
`request.json` 包含原始参数、工作目录、时间、耗时和实际退出码。`response.json` 保存 JSON 回执和实际评分所用的候选输入。默认 TS/JS 调用和值流的终端回执保持简洁。需要在终端查看候选输入时，使用 `--full`。
新版候选行的 `responsePointer` 是指向回执中真实候选组的 JSON Pointer。候选向量保存在回执，分数、选择和核验证据沿同一回执查询。
没有生成候选的请求保留空候选文件。自动收集的候选用 `trainingEligible: false` 和空 `goldLabel` 标记。复用训练时先核定独立真值，再按对应模型路由准入。

在本机运行 `nn-code-archive-samples`，一键扫描默认及已登记的日志目录，把可回放样本去重存入 NNAnything 的 `training/samples/nn-code-usage/`。保留每次出现的原始回执。仅剩候选行的记录也会保存，供补回上下文。用 `nn-code-archive-samples --verify` 仅从样本库检查归档和索引。需要指定扫描范围时可重复传 `--log-dir <目录>`。

历史、回执和候选共用 10 GB 保留上限（10,000,000,000 字节）。达到上限时，按最旧开始清理完整记录。
旧候选池 `samples/candidates.jsonl` 和旧诊断索引 `debug.jsonl` 计入同一存储额度。
使用 `--no-log` 可关闭当次持久化。`NN_CODE_HOME` 可隔离整套日志，`--log-dir` 可指定当次日志目录。
`NN_CODE_LOG_MAX_BYTES` 可把字节上限设得更低。日志写入或容量异常用 stderr 的 `LOG_WRITE_FAILED` 表示，查询继续返回其实际结果。
