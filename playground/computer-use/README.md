# Computer Use 纯 GUI 感知工作区

本目录存放 macOS 纯 GUI 桌面控件感知（Stage 1）与标准数据提取（Stage 2）的可复现代码、声明式策略表、脱敏清单与验证脚本。完整四头架构、64 维槽位契约、训练配方与实测指标见 [computer-use-perception-training.md](../../docs/computer-use-perception-training.md)，标准 UI 滑块设计与任务清单见 [computer-use-slider-design.md](../../docs/computer-use-slider-design.md)，跨 App 复制-引用-发送闭环见 [computer-use-cross-app-relay.md](../../docs/computer-use-cross-app-relay.md)。

## 目录说明

- `lib/`：唯一路径入口 `paths.py`、Vision OCR 源码、候选提议与 64 维编码器（`gui_pipeline.py`、`item2_pipeline.py`、`slider_pipeline.py`、`copy_icon_pipeline.py`）、纯 GUI 多窗与区域切分（`gui_layout.py`）、有界回溯推理（`hier_infer.py`）、Stage 2 通用数据提取器（`gui_extractor.py`）、本地只读 HTTP 感知服务（`nn_gui_service.py`）与动作 JSON 规划层（`nn_gui_ops.py`）。
- `tables/`：13 份声明式 JSON 策略表（布局、服务路由、动作规划、分层 v1–v5 策略、Item 2 v1/v2 策略、`nn_extract_table.json`、`nn_slider_policy_v1_table.json` 与 `nn_relay_table.json`）。
- `manifests/`：仓库相对路径且已脱敏的评测清单（`layout_gt.json`、`item2_manifest.json`、`item2_v2_manifest.json`、`blind_full_listitem_gt.json`、`split_isolation_summary.json`、`slider_tasks_catalog.json`、`slider_gt_manifest.json`、`copy_icon_gt_manifest.json`）。
- `fixtures/`：本地无外网工作台（`standard_sliders_workbench.html`、`relay_source_app_a.html`、`relay_target_app_b.html`）。
- `training/`：按训练轨组织的脚本（`track1_flat/`、`track2_hierarchical/`、`track3_layout/`、`track4_item2_widgets_states/`、`track5_data_extract/`、`track6_sliders/`、`track7_relay/`）、模块化单头重训工具（`update_head.py`）与核验入口（`verify/`）。
- `capture/`：虚拟机截屏采集与宿主应用准备脚本。

本地忽略的大体量资产位于仓库 `training/` 下：
- 样本与缓存：[training/samples/computer-use/README.md](../../training/samples/computer-use/README.md)
- 权重、PCA 与阈值：[training/weights/computer-use/README.md](../../training/weights/computer-use/README.md)
- 评测报告与可视化：[training/results/computer-use/README.md](../../training/results/computer-use/README.md)

## 快速验证与复现命令

以下命令均在仓库根目录执行，支持通过 `NN_CU_SAMPLES_ROOT`、`NN_CU_WEIGHTS_ROOT`、`NN_CU_RESULTS_ROOT` 覆盖默认目录：

| 用途 | 命令 |
| --- | --- |
| 一键离线复现与一致性核验 | `python3 playground/computer-use/training/verify/reproduce_all.py` |
| Track 1/2 候选提议召回检查 | `python3 playground/computer-use/lib/gui_pipeline.py` |
| Track 3 多窗与区域布局评测 | `python3 playground/computer-use/training/track3_layout/eval_layout.py` |
| Track 4 扩展控件候选召回检查 | `python3 playground/computer-use/lib/item2_pipeline.py` |
| Track 4 扩展控件与状态重训评估（v1） | `python3 playground/computer-use/training/track4_item2_widgets_states/train_item2_widgets_and_states.py` |
| Track 4 缺口收口与局部重训对比（v2） | `python3 playground/computer-use/training/track4_item2_widgets_states/train_item2_v2.py` |
| 单头模块化局部重训 CLI 查看 | `python3 playground/computer-use/training/update_head.py --list` |
| Track 2 分层 v4 重训评估 | `python3 playground/computer-use/training/track2_hierarchical/train_hierarchical_v4.py` |
| 只读感知服务自测（S1–S4） | `python3 playground/computer-use/lib/nn_gui_service.py --run-self-test` |
| Item 1 + Item 2 离线端到端验证 | `python3 playground/computer-use/training/verify/verify_service_item1_and_item2.py --offline` |
| Stage 2 通用数据提取评测（离线 / 实时） | `python3 playground/computer-use/training/track5_data_extract/eval_data_extract.py --offline`（或 `--live`） |
| Track 6 标准 UI 滑块样本采集 | `python3 playground/computer-use/training/track6_sliders/capture_standard_sliders.py` |
| Track 6 滑块标注切片与校验图 | `python3 playground/computer-use/training/track6_sliders/build_slider_dataset.py` |
| Track 6 `mac-slider-v1` 训练与盲测 | `python3 playground/computer-use/training/track6_sliders/train_slider_v1.py` |
| Track 6 滑块闭环评测（离线 / 实时） | `python3 playground/computer-use/training/track6_sliders/eval_slider_closed_loop.py --offline`（或 `--live`） |
| Track 7 跨 App 复制图标采样与标注 | `python3 playground/computer-use/training/track7_relay/capture_relay_samples.py` / `build_copy_dataset.py` |
| Track 7 `mac-copy-icon-v1` 训练与盲测 | `python3 playground/computer-use/training/track7_relay/train_copy_icon_v1.py` |
| Track 7 跨 App 复制-引用-发送闭环（离线 / 实时） | `python3 playground/computer-use/training/track7_relay/eval_cross_app_relay.py --offline`（或 `--live`） |

所有候选模型统一使用 64 维输入、两层 `NNBIN001` 与固定 Rust `dist/bin/nn-infer`，保持 `calibrated: false`、`candidateAdoption: not_applied`，零 AX 属性、零物理操作。
