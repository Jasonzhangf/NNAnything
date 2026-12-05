---
name: nn-code
description: 使用全局 nn-code 和显式模型包对 TypeScript、JavaScript、Python、Rust、C++ 和 Swift 执行字面搜索、符号与引用、调用路径和局部值流查询。
---

# nn-code CLI 使用指南

全局入口为 `~/.local/bin/nn-code`。本机六语言包安装在
`~/.local/share/nn-code/releases/swift-20261204`。各命令的参数、模型目录和语言范围见该发布目录的
`README.md`。可在 `model-catalog.json` 查询模型的相对路径、版本和领域。
每次模型查询用 `--model-package` 指定对应的 `candidate.json`，组合查询也按用法提供各子模型包。

## 常见用法

先设 `REPO` 为目标仓库根。目录、范围和文件参数均相对于该根。位置从第 1 行和第 1 列开始。

```sh
models="$HOME/.local/share/nn-code/releases/swift-20261204/models"
nn-code search --repo "$REPO" --scope Sources --pattern loadConfig \
  --fixed-strings --model-package "$models/search/candidate.json"
nn-code symbols --language swift --repo "$REPO" --scope Sources/Job.swift \
  --symbol loadConfig --include-references --result-mode all \
  --model-package "$models/swift/query/candidate.json"
nn-code calls --language swift --repo "$REPO" --scope Sources/Job.swift \
  --anchor-file Sources/Job.swift --anchor-line "$LINE" --anchor-column "$COLUMN" \
  --max-depth 2 --model-package "$models/swift/query/candidate.json"
nn-code value-flow --language swift --repo "$REPO" --scope Sources/Job.swift \
  --anchor-file Sources/Job.swift --anchor-line "$LINE" --anchor-column "$COLUMN" \
  --direction origin --max-depth 1 --model-package "$models/swift/query/candidate.json"
```

把 `--direction` 设为 `sink`，可从局部写入定位覆盖写前的首个直接读取。Swift 语义范围为授权的一个自包含
`.swift` 文件中的普通自由函数、直接调用和直线局部整数值流。动态绑定、复杂控制流及未能证实闭合的范围会保留未决原因。
Swift 语义查询依赖 Xcode Swift 工具链。搜索使用本机 `rg`，原生入口通过相邻的 Node worker 执行模型查询。

## 核对结果

- 字面搜索退出 0 表示有命中，1 表示完整无匹配，2 表示执行失败或覆盖不足。
- 语义查询退出 0 表示完成。具名声明缺失用 `outcome=not_found` 表达。
  部分覆盖或未决退出 2，参数无效或范围未经授权退出 4。
- 递归调用和值流结果应核对实际读取、模型包及选择、已确认路径、开放范围与停止原因。
  部分结果中的确证边可以单独引用。对开放范围保留未决。
- `--evidence-only` 用于已有的编译器或直接文本查询对照。旧候选诊断使用 `--candidate-view`。
  复盘模型行为时，保留实际 argv、退出码和原始 JSON 里的 `trace`。
