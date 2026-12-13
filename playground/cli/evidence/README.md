# 一次请求，分段查阅 nn-code 静态证据

这是现有模型的本地 consumer。输入和输出目录由调用者指定。它只检索代码，不执行被查项目、不生成补丁、不诊断运行时根因。目标到操作序列由 plans.json 交给 AppSDK Table Engine v1 裁决。每次原生查询仍由 nn-code 推理。没有新增权重或全局命令。

在目标仓库根目录运行。需要 Node 22、已安装的 ~/.local/bin/nn-code 和 ~/.cargo/bin/appsdk-table-engine（routecodex 修订 ae45194cbfd7a55b6878e9078e9730a4e0630902）。跨仓使用时给 query.mjs 传绝对路径。输出目录须尚不存在，建议放在仓库外。报告和 SQLite 库包含源码与查询信息，只在本机保存。

```sh
out=$(mktemp -d)
printf '%s' '{"goal":"debug","scope":"application/browser-runner","language":"js","symbols":["compile"],"literal":"INVALID_PAGE_TEMPLATE","radius":2,"maxLines":64}' |
  node playground/cli/evidence/query.mjs --out "$out/debug"
cat "$out/debug/E4.json"

printf '%s' '{"goal":"change","scope":"application/browser-runner","language":"js","symbols":["searchRoutes","compile"],"radius":2,"maxLines":64}' |
  node playground/cli/evidence/query.mjs --out "$out/change"
```

按 index.json 的 sections 选择 id。E4 仅为本例，实际操作请根据 kinds、targets 和行号选段。positions.json 包含所有命中，含被行预算裁掉的锚点。每段的 lines 从 start 开始，anchors 关联 runId 和原生 receiptId。字面量搜索没有逐条 receiptId，保存为 null。用本次库回放符号查询。

```sh
~/.local/bin/nn-code trace --db-path "$out/change/evidence.db" --run-id "$RUN_ID"
```

- change 批量查声明及引用。debug 还查一个固定字面量及指定符号的调用方，建议使用函数名。没有可核实的调用方时会报告缺口。符号限 1–32 个不重复的 ASCII 标识符，字面量仅支持字母、数字和下划线。
- scope 为当前仓库内一个真实目录或文件。language 支持 js、ts、python、rust、cpp、swift。radius 是锚点上下文行数 0–100。maxLines 是合并后的总行数上限 1–5000。报告记录查询时的内容，不跟踪后续修改。修改后请重新查询。
- 退出 0 表示指定的静态查询均有证据且未截断。退出 2 保留已知证据和 gaps。退出 4 表示输入、引擎或 IO 失败。runtimeCause 保持 unknown。静态证据不能替代复现、测试或影响范围证明。
- 用 node --test tests/nn-code-evidence.test.mjs 运行公开入口回归。勿将示例或日志直接当作已审训练数据。
