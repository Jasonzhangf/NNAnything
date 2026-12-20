# Computer Use 感知训练样本资产说明

本目录保存纯 GUI Stage 1 感知训练与评测所需的本地样本、切片与特征缓存。依据仓库 `.gitignore` 规则，仅本 `README.md` 纳入 Git 跟踪，其余 `.png`、`.json` 与可执行缓存文件均保持本地忽略。

## 目录结构与文件数量

| 相对路径 | 文件数 | 说明 |
| --- | ---: | --- |
| `raw/track1_base_and_wechat/` | 47（另 `extra_fixtures/` 3） | Track 1 基础与微信阶段原始帧（`frames/` 共 46 张 PNG + `manifest.json`）；`extra_fixtures/` 存放服务自检复用的 3 张微信辅助输入图（`wechat-mention-synth-input.png`、`wechat-rpa-01-search.png`、`wechat-login.png`） |
| `raw/track1_unseen_native/` | 12 | 12 张 macOS 原生应用截图（在 Track 2 分区中严格拆分，见下文隔离说明） |
| `raw/track1_host_apps_eval/host_apps_eval/` | 13 | 宿主机应用评测原始帧（12 张 PNG + `capture_manifest.json`） |
| `raw/track1_host_apps_eval/host_apps_v3_extra/` | 9 | Track 1 v3 补充宿主机帧（8 张 PNG + `capture_v3_manifest.json`） |
| `raw/track2_hier_extra/v2_extra/` | 7 | Track 2 v2 补充帧（6 张 PNG + manifest） |
| `raw/track2_hier_extra/v3_extra/` | 17 | Track 2 v3 补充帧（16 张 PNG + manifest） |
| `raw/track2_hier_extra/v4_extra/` | 9 | Track 2 v4 补充帧（8 张 PNG + manifest） |
| `raw/track2_hier_extra/v5_native/` | 11 | Track 2 v5 原生补充帧（10 张 PNG + manifest） |
| `raw/track3_layout_frames/` | 4 | Track 3 纯 GUI 多窗口布局评测帧（仅保留 `multi_finder_syssettings.png`、`multi_safari_iterm.png`、`modal_alert_over_finder.png` 与 `capture_layout_manifest.json`，已排除临时调试图） |
| `raw/track4_item2_frames/` | 14 | Track 4 扩展控件与状态已核验 13 帧 + `capture_item2_manifest.json`（已排除废弃帧 `ss_general.png` 与 `reminders_main.png`） |
| `raw/track4_item2_v2_extra/` | 10 | Track 4 item2-v2 缺口收口新增 9 帧原生截图 + `capture_item2_v2_manifest.json`（已剔除重复帧） |
| `raw/track6_sliders/` | 10 | Track 6 标准 UI 滑块样本（macOS 系统设置 5 帧 + 本地标准滑块工作台浅/深色 4 帧 + `capture_track6_sliders_manifest.json`，零验证码/风控滑块） |
| `raw/track7_relay/` | 12 | Track 7 跨 App 复制-引用-发送样本（5 套风格 `idle`/`copied` 对 10 帧 + 目标 App B 1 帧 + `capture_track7_relay_manifest.json`） |
| `crops/hierarchical_v1_v5/` | 583（565 PNG） | Track 2 分层感知切片（`input_field`、`button`、`list_item`、`_groups` 与 `manifest.json`） |
| `crops/item2_widgets_states/` | 393（392 PNG） | Track 4 v1 扩展控件与状态切片（`dropdown_select`、`toggle_checkbox`、`tab_item`、`menu_popover`、`widget_state` 与 `item2_manifest.json`） |
| `crops/item2_widgets_states_v2/` | 710 | Track 4 v2 扩展控件与状态切片（`dropdown_select` 24、`toggle_checkbox` 94、`tab_item` 56、`menu_popover` 97、`widget_state` 439） |
| `crops/track6_sliders/` | 40 | Track 6 标准 UI 滑块切片（`horizontal` 23、`vertical` 6、`dual_thumb` 2、`disabled` 3、`hard_negatives` 6） |
| `crops/track7_relay/` | 92 | Track 7 复制图标切片（`copy_idle` 15、`copy_success` 5、`sibling_hard_neg` 72） |
| `caches/` | 3 | `ocr_cache.json`、`vit_cache.json` 与保留可执行位的 `ocr_frame` |

## 切片数量明细

