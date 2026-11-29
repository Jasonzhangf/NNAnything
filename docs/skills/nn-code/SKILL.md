---
name: nn-code
description: 使用全局安装的纯 Rust nn-code CLI（原生 .nnbin 推理 / 可选共享 nn-infer 服务，零 JS/TS 运行时依赖）进行多语言（Rust、TS/JS、Python、C++、Kotlin、Java、Swift）批量只读符号表、调用深度、值流与搜索策略查询，并自动在 ~/.nn-node 记录完整复盘日志与 64 维再训练样本。
---

# nn-code CLI 使用指南

`nn-code` 是多语言只读符号表、调用图、值流与搜索策略 CLI（100% 纯 Rust 原生二进制 `dist/bin/nn-code`，内置 `NNBIN001` `.nnbin` 推理，并可选连接共享 `nn-infer --http` 服务）。默认开启 debug 模式，stdout 默认返回精简批量摘要（目录扫描默认上限 100 条），完整 `facts.json` 与 `candidates.jsonl` 自动落盘至 `~/.nn-node`。

## 支持语言与子命令

### 子命令
- `nn-code query`: 单次多语言复合定位（一次返回声明、跨文件引用/别名追踪、前向调用链与值读写变化，并由 `code-r-binding` 在环裁决 `known`/`unknown`）
- `nn-code symbols`: 多语言符号表与导入关系查询（模型 `tsjs-symbols`）
- `nn-code calls` / `nn-code call-depth`: 调用深度 / 被调图查询（模型 `cli-calls`）
- `nn-code value-flow`: 精确词边界与读写角色值流追踪（模型 `cli-value-flow`）
- `nn-code search`: 原生搜索与 Shell 原语策略选择（模型 `cli-raw`）

### `symbols` 支持语言

- Python: `python`, `py`（`python3 ast.parse`）
- C++: `cpp`, `c++`, `cc`, `cxx`, `hpp`, `hh`, `h`（`clang++ -ast-dump=json`）
- Rust: `rust`, `rs`
- TypeScript / JavaScript: `typescript`, `ts`, `javascript`, `js`
- JVM / Swift: `kotlin` (`kt`), `java`, `swift`

## 常用命令（默认自动加载内置模型目录进行 `nn-infer --http` 打分）

无需额外传参，`nn-code` 默认自动加载 `training/weights/nn-code-models`（如需关闭模型打分可传 `--no-model`；高频调用也可先启动共享 `nn-infer --http 127.0.0.1:8787` 后传 `--model-server http://127.0.0.1:8787`）。

```bash
# 1. 查询指定目录下的符号表（默认自动调用 tsjs-symbols 打分并写入 ~/.nn-node）
nn-code symbols \
  --repo /path/to/repo \
  --language rust \
  --scope src \
  --compact

# 2. 按符号名或文件过滤
nn-code symbols \
  --repo /path/to/repo \
  --language cpp \
  --scope include,src \
  --symbol step \
  --file src/engine.cpp \
  --compact

# 3. 复用已启动的共享 nn-infer --http 服务（推荐高频查询场景）
nn-code symbols \
  --repo /path/to/repo \
  --language ts \
  --scope src \
  --model-server http://127.0.0.1:8787 \
  --model tsjs-symbols \
  --compact

# 4. 调用深度与被调图（必须提供 --entry-file、--entry-symbol、--max-depth、--scope）
nn-code calls \
  --repo /path/to/repo \
  --entry-file src/index.ts \
  --entry-symbol runMain \
  --max-depth 2 \
  --scope src \
  --compact

# 5. 值流追踪（必须提供 --anchor-file、--anchor-symbol、--scope）
nn-code value-flow \
  --repo /path/to/repo \
  --anchor-file src/index.ts \
  --anchor-symbol input \
  --scope src \
  --direction origin
```

## 关键参数

