# 浏览器运行记忆

## 记录与回顾

每次 `nn-browser run` 建立 episode 后，SQLite 保存完整目标、每个决策的候选、前后帧、实际回执和结果。运行结束自动在数据库旁的 `<数据库文件名>.memory/<split>/<episodeRef>.json` 写入本地脱敏摘要。默认根目录为 `~/.nn-node/nn_browser_state.sqlite3.memory/`。显式数据库和沙箱各自隔离。数据库和目录受原有本地数据保存策略约束，索引不自动清理。勿提交、同步或上传。

从仓库根执行，可给下列两个命令传同一个 `--db-path`。原库必须存在。

```sh
dist/bin/nn-browser memory --split train
python3 .agents/skills/nnanything-sample-analysis/scripts/draft.py < request.json
```

回顾命令从同一数据库快照读取选定分区，不写摘要、不操作页面。SQLite 可能初始化 WAL 共享内存文件。train、dev、verification 必须分开读取。只用 train 整理候选。按原始 sourceFamily 和原始目标 JSON 完全相同分组，字段顺序变化也可能分组。sourceConflict 表示同一来源出现在多个分区。来源标识不同也可能有关联，正式监督前还要人工核查来源。

episodeRef 在原库内对应 created_at_ms 和最小 cond_row_id。stepIdx、receiptId、beforeFrameId、afterFrameId 定位动作与真实观测。原始参数、页面文字、模型版本和候选留在原库。摘要保留条件种类、目标数量、观测数量、可见按钮数、遮罩、加载和屏障等事实。exposedButtons 是视口内所有可见原生按钮的数量，不能据此断定某个目标按钮是否存在。缺失回执保留 null，未识别的类型和原因保留 unknown。尚无终态的记录显示 incomplete，可能仍在执行。运行前被拒且未建立 episode 的请求不入库。

出现 MEMORY_INDEX_WRITE_ERROR 时保留原操作结果，检查索引目录权限与磁盘空间。只在需要补建终态摘要时给回顾命令末尾加 `--rebuild`。严禁为了补索引重放操作。运行记忆目录只是可重建的投影，禁止直接汇总残留文件作为训练源。

## 大模型整理步骤

1. 对同组全部运行比较初态、首个不同决策、实际动作、后态和最终结果。先查失败、暂停和缺证，沿主 Skill 处理。检查是否存在目标已满足、前置条件无需执行的成功对照。无证据就记录未知。
2. 选择一个结构化假设。head 可用 goal_decomposition 或 action_selection。operation 必须是已执行且有后验的原子操作。可选 when 在操作前一帧检查 exposedButtons 的非负整数值或 modal、loading 的布尔值。只保留有业务依据的假设，禁止根据次数推断必要性。
3. 从回顾输出复制同组全部运行的 episodeRef 和对应 stepIdx。完整成功轨迹使用相同的决策序号，其他运行填写 `"stepIdx":null` 并保留在 unresolved 中，不能用作正例或负例。组内遗漏任何记录都会被拒绝。下例仅说明语法。符合条件的轨迹应执行该操作，对照轨迹应执行其他操作。若遇 COUNTEREXAMPLE，保留原请求，查反例后修订假设。不要删除反例追求通过。

```json
{
  "head":"goal_decomposition",
  "operation":"WHEEL_SCROLL",
  "when":{"field":"exposedButtons","equals":0},
  "evidence":[
    {"episodeRef":"1000-1","stepIdx":0},
    {"episodeRef":"2000-3","stepIdx":0}
  ]
}
```

4. draft.py 从原库重新读取 train，核实每个引用、前后帧、动作、分区与终态。输出仅为待审假设。保存到数据库对应的本地独立任务目录，或 `training/results/sample-triage/browser/L3/proposals/train/` 下的独立任务目录。将相同来源、重复轨迹和同一页面变体作为一个来源族。不要直接放进训练输入目录。
5. 状态遗漏、对照不足或可替代动作存在时先在沙箱做受控复现。先改变单一条件，再尝试能推翻假设的场景。将输入与动作、后验和成功标签隔离。现有脚本只校验引用及已观察关联，不能证明因果或独立性。truth 保持 unknown，trainingApproved 保持 false。按项目训练合同完成真值核对、独立审核和分区后另行组织训练。
