---
name: nn-code
description: 使用全局 nn-code 和显式模型包做单次字面搜索、符号与引用、调用链及局部值流查询，读取已确认结果、覆盖范围、未决原因和模型执行过程。
---

# 使用 nn-code

从 PATH 运行 `nn-code`。本机交付入口为 `~/.local/bin/nn-code`，发布包位于
`~/.local/share/nn-code/releases/request-logs-20261205`。该目录的 `model-catalog.json` 列出模型包路径、版本和用途。
以下命令使用显式模型包，便于核对当前请求实际加载的版本。运行需要本机 `node`，搜索需要 `rg`。
按语言使用本机的 Python、Rust、Clang 或 Xcode Swift 工具链。

```sh
export REPO='/absolute/path/to/repo'
export NN_MODELS="$HOME/.local/share/nn-code/releases/request-logs-20261205/models"
command -v nn-code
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
对输出可能截断的查询，可加 `--stdout-byte-grant 2420,400000`。给两档递增的字节上限后，模型可在同一命令内针对实际截断补查一次。
两次仍有覆盖缺口时返回 `incomplete`，已获得的匹配可作为前缀。退出 0 表示完整命中，1 表示完整无匹配。
正则、忽略大小写、自定义 glob 和多个 search scope 使用相应的 `rg` 命令。文本匹配由实际 RG 提供。

## TypeScript 和 JavaScript

同一组模型包用于两种语言。JS 设置 `NN_LANGUAGE=js`，并将示例文件和证据范围改为 JS 项目的实际路径。
跨文件引用要把使用位置、目标声明、重导出链条及实际需要的项目配置都列入 scope。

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

调用也可用 `--anchor-file`、`--anchor-line`、`--anchor-column` 从确切调用点起步。支持的局部值流可从写点用
`sink` 追后续读取和同文件调用参数。对已支持的同步调用返回来源，从精确读点用 `origin --max-depth 3`，
并传 `--calls-model-package "$NN_MODELS/tsjs/calls/candidate.json"`。两跳参数流也需该子模型。
静态属性来源使用 `--property-origin` 和 `tsjs/properties/candidate.json`。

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

文件版覆盖已支持的普通函数、同文件直接引用和局部读写。下列 `origin` 以准确的读点为锚。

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
保留 `rust/rust-origin/candidate.json` 作为主模型包。需要跨一级外部模块时使用固定 Git 树：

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
`request.json` 包含原始参数、工作目录、时间、耗时和实际退出码。新版 `response.json` 保存原始 JSON 回执。
新版候选行的 `responsePointer` 是指向回执中真实候选组的 JSON Pointer。候选向量保存在回执，分数、选择和核验证据沿同一回执查询。
没有生成候选的请求保留空候选文件。自动收集的候选用 `trainingEligible: false` 和空 `goldLabel` 标记。复用训练时先核定独立真值，再按对应模型路由准入。

历史、回执和候选共用 10 GB 保留上限（10,000,000,000 字节）。达到上限时，按最旧开始清理完整记录。
旧候选池 `samples/candidates.jsonl` 和旧诊断索引 `debug.jsonl` 计入同一存储额度。
使用 `--no-log` 可关闭当次持久化。`NN_CODE_HOME` 可隔离整套日志，`--log-dir` 可指定当次日志目录。
`NN_CODE_LOG_MAX_BYTES` 可把字节上限设得更低。日志写入或容量异常用 stderr 的 `LOG_WRITE_FAILED` 表示，查询继续返回其实际结果。