- `--repo <path>`: 目标仓库根目录（必填）
- `--language <lang>`: 目标语言或别名（必填）
- `--scope <prefix>`: 仓库内相对目录或文件前缀，可重复或逗号分隔（必填）
- `--symbol <name[,name2]>`: 精确符号名过滤，支持逗号分隔批量查询或重复传参
- `--limit <N>`: stdout 返回符号上限（目录扫描默认 `100`，`0` 表示不限制）
- `--full`: stdout 附带完整 `unifiedFacts`（默认精简输出 `factsSummary`，完整事实仍落盘 `~/.nn-node`）
- `--file <path>`: 精确仓库相对路径过滤
- `--model-server <url>`: 复用已运行的 `nn-infer --http` 服务地址
- `--models-dir <dir>`: 指定 `.nnbin` 模型目录并拉起临时 `nn-infer --http`
- `--model <name>`: 模型名（默认 `tsjs-symbols`）
- `--log-dir <dir>`: 覆盖日志目录（默认 `~/.nn-node/logs`，环境变量 `NN_CODE_LOG_DIR`）
- `--no-log`: 关闭单次请求落盘与样本采集
- `--debug` / `--no-debug`: 开启或关闭 debug 诊断（默认开启，`NN_CODE_DEBUG=1`）
- `--compact`: 输出单行紧凑 JSON

## 日志与样本采集（默认 `~/.nn-node`）

每次请求默认生成以下文件，供复盘与后续独立监督再训练使用（样本默认标记 `trainingEligible: false`、`goldLabel: null`，不直接自动采用）：

- `~/.nn-node/logs/<runId>/request.json`: 原始请求参数与时间戳
- `~/.nn-node/logs/<runId>/facts.json`: 原始解析符号表与去语言化 `UnifiedRelationFacts`
- `~/.nn-node/logs/<runId>/candidates.jsonl`: 64 维候选向量 `x`、`missingMode`、模型打分与选择结果
- `~/.nn-node/logs/<runId>/response.json`: 完整 CLI 输出
- `~/.nn-node/logs/<runId>/debug.json`: 进程、耗时与候选统计信息
- `~/.nn-node/samples/candidates.jsonl`: 跨请求汇总的 64 维候选样本池
- `~/.nn-node/debug.jsonl`: 每次运行的摘要日志

## 标准开发、训练与全局发布流程（每次迭代必须按序执行）

1. 样本回收与真实路径去重：
   - 从 `~/.nn-node/logs/` 与 `~/.nn-node/samples/candidates.jsonl` 提取真实仓库运行记录，按 `(direction, repo, scope, ...)` 不同真实路径去重（跳过 `/var/folders`、`/tmp` 合成临时目录），过滤与既有样本同向量冲突的标签。
2. 自动回归重训与 `loss <= 0.005` 门禁：
   - 运行 `node scripts/auto-retrain-from-nn-node.mjs --notify-collab`（或四方向全量 `node scripts/train-nn-code-models.mjs`）。
   - 仅当 `finalLoss <= 0.005` 且留出 DEV 集 `regressed === 0`、新样本 `newSampleFailures === 0` 时，才将新样本合入 `training/samples/neural-cli/nn-code-corpus/` 并更新 `.package.json` / `.nnbin`（保持 `uncalibrated/not_applied`）；出现回归或 loss 未达标时拒绝合入并投递设计负责人。
3. 黑盒回归验收：
   - 每次 Bug 修复或训练更新必须补齐黑盒 CLI 回归（`tests/cli-nncode-multilang.test.mjs`、`tests/cli-nncode-auto-retrain.test.mjs` 等），并执行 `git diff --check` 与 `node scripts/check-layout.mjs`。
4. 全局编译安装与 Skill 同步（必须执行，供所有 Antigravity / Codex 会话使用）：
   - 运行 `node application/cli-runner/install-global.mjs`，编译最新 Rust 二进制 `dist/bin/nn-code` 与 `dist/bin/nn-infer`、链接到 `/Users/fanzhang/.local/bin`，并将本 `SKILL.md` 同步到 `~/.gemini/config/skills/nn-code/SKILL.md`（Antigravity）和 `~/.codex/skills/nn-code/SKILL.md`（Codex）。
5. 版本提交与推送：
   - 将源码、黑盒测试、更新后的 `SKILL.md` 及 `training/samples/neural-cli/nn-code-corpus/` 训练样本库提交并推送到远端分支。

## 错误与 Bug 反馈路由

- 使用 `nn-code` 遇到使用错误、异常或 Bug 时，默认通过 Collab 投递给 `appsdk.Grace`（附复现命令、`~/.nn-node/logs/<runId>/` 路径与原始错误信息）。
- 如果 `appsdk.Grace` 不可达或不可用，则通过 Collab 投递给 `appsdk.Jenny`。
