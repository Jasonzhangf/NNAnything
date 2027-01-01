# nn-computer · macOS 基础指令

从人的操作出发，先定位工作环境，再找功能或目标，然后输入、触发和读取结果。每次请求只做一个动作。当前提供本地 Swift 命令，不需要模型、截图、网络或应用专用脚本。使用现有 [AppSDK Table Engine v1](../../../docs/computer-use-foundation-plan.md) 命令 `~/.cargo/bin/appsdk-table-engine`，完整[操作表](operations.json)随构建复制到二进制旁。表冲突或无命中在访问桌面前拒绝。

## 使用

在仓库根目录构建。需要 macOS 和 Swift 编译工具。AX 操作还要求执行宿主已有辅助功能权限。程序不申请或修改系统权限。

```sh
sh scripts/build-computer.sh
echo '{"op":"app.list"}' | dist/bin/nn-computer
echo '{"op":"app.current"}' | dist/bin/nn-computer
echo '{"op":"display.list"}' | dist/bin/nn-computer
```

stdin 接受单个 JSON 对象，stdout 输出一次 JSON 回执。下表中 app 是从当前回执取得的实例对象，包含 pid、bundleId、started。窗口按该实例下完整标题精确匹配。控件按 AX 角色和非空 id 或 title 精确匹配，同时传入时两者均需符合。没有模糊匹配，不根据坐标猜测。跨命令重新查询，无法保证同名窗口或控件在两次请求之间没有替换。仅用于调用方确认过的普通操作，避免用于不可逆提交。

| 人的目标 | op 和参数 | 事实与边界 |
| --- | --- | --- |
| 看当前开有哪些应用 | app.list、app.current | 运行中的 regular 应用与当前前台分别查询。身份不全的实例列在 unknownPids，未覆盖后台服务和已安装目录 |
| 找到或打开应用 | app.select + bundleId、app.open + path | 选择不激活。打开只接受明确的本地 .app 绝对路径，启动本身可能有副作用。实际前台另验 |
| 切换应用 | app.activate + app | 重查进程启动时间和前台实例 |
| 查看屏幕和窗口 | display.list、window.list + app | 屏幕坐标与比例，窗口标题和外框。坐标按主屏左上角为原点的全局点数 |
| 选中、移动、改变大小 | window.focus、window.move + x,y、window.resize + width,height | 均带 app、window。前台应用内前置窗口，几何操作要求焦点一致并核验整个外框 |
| 在窗口里找功能或对象 | element.list + role、element.find + role 和 id 或 title | 带 app、window。前者列候选，后者要求唯一。限 AX 树 1024 个节点，覆盖不全显式停止。AX 可访问不代表肉眼可见 |
| 输入和执行 | text.set + text、element.press | 同 find 参数。普通可编辑框聚焦后整体替换并回读。按钮使用 AXPress，dispatched 仅确认动作派发 |
| 获取输出 | element.read | 同 find 参数。仅返回指定 AX 控件的字符串值，不读取受保护文本框。内容理解留给大模型 |

退出 0 表示返回了相应回执。2 表示目标缺失、歧义、过期、AX 失败或后验未确认。4 表示输入、权限或规则错误。已派发的动作即使后验失败也可能生效，请先重查状态，不自动重放。桌面输入按单任务顺序使用。未接并发调度、动作训练、历史内容遍历、视觉定位和自动提交。

## 真实验收

`node --test tests/nn-computer.test.mjs` 在独立临时目录构建并经 `scripts/lib/macos-codesign.mjs` 核验 Apple 正式签名的 `nn-computer`，验证单一操作表路由与冲突拒收（`TABLE_RULE_AMBIGUOUS` / `TABLE_NO_MATCH` / `UNKNOWN_FIELD`）、只读查询（`app.list` / `display.list`）以及 fail-closed 拒收（不存在 bundleId、缺失/悬空 `.app` 路径、过期应用引用）。测试严禁编译、打包或启动任何会触发 macOS 系统权限弹窗的 `.app` 夹具（原 `Practice.app` / `tests/fixtures/desktop.swift` 已移除），不切换前台、不修改系统权限，也不使用私人应用数据。

[分类、训练候选和验收顺序](../../../docs/computer-use-foundation-plan.md) · [坐标与动作训练设计](../../../docs/computer-use-action-training.md)
