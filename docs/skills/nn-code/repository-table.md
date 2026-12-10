## 工作区关系表试用

查一个工作区内的静态模块依赖、文件声明、`@table:*` 规则或已有工程地图时，先启动一次 `nn-code table ensure`。查具体符号的语义引用、调用点、局部值流或字面量时，沿上面的模型入口。关系表使用源码和编译器证据，候选发现单独显示。

```sh
REPO=/absolute/path/to/worktree
nn-code table ensure --repo "$REPO"
nn-code table status --repo "$REPO"
nn-code table query --repo "$REPO" --file src/index.ts --kind imports --current
nn-code table query --repo "$REPO" --object RecursiveGoalRun --kind transitions --evidence source_table
nn-code table query --repo "$REPO" --from src/index.ts --to src/config.ts --depth 3
```

`ensure` 返回 `workspace`、`task` 和本机 API 的 `socket`，然后可以退出。已有工作区可使用 `--workspace <id>` 调用 `status` 和 `query`，省去路径解析。首次查见 `building` 时，等同一工作区状态到 `ready`。更新时普通查询可返回上一个完整版本，并标记 `updating`。需要刚保存的版本时用 `--current`。返回 `CURRENT_PENDING`（退出码 2）时，稍后查相同工作区状态和版本。刷新后读取新表，避免把旧位置用作当前源码证据。

`result: incomplete` 表示有覆盖缺口；`rows` 中的每条关系仍带证据来源和源码版本。检查 `gaps` 中的具名原因。只有 `result: not_found` 表示所查范围已闭合且没有对应行。动态导入、无法绑定的模块、受限配置和未支持的语言语义按缺口返回。人工地图行标明 `freshness`。候选需加 `--candidates`，其结果在单独的数组中，不能作为依赖审计的已核实证据。查询下一页时带回前一页的 `version` 和 `nextOffset`，避免拼接不同版本。

试用验证推荐使用可编辑的独立工作树。先查一条已知声明或导入，再保存一处真实改动。等待版本递增，并核对 `changes.extracted`、`changes.revalidated`、`changes.removed` 与更新前后的结果。发现问题时保留工作区路径、命令、返回版本、预期行以及相应回执。查询请求无须启动第二个后台服务。

同机 API 与 CLI 共享同一版本和查询合同。以 `ensure` 返回的 `socket` 调用。试用面向当前 OS 用户；若其他代理只获授权读取部分工作区，须通过能隔离工作区权限的宿主接入。

```sh
curl --unix-socket "$SOCKET" http://localhost/v1/status
curl --unix-socket "$SOCKET" -G http://localhost/v1/query \
  --data-urlencode 'file=src/index.ts' --data-urlencode 'kind=imports'
```

试用结束，用 `nn-code table stop --repo "$REPO"` 停止监听并保留本地索引。正在运行的工作区可用 `nn-code table forget --repo "$REPO"` 停止服务并移除索引。
