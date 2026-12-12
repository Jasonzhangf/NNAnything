## 工作区按文件查表

把 `REPO` 设为授权的 Git 工作区绝对路径，把 `FILE` 设为实际存在的工作区相对文件路径。首次先执行 `ensure`。收到 `building` 时用 `status` 等到 `ready`，再查询。

```sh
nn-code table ensure --repo "$REPO"
nn-code table status --repo "$REPO"
nn-code table query --repo "$REPO" --file "$FILE" --current
```

| 回执 | 接着执行 |
| --- | --- |
| `TABLE_ARGUMENTS_INVALID` | 运行 `nn-code table --help` 核对选项，修正后重发原查询。按文件用 `--file`。旧调用的 `--path` 会按同一文件参数处理，两个选项只传一个。 |
| `CURRENT_PENDING` | 查询同一工作区的状态，达到 `ready` 后重发带 `--current` 的原查询。 |
| `TABLE_SERVICE_OFFLINE` | 对同一已授权工作区运行 `ensure`，达到 `ready` 后重发原查询。 |
| `TABLE_SOCKET_ACCESS_DENIED` | 保留 `runId`、`errno` 和被拒绝的 socket。宿主拒绝时，由有该工作区授权的宿主运行原命令，或按授权保留缺口并补证。 |
| `TABLE_STATE_ACCESS_DENIED` 或 `TABLE_SERVICE_START_FAILED` | 核对索引目录和启动诊断，修复工具控制的目录或服务问题，再用同一工作区重试。 |
| `LOG_WRITE_FAILED` | 保留原请求和完整回执。修复日志目录或由宿主提供可写的 `NN_CODE_HOME`，重发后按新 `runId` 核对记录。 |

参数或连接被拒绝时，查询尚未执行。先按回执处理，再用 `result` 和 `gaps` 判断查询覆盖。其他筛选和本机 API 见[工作区关系表](#工作区关系表)。

## 工作区关系表

核对已授权 Git 工作区内的静态模块依赖、文件级声明、`@table:*` 规则或 `.tables/` 工程地图时，必须先用 `nn-code table`。首次使用 `ensure` 注册，后续复用同一工作区的 `status` 和 `query`。具体符号的语义引用、调用点、局部值流和字面量沿上面的模型入口。

```sh
nn-code table query --repo "$REPO" --file "$FILE" --kind imports --current
nn-code table query --repo "$REPO" --object RecursiveGoalRun --kind transitions --evidence source_table
nn-code table query --repo "$REPO" --from src/index.ts --to src/config.ts --depth 3
```

`ensure` 返回 `workspace`、`task` 和本机 API 的 `socket`。已有工作区用 `--workspace <id>` 直接查状态和表。首次是 `building` 时，按同一工作区查询 `status`，待 `ready` 再读表。普通查询可以读取带版本的上一版。引用当前源码位置、核对刚保存的变更或做依赖方向审计时，查询须加 `--current`。如果收到 `CURRENT_PENDING`（退出码 2），按同一工作区的状态和版本接续，取得当前回执后再使用结论。

用 `result` 判断覆盖。退出码 0 表示收到查询回执，回执仍可能是 `incomplete`。使用结果时保留 `version`、`sourceVersion` 和 `evidence`。代码依赖用 `compiler` 已核验行，源码表用 `source_table`，工程地图查看 `freshness`。见到 `incomplete`，保留已核验行和具名 `gaps`，只对影响结论的缺口用源码、编译器或语义模型补证。完整无匹配以 `not_found` 为准。`--candidates` 返回待复核线索。下一页传回前一页的 `version` 和 `nextOffset`，遇到 `VERSION_EXPIRED` 从新版首页查询。

试用验证推荐使用可编辑的独立工作树。先查一条已知声明或导入，再保存一处真实改动。等待版本递增，并核对 `changes.extracted`、`changes.revalidated`、`changes.removed` 与更新前后的结果。发现问题时保留工作区路径、命令、返回版本、预期行以及相应回执。查询请求无须启动第二个后台服务。

同机 API 与 CLI 共享查询与版本语义。用 `ensure` 返回的 `socket` 调用。当前入口供本机 OS 用户使用，权限更窄的代理通过能隔离工作区权限的宿主接入。

```sh
curl --unix-socket "$SOCKET" http://localhost/v1/status
curl --unix-socket "$SOCKET" -G http://localhost/v1/query \
  --data-urlencode 'file=src/index.ts' --data-urlencode 'kind=imports'
```

CLI 尝试及服务收到的 API 请求写入 `~/.nn-node/logs/<runId>/`。按回执的 `runId` 查看 `request.json` 和 `response.json`。CLI 的 `apiRunId` 关联服务收到的调用。服务日志的 `relatedRunId` 可回到 CLI 尝试。直接 API 的连接若被宿主拒绝，由发起端保存错误和原请求，服务只记录已到达的请求。

日志与模型请求共用 10 GB 限额。用 `nn-code-archive-samples` 归档并用 `--verify` 核对。表请求保存原件，模型候选文件为空。后台进程使用启动时的日志环境。若宿主授予独立可写目录，执行和启动服务前设置 `NN_CODE_HOME`，用 `nn-code-archive-samples --log-dir "$NN_CODE_HOME/logs"` 归档。显式设置 `NN_CODE_LOG_DIR` 时，归档该目录。查询回执中的 `logError` 或 `apiLogError` 分别报告 CLI 或服务日志写入失败。

结束临时验收时，用 `nn-code table stop --repo "$REPO"` 停止监听并保留本地索引。需要清理本次运行的索引时用 `nn-code table forget --repo "$REPO"`。

## 检查已声明的调用边界

项目用 `nnanything.nn-code.table-call-boundary.v1` 声明受管函数和允许直接调用它的入口时，用 `nn-code table audit --repo "$REPO" --rules "$RULES" --strict`。`file` 指定调用方。TS/JS 用 `effectFile` 指定相对 ESM 导入图中真正声明受管函数的文件。Rust 用 `Type::method` 指定文件内的固有方法。检查待提交内容时加 `--staged`，规则、源码和成功捕获的导入都从暂存区读取。该命令无需启动索引服务。

单份规则可以包含多个语言的调用边界。回执的 0 表示该范围通过，1 带回绕行位置，2 带回未决原因及已核验证据，4 表示输入被拒绝。Rust 的跨 crate 绑定、动态接收者和未观察配置，以及 JS 的动态绑定和冲突重导出仍须补证。保留 `runId`，审计回执进入标准日志。 [规则与样例](https://github.com/Jasonzhangf/NNAnything/blob/main/docs/nn-code-repository-table-requirement.md#已实现的声明调用边界)
