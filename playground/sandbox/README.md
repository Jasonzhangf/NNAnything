# 用真实执行生成本地样本

[场景表](scenes.mjs)定义来源、分区、输入和目标。[生成器](generate.mjs)按来源派生对照，调用仓库 dist 中的真实引擎。保留原 CLI 固定向量库。这里交付的是可复查的监督提案，不直接写训练库或替换权重。

## 维护入口

| 要调整的内容 | 唯一维护位置 | 判断依据 |
|---|---|---|
| 场景来源与分区 | [scenes.mjs](scenes.mjs) | 同源派生例共用分区 |
| 批次调度、失败归档、清单 | [generate.mjs](generate.mjs) | 先核对全部来源，再执行首例 |
| 子进程环境与超时 | [invoke.mjs](invoke.mjs) | 独立 HOME，显式数据库，保留错误流 |
| CLI 输入及判定 | [cli.mjs](cli.mjs) | 检索范围、声明位置、未找到 |
| 浏览器目标及判定 | [browser.mjs](browser.mjs) | 真实操作回执、满足条件、风控终止 |
| 浏览器生命周期与驱动桥接 | [offline.mjs](offline.mjs)、[driver.mjs](driver.mjs) | 采样器持有 Chrome，驱动只打开指定本地页 |
| 外部采集包 | [replay.mjs](replay.mjs) | 只投影活动上下文的几何 |

浏览器行为分类沿用[课程表](../../docs/browser-conditions/tables/lessons.json)。T09 检查输入回显，T01 检查激活及正文出现，T07 检查卡片归属，T19 检查风控停止。每个编号只说明该场景所覆盖的部分。整体进度见[项目记录](../../note.md)。

## 从仓库根目录运行

使用 Node 22.13+、仓库已构建的 dist/bin/nn-code、nn-browser 和 dist/models 下的配套策略。浏览器需要本机 Google Chrome 与 Playwright。`NN_TEST_PLAYWRIGHT` 填可加载的模块绝对路径，已安装在仓库时可用下面的命令。测试未设置该变量会跳过 Chrome 用例。

```sh
export NN_TEST_PLAYWRIGHT="$(node -p "require.resolve('playwright')")"
mkdir -p training/samples/dual-sandbox
run=$(mktemp -d training/samples/dual-sandbox/run-XXXXXX)
node playground/sandbox/generate.mjs cli "$run/cli"
node playground/sandbox/generate.mjs browser "$run/browser"
node --test tests/sandbox-samples.test.mjs
```

每个输出目录必须全新，父目录须存在。读取 `manifest.json` 的 counts、mismatches 和 failures。退出 0 表示本轮预期都匹配，2 表示存在偏差且保留原例，1 表示执行异常。CLI 和浏览器逐例异常写入 `failures.jsonl`，保留可读取的标准输出、错误流和本地数据库副本，随后继续下一例。无清单或有异常的批次不可消费。所有清单均为 `trainingApproved:false`。

## 分区和证据

故障时先写回执，再按 archivePrefix 复制可读的 SQLite 文件。数据库归档失败另记 `archive-errors.jsonl`，不会覆盖执行错误或终止后续场景。

每域的 `train.jsonl`、`dev.jsonl`、`verification.jsonl` 每行一个场景变体。同源派生例必须留在同一分区。重复生成、换名或仅改文案仍算同源。新增场景时由作者先核对生成模板与来源，程序只校验来源键。公开验证分区只做已知回归。未见验证需要另留从未用于设计、修复或调参的来源。

| 域 | 运行环境 | 预期与证据 |
| --- | --- | --- |
| cli | 每例临时仓、独立 HOME 和 SQLite，范围外放同名干扰，只查询固定源码 | TS、JS、Python 的声明、字面命中和未找到。核对退出码、状态、路径、行号和覆盖缺口。symbols 有模型与声明回执，search 只作检索证据 |
| browser | 每例独立库、权重副本、独立 profile。采样器启动无头 Chrome，通过本机回环接口供驱动连接，超时也由采样器关闭。离线上下文仅放行固定本地页 | 输入回显、展开后前景正文、同名卡片选择。每族加风控对照，只准第一步暂停。保留 steps 候选与选择、receipts 和 elements |

`input` 是复现实例，`expected` 来自场景，`exit/evidence` 来自进程，`matchesExpected` 表示二者是否一致。`status:rule_proposed` 不代表 gold。来源、分区、预期和事后回执不可作为学生输入。临时库运行后清理，回执中的路径和 runId 仅供关联本次记录。这里隔离数据和浏览器上下文，不能用它执行不受信任的程序。浏览器场景代码须经审查。

## 已采集页面的离线回放

```sh
node playground/sandbox/generate.mjs replay "$run/page" "$capture"
```

`capture` 指向本地 `nnanything.browser-capture-bundle.v1`。只读取当前上下文的 clippedRect 数值。空白页重建矩形，按 origin 平移后还原原坐标，允许负位置。最多 4096 个矩形，含原点的合成画布每边最多 8192 CSS px，回读误差上限 0.05 CSS px。canvas 不代表原始视口。

`quarantine.jsonl` 只保存未标注几何，不执行捕获脚本，不复制正文、账户、URL 或页面标识。几何仍留本机。不能据此断言遮挡、语义或交互成功。后续由研究员在本地按原始采集来源归组，复核标签和证据，独立审计后再转训练或留出。原采集与所有派生版本不可跨区。缺少来源关联或标签时继续隔离。
