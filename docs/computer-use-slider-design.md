# 标准 UI 滑块设计与适配清单（Track 6）

本文件定义 NNAnything 桌面纯 GUI 路径下标准 UI 滑块控件的感知契约、拖动规划与适配任务清单。当前阶段仅完成设计、基准调研与样本采集，尚未训练滑块权重，也不改动现有 24 个 `.nnbin` 模型。

## 1. 范围边界

本设计只覆盖标准操作系统、桌面应用与表单中的常规 UI 滑块控件（音量、亮度、显示参数、指针/键盘速度、程序坞大小、媒体时间轴、竖向混音推子、双滑块区间、禁用态滑块以及硬负例干扰项）。

以下内容明确排除在范围之外：任何风控校验、反机器人检查、验证码或人机验证类 challenge 滑块。自动化流程遇到此类页面时，应立即暂停并交由人工处理。

## 2. 外部标准与基准调研摘要

下表总结已核验的公开标准与 GUI Agent 基准对滑块控件与任务的定义：

| 来源 | 核心规范与典型任务 | 对本项目的适配启发 |
| --- | --- | --- |
| Apple macOS HIG（Sliders） | 区分连续滑块与带刻度吸附滑块（tick marks）；水平方向左小右大，竖向方向下小上大；填充色从最小值延伸至手柄；支持端点图标、联动输入框或步进器 | 将方向、刻度标记、当前填充比与端点图标纳入感知输出；支持 AppKit 水平/竖向两类常规样式 |
| WAI-ARIA APG（Slider Pattern） | 标准角色 `slider`（min / max / now / valuetext / orientation）；多手柄区间滑块各手柄独立聚焦且互不交叉（动态调整 min/max）；键盘微调契约（方向键步进、Home/End 到端点、PageUp/PageDown 大步进） | 双手柄区间滑块必须分别输出 `thumbPositions` 与动态边界约束；拖动精度不足时可用键盘方向键做最后微调 |
| MiniWoB++（`use-slider` / `use-slider-2`） | `use-slider`：把单滑块拖到指定目标数值后提交；`use-slider-2`：按给定组合 `[v1, v2, v3]` 同时设置多个滑块并提交 | 除了单个起止点/比例任务，还需覆盖多滑块耦合面板任务与提交后核验 |
| ScreenSpot | 静态空间定位基准，考察视觉模型区分小尺寸手柄（thumb）与轨道（track）的精细 grounding 能力 | 感知层必须同时返回 `trackBbox` 与 `thumbCenter`，避免把点击落点误打在轨道外或手柄偏移处 |
| OSWorld | 真实桌面系统设置连续调节任务（如将系统音量或屏幕亮度调整到目标百分比），通过动作后的真实系统状态判成败 | 坚持「拖动 -> 二次感知 `actualRatio` -> 状态核对」闭环，不以发出拖动指令等同任务达成 |

## 3. 六类标准滑块原型（S1–S6）

| 原型 | 名称 | 视觉与交互特征 | 典型样例 |
| --- | --- | --- | --- |
| `S1` | 水平连续滑块 | 左小右大，蓝色或中性填充条配圆形手柄，无刻度强制吸附 | 系统声音提醒音量、程序坞大小、媒体播放进度条 |
| `S2` | 离散刻度吸附滑块 | 轨道沿线带竖向刻度（tick marks），手柄只能停在预设档位 | 按键重复速度、缩放档位、文本/显示离散档 |
| `S3` | 多滑块耦合面板 | 同一面板内并行排列 3 个或以上带标签滑块，需按组合目标逐一调节 | MiniWoB++ `use-slider-2` 风格参数组（Gain / Balance / Cutoff） |
| `S4` | 竖向滑块 | 下小上大，纵向拖动调整，常见于音频混音或紧凑面板 | 3 路竖向混音推子 |
| `S5` | 双手柄区间滑块 | 单条轨道上存在低/高两个独立手柄，移动时互不交叉 | 价格或数值区间 `[min, max]` 筛选条 |
| `S6` | 禁用态滑块与硬负例干扰项 | 置灰不可拖滑块，以及外观接近但不可拖动的进度条、滚动条和水平分割线 | 系统设置禁用输出音量条、`<progress>` 进度条、静态分割线 |

## 4. 四元素契约与单头架构对齐

本设计沿用本项目 Goal / State / Action / NewState 闭环合同与模块化单头架构：

### 4.1 感知层（规划新增独立单头 `mac-slider-v1.nnbin`）

