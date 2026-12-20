# Computer Use 感知评测报告与可视化产物

本目录保存 Track 1 至 Track 4 与服务化端到端验证的本地 JSON 报告与 PNG 可视化图。依据 `.gitignore` 规则，仅本 `README.md` 纳入 Git 跟踪，报告与图片保持本地忽略。

## 目录内容

- `track1_flat/`（7 文件）：`mac-base-training-report.json`、`cross-app-eval-report.json`、`host-apps-eval-report.json`、`host-apps-eval-viz.png`、`universal-v3-eval-report.json`、`universal-v3-blind-viz.png`、`host-apps-install-receipt.json`
- `track2_hierarchical/`（14 文件）：`hierarchical-v{1..5}-eval-report.json`、`hierarchical-v{1..5}-blind-viz.png`、`hierarchical-v{2..5}-native-viz.png`
- `track3_layout/`（2 文件）：`layout-eval-report.json`、`layout-eval-viz.png`
- `track4_item2/`（6 文件）：`item2-eval-report.json`、`item2-blind-viz.png`、`item2-gt-check.png`、`item2-v2-eval-report.json`、`item2-v2-blind-viz.png`、`item2-v2-gt-check.png`
- `track5_data_extract/`（2 文件）：`stage2-extract-eval-report.json`、`stage2-extract-viz.png`
- `track6_sliders/`（6 文件）：`slider-catalog-preview.png`、`slider-gt-check.png`、`slider-v1-eval-report.json`、`slider-v1-blind-viz.png`、`slider-closed-loop-report.json`、`slider-live-closed-loop-viz.png`
- `track7_relay/`（5 文件）：`copy-gt-check.png`、`copy-icon-v1-eval-report.json`、`copy-icon-v1-blind-viz.png`、`relay-closed-loop-report.json`、`relay-live-closed-loop-viz.png`
- `service_e2e/`（6 文件）：`nn-gui-ops-verification.json`、`nn-gui-service-verification.json`、`nn-gui-service-live-recovery.json`、`nn-gui-service-multiapp-viz.png`、`item1-service-verification.json`、`item1-item2-e2e-verification.json`

## Track 1（Flat 基线）核心指标

| 模型 / 评测集 | 阈值 Top-1 命中 | 缺席误报 | 参考报告 |
| --- | --- | --- | --- |
| `stage1`（7 款原生未见应用） | 8/16（0.5000） | 7/40（0.1750） | `track1_flat/cross-app-eval-report.json` |
| `stage2-wechat`（7 款原生未见应用） | 8/16（0.5000） | 10/40（0.2500） | `track1_flat/cross-app-eval-report.json` |
| `universal-v2`（9 帧宿主机评测） | 15/21（0.7143） | 3/51（0.0588） | `track1_flat/host-apps-eval-report.json` |
| `universal-v3`（`blind_host_apps_v3`） | 20/23（0.8696） | 1/49（0.0204） | `track1_flat/universal-v3-eval-report.json` |
| `universal-v3`（`blind_native_v2`） | 8/11（0.7273） | 2/37（0.0541） | `track1_flat/universal-v3-eval-report.json` |
| `universal-v3`（`universal_val_v3`） | 19/21（0.9048） | 3/43（0.0698） | `track1_flat/universal-v3-eval-report.json` |
| `wechat-v2`（未触碰微信留出 6 帧） | 25/27（0.9259） | 2/21（0.0952） | `track1_flat/universal-v3-eval-report.json` |

`universal-v3` Rust 推理一致性最大绝对误差：`2.842170943040401e-14`。

## Track 2（Hierarchical v1–v5）六路盲测对比

数据来源：`track2_hierarchical/hierarchical-v5-eval-report.json`。

| 模型 | Legacy GT 命中 | Legacy 误报 | Full-Visible List GT 命中 | Full-Visible 误报 | 回溯恢复 |
| --- | --- | --- | --- | --- | ---: |
| `flat_v3` | 28/34（0.8235） | 3/86 | 30/34（0.8824） | 3/86 | - |
| `hier_v1` | 28/34（0.8235） | 0/86 | 29/34（0.8529） | 0/86 | 1 |
| `hier_v2` | 24/34（0.7059） | 2/86 | 27/34（0.7941） | 2/86 | 2 |
| `hier_v3` | 28/34（0.8235） | 6/86 | 31/34（0.9118） | 6/86 | 5 |
| `hier_v4` | 25/34（0.7353） | 0/86 | 29/34（0.8529） | 0/86 | 0 |
| `hier_v5` | 27/34（0.7941） | 3/86 | 29/34（0.8529） | 3/86 | 0 |

`hier_v5` 验证集 `universal_val_v5`（12 帧）：命中 `25/28`（0.8929），缺席误报 `2/68`（0.0294），Rust 一致性误差 `2.4868995751603507e-14`。

## Track 3（Pure-GUI Layout）

数据来源：`track3_layout/layout-eval-report.json`（7 帧）。

| 指标 | 结果 |
| --- | --- |
| 窗口召回 | 14/15（0.9333） |
| 平均窗口 IoU | 0.877 |
| 活跃窗口判别 | 14/14 |
| 遮挡关系判别 | 14/14 |
| 区域召回（活跃窗口） | 16/16（1.0） |
| 单帧平均耗时 | 55.7 ms |

