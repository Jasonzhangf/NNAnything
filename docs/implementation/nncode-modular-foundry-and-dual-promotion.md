# `nn-code` 模块化微芯片组织、`/Volumes/Intel` 算子工坊与双通道自进化设计

- 日期：2026-12-30
- 状态：已获用户确认落盘，首颗试水芯片 `op-symbol-disambig` 启动验证
- 关联总纲：[unified-reasoning-roadmap-and-contract.md](../unified-reasoning-roadmap-and-contract.md)｜CLI 目标卡：[objectives/cli.md](../objectives/cli.md)｜只读 Shell 替代路线：[nncode-shell-replacement-roadmap.md](nncode-shell-replacement-roadmap.md)

## §1 核心设计裁定与组织原则

除开放式代码编写/修改交由大模型与 `fs.*` 外，日常编程中的只读探索、检索、符号消歧、关系追踪与报错诊断属于**有限固定语义集合**。为彻底解决单一 64 维平面编码器（`encoder64.rs`）槽位满载挤压以及跨算子共享隐藏层梯度干扰问题，`nn-code` 采用以下四项组织原则：

1. **左右双轨分流（确定性直通 vs. 按算子隔离的微芯片组）**：
   - 100% 确定无歧义语义（`files`、`search`、`slice`、`git`、`struct`、`batch`、`trace`）走表驱动直通路径，`flywheel_queued = 0`，零神经网络开销。
   - 存在多候选消歧、选路成本权衡或外部只读 CLI 参数角色映射的语义，按**单一可训练算子**拆分为独立的 `NNBIN v2`（FiLM 调制双层 64-hidden MLP，单颗约 `102 KB` / `12,737` 个 `f64` 参数）微芯片卡带，由 `chip_registry.rs` 统一登记，外层经 SESE 无环工作流图（`workflows/*.graph.json`）组合。
2. **统一引擎、分离表征（`16 + 64` 标准张量剖面）**：
   - 全部微芯片共享同一套 Rust 原生 `NNBIN v2` 前向、解析反传、MAP/EWC 参数锚定、单参数温度校准与五道门禁内核（`nnbin.rs` + `film.rs` + `flywheel_core.rs`）。
   - 每个微芯片绑定独立 `encoder_version`：`g[0..15]` 为 16 维 FiLM 条件向量；`x[0..19]` 为 20 维 CLI 通用元推理核（含置换不变池内相对差）；`x[20..51]` 为 32 维算子专属表征槽（未用槽位硬置 `0.0` 以约束小样本自由度）；`x[52..62]` 为 11 维显式缺测掩码（`x[62] = slice_unobserved`，严禁未测补 `false`）；`x[63] = 1.0` 为偏置锚点。
3. **三盘物理隔离与原始快照真源**：
   - 主代码仓（`/Volumes/extension/code/NNAnything`）：仅存纯 Rust 源码、表驱动协议、DAG 图与测试，零样本数据与实验权重。
   - 本机线上运行态（`~/.local/bin` 与 `~/.nn-node/`）：存放只读在用芯片 `models/chips/op-*.nnbin` 与运行时状态库 `nn_code_state.sqlite3`。
   - 扩展盘算子训练工坊（`/Volumes/Intel/nn-code-foundry/`）：按算子分车间存放不可变源码快照 `blobs/<sha40>`、冷启动反事实种子对、日常增量分片与跨仓库隔离验证集。所有特征由 Rust 原生编码器从原始快照实时投影，确保修改表征槽位时历史积累样本可无损重投影。
4. **双通道晋升闭环**：
   - **通道一（单算子权重纵向自进化）**：线上冲突单/高成本单按 `op_id` 与 `git blob sha` 归档入对应算子 `02_daily_shards/`，仅重训该单颗微芯片（跨算子物理零遗忘），通过 `flywheel_core` 五道门禁后原子替换该芯片。
   - **通道二（新 CLI 固定语义横向收编）**：聚类宿主 `exec_command` 逃逸的只读 Shell 命令；无歧义者收编入左翼确定性 L1 表，有歧义或外部只读工具（`L4 C-G1` Schema 角色映射）者在 `/Volumes/Intel/nn-code-foundry/operators/` 新开算子车间，经“30 组反事实对冷启动 -> 72h 软引导零假阴性 -> 宿主 `safety_guard` 硬拦截”完成收编。