- 冻结 `dinov2-small` 与 `vit-pca-20d-v6.json`，不改动现有 24 个 `.nnbin` 权重。
- 使用 64 维两层 `NNBIN001` 与固定 Rust `dist/bin/nn-infer`，保持 `calibrated: false`、`candidateAdoption: not_applied`。
- 目标输出字段：
  - `trackBbox`：`[x, y, w, h]`（滑轨整体边界）
  - `orientation`：`"horizontal"` 或 `"vertical"`
  - `thumbPositions`：手柄中心坐标列表（单滑块 1 项，区间滑块 2 项）
  - `ratio`：当前归一化位置（`[0.0, 1.0]`，区间滑块为 `[lowRatio, highRatio]`）
  - `hasTicks`：是否可见刻度标记
  - `disabled` / `focused`：禁用态与焦点态
  - `label`：关联文字标签（通过 OCR 与几何位置配对）
- 硬负例隔离：训练与验证阶段显式加入 `<progress>` 进度条、窗口 `scroll_area` 滚动条与水平分割线，防止误检为可拖动滑块。

### 4.2 动作原语规划（扩展 `mouse.drag`）

在服务动作表中后续可新增 `mouse.drag` 原语，仍严格由外部物理键鼠工具执行：

```json
{
  "type": "mouse.drag",
  "button": "left",
  "startX": 0,
  "startY": 0,
  "endX": 0,
  "endY": 0,
  "steps": 12,
  "targetApp": "",
  "frameSeq": 0
}
```

- 起点坐标取当前 `thumbPositions[i]` 中心，终点坐标按目标比例或目标刻度与 `trackBbox` 线性映射得到。
- 当拖动步进精度受限于像素取整或离散吸附时，允许辅以少量 `key.tap`（`ArrowLeft`/`ArrowRight`/`ArrowUp`/`ArrowDown`/`Home`/`End`）做微调。

### 4.3 闭环验收与有界重试

1. 拖动前感知：读取 `disabled`、`orientation`、`trackBbox`、`thumbPositions` 与 `ratio`。若 `disabled=true`，直接拒绝拖动并返回显式不可用状态。
2. 生成动作：输出单次 `mouse.drag`（端点任务可直接映射 `0.0` 或 `1.0`；多滑块与区间任务逐项生成并核验 `low <= high`）。
3. 拖动后复核：重新截图并检测 `actualRatio`，校验 `|actualRatio - targetRatio| <= tol`。
4. 有界修正：若误差超限且确实发生位移，按剩余误差最多执行 2 次残差修正；若连续 2 次无位移或超过重试上限，显式报错停止，不无限重试。

## 5. 标准滑块适配任务清单（SL-01 至 SL-10）

完整声明式任务清单见 [slider_tasks_catalog.json](../playground/computer-use/manifests/slider_tasks_catalog.json)，本地实验工作台见 [standard_sliders_workbench.html](../playground/computer-use/fixtures/standard_sliders_workbench.html)。

| 任务 ID | 原型 | 基准来源 | 目标类型 | 分区规划 |
| --- | --- | --- | --- | --- |
| `SL-01` | `S1` | Apple HIG / OSWorld | 将提醒音量滑块拖到左端点（`0.0`） | `val_slider` |
| `SL-02` | `S1` | Apple HIG / OSWorld | 将程序坞大小滑块调至 `0.65` | `train_slider` |
| `SL-03` | `S2` | Apple HIG（Tick Marks） | 将按键重复速率滑块吸附到第 6 档刻度 | `train_slider` |
| `SL-04` | `S2` | Apple HIG / OSWorld | 将鼠标跟踪速度滑块拖到右端点（`1.0`） | `train_slider` |
| `SL-05` | `S1` | MiniWoB++ `use-slider` / ScreenSpot | 在工作台浅色视图将连续滑块设为 `73%` | `train_slider` |
| `SL-06` | `S3` | MiniWoB++ `use-slider-2` | 在工作台浅色视图按组合 `[25, 60, 80]` 调整 3 个耦合滑块 | `train_slider` |
| `SL-07` | `S6` | Apple HIG / Hard Negative | 识别禁用态输出音量滑块并显式拒绝拖动 | `val_slider` |
| `SL-08` | `S4` | Apple HIG / WAI-ARIA APG | 在工作台浅色视图将竖向推子调至 `0.80`（下小上大） | `val_slider` |
| `SL-09` | `S5` | WAI-ARIA APG（Multi-Thumb） | 在工作台浅色视图将双滑块区间设为 `[20, 75]` 且不交叉 | `val_slider` |
| `SL-10` | `S1/S3/S4/S5` | MiniWoB++ / WAI-ARIA APG / ScreenSpot | 在工作台深色视图盲测全变体（含时间轴与进度条干扰项） | `blind_slider` |

