## 工作区关系表

核对已授权 Git 工作区内的静态模块依赖、文件级声明、`@table:*` 规则或 `.tables/` 工程地图时，必须先用 `nn-code table`。首次使用 `ensure` 注册，后续复用同一工作区的 `status` 和 `query`。具体符号的语义引用、调用点、局部值流和字面量沿上面的模型入口。

```sh
REPO=/absolute/path/to/worktree
nn-code table ensure --repo "$REPO"
nn-code table status --repo "$REPO"
nn-code table query --repo "$REPO" --file src/index.ts --kind imports --current
nn-code table query --repo "$REPO" --object RecursiveGoalRun --kind transitions --evidence source_table
nn-code table query --repo "$REPO" --from src/index.ts --to src/config.ts --depth 3
```

`ensure` 返回 `workspace`、`task` 和本机 API 的 `socket`。已有工作区用 `--workspace <id>` 直接查状态和表。首次是 `building` 时，按同一工作区查询 `status`，待 `ready` 再读表。普通查询可以读取带版本的上一版。引用当前源码位置、核对刚保存的变更或做依赖方向审计时，查询须加 `--current`。如果收到 `CURRENT_PENDING`（退出码 2），按同一工作区的状态和版本接续，取得当前回执后再使用结论。

使用结果时保留 `version`、`sourceVersion` 和 `evidence`。代码依赖用 `compiler` 已核验行，源码表用 `source_table`，工程地图查看 `freshness`。见到 `incomplete`，保留已核验行和具名 `gaps`，只对影响结论的缺口用源码、编译器或语义模型补证。完整无匹配以 `not_found` 为准。`--candidates` 返回待复核线索。下一页传回前一页的 `version` 和 `nextOffset`，遇到 `VERSION_EXPIRED` 从新版首页查询。

试用验证推荐使用可编辑的独立工作树。先查一条已知声明或导入，再保存一处真实改动。等待版本递增，并核对 `changes.extracted`、`changes.revalidated`、`changes.removed` 与更新前后的结果。发现问题时保留工作区路径、命令、返回版本、预期行以及相应回执。查询请求无须启动第二个后台服务。

同机 API 与 CLI 共享查询与版本语义。用 `ensure` 返回的 `socket` 调用。当前入口供本机 OS 用户使用，权限更窄的代理通过能隔离工作区权限的宿主接入。

```sh
curl --unix-socket "$SOCKET" http://localhost/v1/status
curl --unix-socket "$SOCKET" -G http://localhost/v1/query \
  --data-urlencode 'file=src/index.ts' --data-urlencode 'kind=imports'
```

结束临时验收时，用 `nn-code table stop --repo "$REPO"` 停止监听并保留本地索引。需要清理本次运行的索引时用 `nn-code table forget --repo "$REPO"`。
