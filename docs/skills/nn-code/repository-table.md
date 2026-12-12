# 工作区关系索引与审计

先把 `REPO` 设为已授权 Git 工作区的绝对路径。保存的未提交源码和未跟踪源码都在索引范围内。运行一次 `build` 后，CLI 可以退出，后台会继续首建并监听保存、创建、删除和移动。

```sh
nn-code table index build --repo "$REPO"
nn-code table index status --repo "$REPO"
nn-code table index query --repo "$REPO" --file src/entry.ts --kind imports
nn-code table index stop --repo "$REPO"
```

`build` 返回 `workspace`、`task`、`socket`、`dbPath` 和构建状态。重复启动复用该工作区的单个写入者。后续可用 `--workspace <id>` 替代 `--repo` 查询或停止。同一仓库的不同 Git worktree 使用不同工作区身份。

`status` 返回 `building`、`updating`、`ready` 或 `failed`，并提供 `phase`、`version`、`observedInputVersion`、`publishedInputVersion`、`pendingPaths` 和原始错误。首次没有发布版本时，查询返回退出码 2 和任务状态，不返回假空表。更新或失败期间可读取带状态的上一版。停止保留 SQLite 中的发布版本；再次 `build` 会对账当前磁盘并补齐离线编辑。

索引和请求回执保存在原生 CLI 共用的 `nn_code_state.sqlite3`。可用 `--db-path <sqlite>` 或 `NN_CODE_DB_PATH` 指定隔离数据库；默认沿 `NN_CODE_HOME`。启动服务时数据库位置固定，后续查询须用同一数据库。`NN_CODE_TABLE_HOME` 只保存当前用户独占的 socket、锁和启动诊断，默认 `~/.nn-node/tables`，须位于被索引工作区之外。Unix socket 路径过长时用较短目录。需要 Node 22.18 或更新版本、Python 3、Git 和仓库声明的运行依赖。本地抽表复用 `table-driven-architecture` Skill 的 `table_tool.py`，也可显式设置 `NN_CODE_TABLE_EXTRACTOR`。

查询筛选支持 `--file`、`--object`、`--kind`、`--evidence`、`--from`、`--to`、`--depth`、`--candidates`。`--kind` 可用 `declares`、`imports`、`reexports` 或标准工程表类型。分页传 `--limit`、`--offset` 和首页返回的 `--version`；版本已替换时返回 `VERSION_EXPIRED`，从新版首页重查。原生 `nn-code table query` 继续查询代码核验位点事实，工作区关系使用 `table index query`。

```sh
nn-code table index query --repo "$REPO" --object RecursiveGoalRun --kind transitions --evidence source_table
nn-code table index query --repo "$REPO" --from src/index.ts --to src/config.ts --depth 3
```

退出码 0 表示已收到发布版本回执。用 `result`、`gaps` 和 `evidence` 判断覆盖。`compiler` 是静态文件依赖的编译器绑定，`ast` 是文件级声明，`source_table` 是源码表声明，`project_map` 是人工地图且带 `freshness`。动态目标、无法闭合的配置、损坏标注和未覆盖语言保留缺口。候选仅是线索。源码位置须连同 `version`、`sourceVersion`、文件 `modifiedNs` 一起使用。

保存后等待 `version` 递增，并核对 `changes.extracted`、`changes.revalidated` 和 `changes.removed`。配置或 Git 上下文变化可能扩大重核验范围，原因在 `changes.reasons`。监听遗漏由周期对账补齐，内容核对也能发现相同修改时间的回写。读取后又发生的编辑不会因本轮结束时间更晚而被当成已覆盖。一个查询只读取一个完整发布版本。

同机 API 与 CLI 共用状态和版本语义。以返回的 socket 调用：

```sh
curl --unix-socket "$SOCKET" http://localhost/v1/status
curl --unix-socket "$SOCKET" -G http://localhost/v1/query --data-urlencode 'file=src/index.ts' --data-urlencode 'kind=imports'
curl --unix-socket "$SOCKET" -X POST http://localhost/v1/build
curl --unix-socket "$SOCKET" -X POST http://localhost/v1/stop
```

CLI 和 API 都返回 `runId`。`repository_index_requests` 保存请求与响应；CLI 的 `apiRunId` 对应 API 回执，API 请求的 `relatedRunId` 对应 CLI 尝试。表请求不产生训练候选。`LOG_WRITE_FAILED` 和 `apiLogError` 保留数据库写入原错。`TABLE_SOCKET_ACCESS_DENIED` 保留原系统错误与被拒 socket；按宿主已有工作区授权处理。

临时验收结束须执行 `table index stop`，待服务和构建子进程退出后再清理自有临时目录。该命令不会删除共用 SQLite 数据库。

## 声明调用边界审计

```sh
nn-code table audit --repo "$REPO" --rules .appsdk/call-boundaries.json --strict
nn-code table audit --repo "$REPO" --rules .appsdk/call-boundaries.json --staged --strict
```

规则使用 `nnanything.nn-code.table-call-boundary.v1`，以 `file` 指定调用方、`effect` 指定受管函数、`facades` 指定允许直接调用的入口。TS/JS 可用 `effectFile` 指定静态相对 ESM 图中的声明文件。Rust 的固有方法可写 `Type::method`。加 `--staged` 后，规则、源码和捕获到的导入均从暂存区 blob 读取。此命令不启动索引服务，也不需要策略模型。

退出 0 表示声明调用范围闭合且无已确认绕行；1 表示已确认绕行；2 表示证据未决；4 表示输入拒绝。回执分别保留 `permitted`、`violations`、`gaps` 和覆盖来源。`facade_only` 只证明规则指定文件中的调用边界，不证明入口内部已正确执行权限或状态裁决，也不证明全仓动态行为合规。完整反向行为审计仍须按需求文档核对对象、操作、规则义务和所有相关路径。