## 6. 分区隔离与已落地实现（Track 6）

- `train_slider` / `val_slider` / `blind_slider` 按帧 ID 严格互斥，零重叠（详见 [slider_gt_manifest.json](../playground/computer-use/manifests/slider_gt_manifest.json)：9 帧、34 个标准滑块与 6 个硬负例）。
- 提议器、纯线性轨道与圆形手柄几何测量器、以及 64 维主题无关编码器已实现于 [slider_pipeline.py](../playground/computer-use/lib/slider_pipeline.py)（不含任何拼图缺口或边缘形状匹配逻辑）。

## 7. `mac-slider-v1.nnbin` 训练指标与实时闭环回执

### 7.1 单头训练与盲测指标

已通过 [train_slider_v1.py](../playground/computer-use/training/track6_sliders/train_slider_v1.py) 复用冻结 `dinov2-small` 与 `vit-pca-20d-v6.json` 单独训练 `mac-slider-v1.nnbin`（67281 B，64/64/1 `NNBIN001`，`calibrated: false`，`candidateAdoption: not_applied`），其余 24 个 `.nnbin` 零改动。数据源：`training/results/computer-use/track6_sliders/slider-v1-eval-report.json`。

| 指标 | 结果 |
| --- | --- |
| 提议器召回（`train_slider` / `val_slider`） | `14/14`（100.0%） / `8/8`（100.0%） |
| 单头训练耗时（CPU） | `99.1 ms` |
| Rust `dist/bin/nn-infer` 数值一致性误差 | `4.44e-15` |
| `val_slider` 校准阈值 / F1 / 命中 | `-0.9` / `1.0000` / `8/8`（FP `0`） |
| `val_slider` 比例 MAE / 禁用判别准确率 | `0.0312` / `0.875` |
| `blind_slider`（未见深色主题）命中 | `12/12`（100.0%，FP `0`） |
| `blind_slider` 硬负例误报（进度条/分割线） | `0/3` |
| `blind_slider` 比例 MAE / 禁用判别准确率 | `0.0070` / `1.0000` |

### 7.2 服务接线与 `SL1..SL6` 端到端闭环验证

- 策略表：[nn_slider_policy_v1_table.json](../playground/computer-use/tables/nn_slider_policy_v1_table.json)，已接入 [nn_gui_service_table.json](../playground/computer-use/tables/nn_gui_service_table.json)（`mouse.drag`、`sliders`、`slider.set_value`、`sliderRouting`）。
- Stage 2 数据提取（[gui_extractor.py](../playground/computer-use/lib/gui_extractor.py)）：顶层输出 `sliders` 并在 `forms` 中补充 `valueType: "slider"`。
- 端到端验证（[eval_slider_closed_loop.py](../playground/computer-use/training/track6_sliders/eval_slider_closed_loop.py)，报告 `training/results/computer-use/track6_sliders/slider-closed-loop-report.json`）：

| 检查项 | 结果 | 关键回执 |
| --- | --- | --- |
| `SL1_nativeExtractAndDisabledRefusal` | PASS | `ss_sound_sliders`：`提醒音量 -> 0.0` 生成 `mouse.drag (924, 243) -> (755, 243)`；禁用 `输出音量` 返回 `BLOCKED_DISABLED_SLIDER` |
| `SL2_tickAndDockExtractPlan` | PASS | `ss_keyboard_sliders`（`692 -> 666`）与 `ss_dock_sliders` `大小 -> 0.65`（`598 -> 656`）均生成合法拖动 |
| `SL3_workbenchMultiAndHardNeg` | PASS | `wb_main_light` 检出 `7/7`，禁用态正确，进度条/分割线 `0` 误报 |
| `SL4_verticalAndDualThumb` | PASS | `wb_extra_light` 检出 `5/5`，竖向 `Ch 2` 上拖（`endY=367 < startY=434`），双滑块输出两条不交叉拖动 |
| `SL5_darkThemeBlind` | PASS | 未见深色 `wb_main_dark` `7/7` + `wb_extra_dark` `5/5`，硬负例 `0` 误报 |
| `SL6_liveVmDragClosedLoop` | PASS | 虚拟机 Safari 实测 `系统音量 -> 0.73`：单次拖动 `(297, 307) -> (453, 307)` 后二次感知 `actualRatio = 0.733`（误差 `0.003`），页面读数 `74%` |

全过程 `actuationsByService: 0`、`portClosedCleanly: true`。后续如需扩展到更多桌面应用（如媒体播放器、图表参数条），仅需补充截图并通过 `update_head.py --head slider` 执行单头局部重训。