## §2 全景架构示意图

### 2.1 运行时双轨分流与组合架构

```mermaid
flowchart TB
  Caller["宿主 Agent 调用方 (HumanAgent / Codex / 终端 CLI)"] --> Entry["nn-code 统一二进制入口 (参数边界校验 + 表驱动路由 @table:protocols)"]

  Entry -->|"100% 确定无歧义 (flywheel_queued = 0)"| DetGroup
  Entry -->|"多跳固定流程编排"| DagGroup
  Entry -->|"多候选消歧 / 选路成本权衡"| RouterChip

  subgraph DetGroup["左翼：确定性 L1 直通算子层 (零模型开销)"]
    D1["files (替代 find / fd / ls / tree / wc)"]
    D2["search (替代 rg / grep / -l / -c / -U)"]
    D3["slice (替代 sed -n / head / tail / cat)"]
    D4["git (硬化只读 status / diff / log / show / blame)"]
    D5["struct (JSON / TOML / YAML 精确路径取值)"]
    D6["batch & trace (单进程批处理与轨迹回放)"]
  end

  subgraph DagGroup["中枢：L2 组合工作流层 (workflows/*.graph.json · SESE 无环图)"]
    W1["locate-read (检索定位 -> 窗口合并 -> 有界切片)"]
    W2["diff-impact (Git 变更行段 -> 定位声明 -> 查调用影响面)"]
    W3["diagnose (编译或测试报错栈 -> 符号定义 + 切片 + blame)"]
  end

  subgraph ChipGroup["右翼：L3/L4 可训练微芯片卡带层 (每个算子独立 ~102KB .nnbin)"]
    RouterChip["op-route-select.nnbin (顶层选路芯片：仅看通用元特征与剩余预算)"]
    C1["op-symbol-disambig.nnbin (symbols：遮蔽 / 重导出 / 同名声明消歧)"]
    C2["op-call-hop-rank.nnbin (calls：调用点元数 / 宏上下文 / 低成本跳选路)"]
    C3["op-value-flow.nnbin (value-flow：赋值与传参源汇追踪选路)"]
    C4["op-diagnose-rank.nnbin (diagnose：报错栈帧与近期变更归因排序)"]
    C5["op-cg1-schema.nnbin (L4 扩展口：外部只读 CLI 参数角色 Schema 绑定)"]
  end

  DagGroup -->|"确定性步骤"| DetGroup
  DagGroup -->|"遇到歧义或选路步骤"| ChipGroup
  RouterChip --> C1
  RouterChip --> C2
  RouterChip --> C3
  RouterChip --> C4
  RouterChip --> C5

  DetGroup --> Verifier["确定性后验核验器 (AST 语法核验 + git blob sha 快照锚定 · 假达成硬锁为 0)"]
  ChipGroup --> Verifier
  Verifier --> StateDB["单一运行时状态库 (~/.nn-node/nn_code_state.sqlite3 : episodes / decision_steps / telemetry)"]
```

### 2.2 单颗微芯片 `16 + 64` 标准张量剖面

