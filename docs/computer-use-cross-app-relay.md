# 跨 App 复制-加前缀-发送闭环设计与验证（Track 7）

本文件记录 NNAnything 桌面纯 GUI 路径下的跨应用内容搬运工作流：在 App A 识别并点击输出块的复制图标，视觉校验成功勾选态（`copy_success`）与剪贴板变化，按声明式格式拼接 `<前缀><分隔符><引用内容>`，再到 App B 定位输入框与发送按钮完成发送并做发送后校验。

## 1. 端到端工作流与服务原语

全部策略集中于声明式规则表 [nn_relay_table.json](../playground/computer-use/tables/nn_relay_table.json)，已接入 [nn_gui_service_table.json](../playground/computer-use/tables/nn_gui_service_table.json) 与 [nn_gui_service.py](../playground/computer-use/lib/nn_gui_service.py)：

1. `relay.click_copy`（App A）：调用 `mac-copy-icon-v1.nnbin` 检测 `copy_idle` 图标或文字胶囊按钮，按 `which="latest"` 或 `index` 输出 `mouse.click` 坐标；同栏的赞、踩、重试、分享、编辑等兄弟图标作为硬负例排除。
2. `relay.verify_copy_success`（App A）：对刚点击的图标框重新执行推理，仅当 `copy_success` logit 同时高于校准阈值和 `copy_idle` logit 时返回 `copySucceeded: true`（`COPY_CONFIRMED`）。
3. 剪贴板校验：外部执行器读取真实剪贴板（如 `pbpaste`），确认已从哨兵值变更为 App A 输出正文。
4. `relay.compose_and_send`（App B）：
   - 按 `formatPolicy` 拼接 `<prefix><separator><copiedText>`（默认 `separator: ":"`，支持 `inline`、`newline`、`blockquote` 三种引用模式）。
   - 安全守卫：若目标为微信，复用 `ALLOW_FILE_HELPER` 白名单，非白名单会话直接拒绝并返回 `BLOCKED_READ_ONLY_CHAT`；若 `copiedText` 为空则拒绝并返回 `EMPTY_COPIED_TEXT`。
   - `composerRouting`：先走主路由定位 `text_input` 与 `btn_send`；若遇到底部聊天输入栏未命中或误命中大面积消息区（高度超过 `0.45 * win_h`），按 `composerRouting` 切至现有 `mac-base-wechat-v2.nnbin`（`dist/bin/nn-infer`）并避开 `btn_send` 区域计算安全输入点击点。
   - 输出标准只读动作序列：`mouse.click(text_input)` -> `cmd+a` -> `backspace` -> `text.input(clipboard_paste)` -> `mouse.click(btn_send)`（或回车）。
5. 发送后复核：外部执行器执行后重新截图并调用 `POST /v1/extract`，确认目标消息气泡已显示 `<prefix>:<copiedText>`。

感知服务本体保持严格只读（`actuationsByService: 0`）。

## 2. 单头感知模型 `mac-copy-icon-v1.nnbin`

- 数据与隔离：见 [copy_icon_gt_manifest.json](../playground/computer-use/manifests/copy_icon_gt_manifest.json)（10 帧源图 + 1 帧目标 App B 参考图，含 `15` 个 `copy_idle`、`5` 个 `copy_success`、`72` 个同栏硬负例兄弟图标）。`train_copy`（6 帧）、`val_copy`（2 帧：`chatgpt_dark`）、`blind_copy`（2 帧：`clipboard_dark`，未见剪贴板图标形态与深色主题）严格零重叠。
- 提议器与 64 维编码器：见 [copy_icon_pipeline.py](../playground/computer-use/lib/copy_icon_pipeline.py)，复用冻结 `dinov2-small` 与 `vit-pca-20d-v6.json`；`train_copy` 提议召回 `12/12`（100.0%），`val_copy` 召回 `4/4`（100.0%）。
- 训练脚本：[train_copy_icon_v1.py](../playground/computer-use/training/track7_relay/train_copy_icon_v1.py)，已注册进 `update_head.py --head copy_icon`。现有 25 个 `.nnbin` 零改动。

| 指标 | 结果 |
| --- | --- |
| 模型路径与尺寸 | `training/weights/computer-use/track7_relay/mac-copy-icon-v1.nnbin`（67284 B，64/64/1 `NNBIN001`） |
| 校准与采用状态 | `calibrated: false`、`candidateAdoption: not_applied` |
| 单头训练耗时（CPU） | `148.3 ms` |
| Rust `dist/bin/nn-infer` 最大误差 | `3.55e-15` |
| `val_copy`（`chatgpt_dark`） | `copy_idle 3/3`（FP `0`，同栏 FP `0`），`copy_success 1/1`（FP `0`，同栏 FP `0`），F1 均为 `1.0` |
| `blind_copy`（未见 `clipboard_dark`） | `copy_idle 3/3`（FP `0`，同栏 FP `0`），`copy_success 1/1`（FP `0`，同栏 FP `0`） |

## 3. 离线与虚拟机实时闭环验证（`R1..R5`）

验证脚本：[eval_cross_app_relay.py](../playground/computer-use/training/track7_relay/eval_cross_app_relay.py)，报告：`training/results/computer-use/track7_relay/relay-closed-loop-report.json`，三联实测图：`training/results/computer-use/track7_relay/relay-live-closed-loop-viz.png`。

| 检查项 | 结果 | 关键回执 |
| --- | --- | --- |
| `R1_copyIconDetectionMultiStyle` | PASS | `chatgpt_light`、`obsidian_code_light`、`antigravity_pill_light` 均检出 2 个 `copy_idle` 且 `which="latest"` 命中底部最新输出 |
| `R2_copySuccessTransitionVerify` | PASS | `val_copy` 点击前后由 `copy_idle` 翻转为 `copy_success`（分数 `-3.5987 -> +4.1469`） |
| `R3_composeFormatAndSafetyGuard` | PASS | 正确拼接 `摘要:测试内容`，空文本返回 `EMPTY_COPIED_TEXT`，微信非白名单群聊返回 `BLOCKED_READ_ONLY_CHAT` |
| `R4_blindUnseenStyleGeneralization` | PASS | 未见 `clipboard_dark` 检出 2 个 `copy_idle` 且正确判别 `copy_idle -> copy_success`（同栏 `0` 误报） |
| `R5_liveCrossAppRelayClosedLoop` | PASS | 虚拟机点击 `[217, 412]` 后视觉确认 `copy_success`（`+1.8034`）、剪贴板读取成功、目标 App B 发送并视觉核验 `参考来源:版本 2.6 构建完成，所有 25 项校验零误报，可直接交付。` |

全过程 `actuationsByService: 0`、`portClosedCleanly: true`。后续适配真实第三方软件的新复制图标风格时，仅需补充对应截图并运行 `update_head.py --head copy_icon` 局部更新该单头即可。