## Track 4（Item 2 扩展控件与状态）

数据来源：`track4_item2/item2-eval-report.json`（使用 `vit-pca-20d-v6.json`，两个模型 Rust 一致性最大误差均为 `5.329070518200751e-15`）。

扩展控件头 `mac-ext-widgets-v1.nnbin`（`blind_item2` 4 帧）：

| 类别 | GT 命中 | 预测正例 | TP / FP | 缺席误报帧 |
| --- | --- | ---: | --- | --- |
| `dropdown_select` | 4/4 | 5 | 5 / 0 | 0/3 |
| `toggle_checkbox` | 2/8 | 2 | 2 / 0 | 0/2 |
| `tab_item` | 3/3 | 4 | 3 / 1 | 1/3 |
| `menu_item` | 6/19 | 9 | 6 / 3 | 1/3 |
| 合计 | 15/34 | 20 | 16 / 4 | 2/11 |

显式状态头 `mac-widget-state-v1.nnbin`（`blind_item2` 4 帧）：

| 状态 | TP / TN / FP / FN | Accuracy | Precision | Recall | F1 |
| --- | --- | ---: | ---: | ---: | ---: |
| `focused` | 1 / 34 / 0 / 0 | 1.0000 | 1.0000 | 1.0000 | 1.0000 |
| `disabled` | 3 / 33 / 3 / 0 | 0.9231 | 0.5000 | 1.0000 | 0.6667 |
| `selected` | 1 / 4 / 0 / 2 | 0.7143 | 1.0000 | 0.3333 | 0.5000 |
| `checked` | 3 / 23 / 0 / 1 | 0.9630 | 1.0000 | 0.7500 | 0.8571 |

`item2-v2`（数据源：`track4_item2/item2-v2-eval-report.json`，未改动 `blind_item2` 4 帧，Rust 一致性最大误差 `3.55e-15`）：

- `mac-ext-widgets-v2.nnbin`（`warm_anchor`，`779.3 ms`）：GT 命中 `15/34 -> 29/34`（`dropdown_select 4/4`、`toggle_checkbox 8/8`、`tab_item 3/3`、`menu_item 14/19`）。
- `mac-widget-state-v2.nnbin`（`full_head`，`75.0 ms`）：`focused` F1 `1.0000`、`disabled` F1 `1.0000`、`checked` F1 `0.8571`、`selected` F1 `0.5000`（灰底侧栏仍保守；同水平行标签页在 Stage 2 按相对神经 logit 选出活跃项）。

## Track 5（Stage 2 通用纯 GUI 数据提取）

数据来源：`track5_data_extract/stage2-extract-eval-report.json`。6 类原型检查（`A1..A6`）与实时虚拟机帧（`liveVmExtraction`）全部通过，`overallPassed=true`、`readOnlyNoActuation=true`、`portClosedCleanly=true`。

## Track 6（标准 UI 滑块训练与闭环验证）

- `track6_sliders/slider-v1-eval-report.json`：`mac-slider-v1.nnbin`（训练 `99.1 ms`，Rust 误差 `4.44e-15`），`val_slider` `8/8`（FP `0`，MAE `0.0312`），未见深色主题 `blind_slider` `12/12`（FP `0`，硬负例误报 `0/3`，MAE `0.0070`，禁用态准确率 `1.0000`）。
- `track6_sliders/slider-closed-loop-report.json` 与 `slider-live-closed-loop-viz.png`：`SL1..SL6` 全部通过（虚拟机 Safari `系统音量 -> 0.73` 单次拖动到位 `actualRatio=0.733`，误差 `0.003`，读数 `74%`，`actuationsByService=0`，`portClosedCleanly=true`）。

## Track 7（跨 App 复制-加前缀-发送闭环）

- `track7_relay/copy-icon-v1-eval-report.json` 与 `copy-icon-v1-blind-viz.png`：`mac-copy-icon-v1.nnbin`（训练 `148.3 ms`，Rust 误差 `3.55e-15`），`val_copy`（`chatgpt_dark`）与盲测 `blind_copy`（未见 `clipboard_dark`）均达 `copy_idle 3/3`、`copy_success 1/1`、`0` FP、`0` 同栏误报。
- `track7_relay/relay-closed-loop-report.json` 与 `relay-live-closed-loop-viz.png`：`R1..R5` 全部通过（虚拟机实时点击复制图标 -> 视觉确认 `copy_success` -> `pbpaste` 读取剪贴板 -> 拼接 `参考来源:` 前缀 -> 在 App B 粘贴发送并提取确认气泡，`actuationsByService=0`，`portClosedCleanly=true`）。

## 服务化端到端校验（`service_e2e/`）

- `item1-service-verification.json`：`overallPassed=true`、`readOnlyNoActuation=true`、`portClosedCleanly=true`（自动多窗布局、双引擎路由、`failedBboxes` 回溯全部通过）。
- `item1-item2-e2e-verification.json`：`overallPassed=true`、`readOnlyNoActuation=true`、`portClosedCleanly=true`（双感知头联合输出与实况 VM 帧只读验证通过）。

所有候选模型保持 `calibrated=false` 与 `candidateAdoption=not_applied`。