```mermaid
flowchart LR
  subgraph Inputs["单算子输入编码 (由 Rust 原生按算子表实时投影)"]
    G["g[0..15] (16维 FiLM 条件向量：当前查询意图 / 预算模式 / 工具 Schema 角色)"]
    X0["x[0..19] (20维 全部算子共用：候选动作类 / 成本状态 / 置换不变池内相对差)"]
    X1["x[20..51] (32维 单算子专属表征槽：各算子独立定义 AST / 调用图 / 报错栈特征，未用槽硬置 0)"]
    X2["x[52..62] (11维 显式缺测掩码：如 x[62]=slice_unobserved，未观测绝不补 false)"]
    X3["x[63] (常数偏置 1.0)"]
  end

  subgraph Engine["统一 NNBIN v2 微芯片 (~102 KB / 12,737 参数)"]
    L1["Hidden Layer 1 (64维) + FiLM 仿射调制 (gamma1 * z1 + beta1)"]
    L2["Hidden Layer 2 (64维) + FiLM 仿射调制 (gamma2 * z2 + beta2)"]
    Out["Score -> 单参数温度校准 T -> 合法掩码内 Listwise 排序选出 Top-1"]
  end

  X0 --> L1
  X1 --> L1
  X2 --> L1
  X3 --> L1
  G -->|"调制特征权重"| L1
  G -->|"调制特征权重"| L2
  L1 --> L2 --> Out
```

### 2.3 三盘物理隔离与双通道晋升闭环

```mermaid
flowchart TB
  subgraph Disk1["1. 主代码仓 (/Volumes/extension/code/NNAnything)"]
    Code["纯源码与契约：Rust 引擎 / 表驱动协议 / chip_registry.rs / SESE 图 / 门禁测试"]
  end

  subgraph Disk2["2. 本机线上运行态 (~/.local/bin & ~/.nn-node/)"]
    Bin["可执行二进制：nn-code & nn-infer"]
    OnlineChips["线上在用芯片夹：models/chips/op-*.nnbin"]
    LiveDB["日常运行库：nn_code_state.sqlite3"]
    EscapeLog["宿主逃逸统计：exec_command 高频只读命令日志"]
  end

  subgraph Disk3["3. Intel 根目录训练工坊 (/Volumes/Intel/nn-code-foundry/)"]
    BlobPool["blobs/<sha40> (只读源码快照池)"]
    subgraph OpDir["operators/<op_id>/ (单算子独立训练车间)"]
      M["manifest.json (专属 32 维表征定义 + 静态基线名)"]
      S1["01_seed_pairs/ (30 组最小反事实配对冷启动)"]
      S2["02_daily_shards/ (按日期追加线上真实错单与恢复单)"]
      S3["03_dev_calib/ (独立仓库 B：早停与温度 T 校准)"]
      S4["04_verify_holdout/ (独立仓库 C：只读终审考场)"]
      Rel["releases/op-*.nnbin (过门禁产物 + parentDigest 血缘)"]
    end
  end

  Code -->|"编译部署"| Bin
  OnlineChips -->|"毫秒级推理"| Bin
  Bin -->|"日常高频使用落盘"| LiveDB

  LiveDB -->|"通道一：提取错单/高成本单 + 当时 blob"| BlobPool
  BlobPool --> S2
  S1 & S2 & S3 & S4 -->|"nn-infer train-entry (增量锚定训练 + 五道门禁)"| Rel
  Rel -->|"零回归放行 -> 原子切换单颗芯片"| OnlineChips

  EscapeLog -->|"通道二：聚类高频固定语义"| Triage{"是否有选路歧义?"}
  Triage -->|"无歧义 (100%确定)"| Code
  Triage -->|"有歧义 / 外部只读 CLI"| OpDir
```

## §3 首颗试水微芯片契约：`op-symbol-disambig`

- 工坊路径：`/Volumes/Intel/nn-code-foundry/operators/op-symbol-disambig/`
- 编码器版本：`nnanything.nn-code.op-symbol-disambig.encoder.v1`
- 静态基线对照：`deterministic_exact_decl_first_v1`（按词法声明关键字优先且目录距离最近的确定性基线）
- 三类必验反事实竞争机制：
  1. **Goal 翻转反事实**：同一快照同时存在模块公开导出声明与函数内局部遮蔽声明；仅翻转 `g[2]`（`prefer_public_api_surface`）与 `g[3]`（`strict_lexical_scope_anchor`），Top-1 必须 100% 对应翻转。
  2. **桶文件重导出穿透**：`index.ts` / `mod.rs` 重导出行与底层定义文件同池竞争；`g[0]=1`（`want_canonical_decl`）时优先穿透绑定底层真实声明或 `FOLLOW_IMPORT_HOP`。
  3. **未观测切片安全补证**：`x[62] (slice_unobserved) = 1.0` 且存在注释/宏条件包裹不确定性时，优先选择低字节成本 `READ_SLICE` 取证，严禁未验盲选 `STOP_ACHIEVED`。
