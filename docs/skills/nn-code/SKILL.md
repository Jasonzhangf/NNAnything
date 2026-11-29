---
name: nn-code
description: 使用全局安装的 nn-code CLI（Rust 二进制包装 + 共享 nn-infer 推理服务）进行多语言（TS/JS、Python、C++、Rust、Kotlin、Java、Swift）只读符号表与引用查询，并自动在 ~/.nn-node 记录完整复盘日志与 64 维再训练样本。
---

# nn-code CLI 使用指南

`nn-code` 是多语言只读符号表与引用查询 CLI（编译为原生 Rust 二进制 `nn-code`，与共享 `nn-infer` HTTP 推理服务解耦）。默认开启 debug 模式，所有请求均在 `~/.nn-node` 下自动落盘复盘日志与 64 维候选样本。

## 支持语言与子命令

### 子命令
- `nn-code symbols`: 多语言符号表与导入关系查询（模型 `tsjs-symbols`）
- `nn-code calls` / `nn-code call-depth`: 调用深度 / 被调图查询（模型 `cli-calls`）
- `nn-code value-flow`: 文件内/跨文件值流追踪（模型 `cli-value-flow`）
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
- `--symbol <name>`: 精确符号名过滤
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

## 安装或更新全局二进制与 Skill

```bash
node application/cli-runner/install-global.mjs
```

## 样本回收与自动回归训练闭环

```bash
# 从 ~/.nn-node/samples/candidates.jsonl 筛选已标注样本并运行 loss<=0.005 自动回归验证
# 无回归时自动合入训练库并更新候选 .nnbin；若出现回归则拒绝合入并通知设计负责人
node scripts/auto-retrain-from-nn-node.mjs --notify-collab
```

## 错误与 Bug 反馈路由

- 使用 `nn-code` 遇到使用错误、异常或 Bug 时，默认通过 Collab 投递给 `appsdk.Grace`（附复现命令、`~/.nn-node/logs/<runId>/` 路径与原始错误信息）。
- 如果 `appsdk.Grace` 不可达或不可用，则通过 Collab 投递给 `appsdk.Jenny`。