- `crops/hierarchical_v1_v5/`（共 565 张 PNG）：
  - `button/`：`_coarse` 138，`btn_close` 49，`btn_confirm_agree` 45，`btn_cancel` 20，`btn_deny_reject` 10，`other_button` 10，`_negatives` 10，`btn_send` 4
  - `input_field/`：`_coarse` 61，`text_input` 32，`search_box` 29，`_negatives` 2
  - `list_item/`：`_coarse` 76，`sidebar_item` 61，`content_row` 15，`_negatives` 3
- `crops/item2_widgets_states/`（共 392 张 PNG）：
  - `dropdown_select/`：`_coarse` 14
  - `toggle_checkbox/`：`_coarse` 12，`on` 5，`off` 7
  - `tab_item/`：`_coarse` 24，`unselected` 16，`selected` 8
  - `menu_popover/`：`menu_item` 58，`popover_card` 3
  - `widget_state/`：`enabled` 108，`unchecked` 63，`unselected` 26，`disabled` 23，`selected` 15，`checked` 7，`focused` 3

## 分区隔离与零泄漏核验

已通过 `playground/computer-use/manifests/split_isolation_summary.json` 对各轨 ID 集合执行两两交集断言，所有断言均通过（零重叠）。

| 训练轨 | 分区 | 帧数 | 说明 |
| --- | --- | ---: | --- |
| Track 1 (`track1_base_and_wechat`) | `stage1_train` | 16 | 原生基础训练集 |
| Track 1 (`track1_base_and_wechat`) | `stage1_holdout` | 7 | 原生留出评测集 |
| Track 1 (`track1_base_and_wechat`) | `stage2_wechat_train` | 4 | 微信专用训练集 |
| Track 1 (`track1_base_and_wechat`) | `stage2_wechat_holdout` | 6 | 微信留出评测集 |
| Track 2 (`hierarchical_v1_v5`) | `universal_train_v3..v7` | 58 | v3=27，v4=6，v5=11，v6=6，v7=8 |
| Track 2 (`hierarchical_v1_v5`) | `universal_val_v3..v5` | 12 | v3=8，v4=2，v5=2 |
| Track 2 (`hierarchical_v1_v5`) | `blind_holdout_native_v2` | 6 | 盲测原生应用 |
| Track 2 (`hierarchical_v1_v5`) | `blind_holdout_host_apps_v3` | 9 | 盲测宿主机应用 |
| Track 3 (`layout_gt.json`) | `layout_eval` | 7 | 确定性几何布局评测集（无训练拆分） |
| Track 4 (`item2_manifest.json`) | `train_item2` | 7 | 扩展控件与状态训练集 |
| Track 4 (`item2_manifest.json`) | `val_item2` | 2 | 阈值校准验证集 |
| Track 4 (`item2_manifest.json`) | `blind_item2` | 4 | 盲测留出集 |
| Track 4 (`item2_v2_manifest.json`) | `train_item2_v2` / `val_item2_v2` / `blind_item2` | 13 / 5 / 4 | item2-v2 缺口收口拆分（`blind_item2` 4 帧未变动，零重叠） |
| Track 6 (`slider_tasks_catalog.json`) | `train_slider` / `val_slider` / `blind_slider` | 4 / 3 / 2 | 标准 UI 滑块任务目录与 `slider_gt_manifest.json`（34 个滑块 + 6 个硬负例，零重叠） |
| Track 7 (`copy_icon_gt_manifest.json`) | `train_copy` / `val_copy` / `blind_copy` | 6 / 2 / 2 | 跨 App 复制图标与成功态拆分（`blind_copy` 为未见 `clipboard_dark`，零重叠） |

零泄漏使用规则：

1. `raw/track1_unseen_native/` 含 12 张原生截图；在 Track 2 中，6 张（`activity_monitor`、`calculator`、`console`、`dictionary`、`disk_utility`、`fontbook`）进入 `universal_train_v3`，其余 6 张（`books`、`clock`、`contacts`、`freeform`、`maps`->`maps_modal`、`shortcuts`）保持在 `blind_holdout_native_v2`，不可混用。
2. `raw/track1_host_apps_eval/` 中不同帧分属 Track 2 的 train / val / blind，严格以帧 ID 绑定分区。
3. Track 1 的 `stage1_train` 与 `stage2_wechat_train` 均未进入 Track 2 的 val 或 blind；`stage1_holdout` 与 `stage2_wechat_holdout` 均未进入 Track 2 的 train。
4. 原始 `manifest.json` 保留原始快照字段；Git 入库的相对路径脱敏清单位于 `playground/computer-use/manifests/`（`layout_gt.json`、`item2_manifest.json`、`blind_full_listitem_gt.json`、`split_isolation_summary.json`）。
5. 微信真实聊天截图仅留本地，禁止向 Git 提交私聊联系人或消息正文。