- 放行硬门槛：候选未过完整五道门禁（独立非锚点 `verification` 覆盖、旧锚点零回归、严格优于基线/父权重、温度校准 `ECE <= 0.15` 且 `argmax` 100% 保序、新进程回载零冲突）前保持 `uncalibrated / not_applied`。

## §4 六颗微芯片冷启动封版与五组受控消融实证基线（2026-12-31）

在 `/Volumes/Intel/nn-code-foundry` 基于主仓原生 `dist/bin/nn-infer`（`s1-train-entry-v1`，`trainer -> calibrator -> evaluator` 三隔离进程）完成 `516` 个不可变 `blobs/<git_blob_sha40>` 快照冻结、全部 6 颗微芯片封版（总体积 `612.7 KB`）及 `144` 组跨仓未见留出集（含 `48` 对同快照反事实 Goal 翻转对）五组受控对比：

| 实验组（架构方案） | 跨仓留出 Top-1 (`144` 组) | 反事实翻转 (`48` 对) | 跨算子遗忘回归 | 原生五道门禁放行 |
| --- | --- | --- | --- | --- |
| `Arm A`：确定性静态规则基线 | `68 / 144` (47.2%) | `0 / 48` (0.0%) | `0` | N/A |
| `Arm B`：分车间无 FiLM (`NNBIN v1`) | `96 / 144` (66.7%) | `0 / 48` (0.0%) | `0` | `0 / 6` |
| `Arm C1`：大一统单模型联合混训 (`NNBIN v2`) | `135 / 144` (93.8%) | `39 / 48` (81.2%) | N/A（全量批训） | `0 / 1`（槽位别名挤压） |
| `Arm C2`：大一统单模型顺序增量 (`Op1 -> Op6`) | `111 / 144` (77.1%) | `21 / 48` (43.8%) | `45`（灾难性遗忘） | 阻断拦截 |
| `Arm D`：分车间专属表征微芯片组（6 颗 `NNBIN v2`） | `144 / 144` (100.0%) | `48 / 48` (100.0%) | `0` | `6 / 6` 全部放行 |

关键工程定律：
- **两阶段对称无偏预训练定律**：在 `s1-train-entry-v1` 强锚定（`anchor_lambda = 1.0`）下，Stage-1 无 Goal 主干必须采用均匀多正例对称目标与正反配对激活初始化（排斥注释/测试/未观测切片陷阱的同时对多合法声明保持中性先验），Stage-2 FiLM 调制才能在 200 步内完成双向对称破缺。
- **单车间表征独立演进验证**：`op-cg1-schema` 首轮被 Gate 4 拦截于 `ECE = 0.1505`（`> 0.1500`）保持 `not_applied`；单独激活该车间预留值域槽位升级 `encoder.v2` 并从冻结快照重投影后，`ECE` 降至 `0.1144` 过门封版，其余 5 颗 `.blessed.nnbin` 的 SHA-256 摘要字节级 100% 不变。

## §5 治理拓扑真源绑定

- 运行时双轨分流与微芯片派发拓扑：[workflows/code-modular-chip-dispatch.graph.json](../../workflows/code-modular-chip-dispatch.graph.json)（5N4E SESE，`0.1.0-design`）
- 外置算子工坊两阶段训练与五道门禁晋升拓扑：[workflows/code-operator-foundry-promotion.graph.json](../../workflows/code-operator-foundry-promotion.graph.json)（6N5E SESE，`0.1.0-design`）
