# Computer Use 纯 GUI 感知训练与四头架构说明

本文档统一记录 macOS 纯 GUI 桌面控件感知（Stage 1）的资产目录、四个感知头的 64 维输入契约、四条训练轨的配方与零泄漏评测结果、一键复现命令，以及当前已知缺口与收口顺序。

交叉入口：[Computer Use 基础语义总体规划](computer-use-foundation-plan.md)、[L2 四语义头实验合同](l2-four-head-experiment.md)、[macOS 基础指令说明](../lib/adapters/computer-use/README.md)、[运行与复现入口](../playground/computer-use/README.md)。

## 1. 目标与边界

本路线仅实现 Stage 1 纯 GUI 感知能力，面向 macOS 桌面截屏帧完成窗口/区域布局切分、基础控件定位、扩展基础控件识别与显式控件状态判定。

硬约束如下：
- 零 AX 属性：候选提议、视觉特征编码、窗口切分与多头推理均不得读取 Accessibility（AX）角色、标题、边界或状态属性。
- 零物理操作：感知服务与验证脚本仅执行只读推理与结构化 JSON 输出，验证回执保持 `readOnlyNoActuation: true`、`actuationsPerformed: 0`。
- 固定模型与引擎：全部 22 个感知模型统一采用 64 维输入、两层 64-hidden MLP（`64 -> 64 -> 64 -> 1`，单模型 8385 参数）、`NNBIN001` 二进制格式，以及固定 Rust 推理入口 `dist/bin/nn-infer`。
- 候选状态：所有已产出模型、PCA 与阈值文件均保持 `calibrated: false`、`candidateAdoption: not_applied`，仅作为离线实验候选，不自动替换正式接线或全局运行时。
- 隐私脱敏：Git 跟踪的文件不得包含会话临时路径或微信私有联系人/聊天正文。

## 2. 目录隔离与版本控制边界

代码、声明式策略表、脱敏清单与文档入库版本控制；原始截图、裁剪图、OCR/ViT 缓存、`.nnbin` 权重、PCA、阈值与评估报告均受 `.gitignore` 忽略，仅留存本地。

```text
NNAnything/
  docs/
    computer-use-perception-training.md    # Git 入库：本文档
  playground/computer-use/                 # Git 入库：运行、表、清单与训练代码
    README.md
    lib/
      paths.py                             # 唯一路径解析入口与环境变量覆盖
      ocr_frame.swift                      # macOS Vision OCR 源码
      gui_pipeline.py                      # 候选提议、DINOv2 方形补边缓存与基础 64 维编码
      gui_layout.py                        # 纯 GUI 多窗检测、z-order 遮挡与区域切分
      hier_infer.py                        # 按钮组聚类、relational slots 与 Pass-1/Pass-2 有界回溯
      item2_pipeline.py                    # Head 3 / Head 4 候选提议与精确 64 维编码
      nn_gui_service.py                    # 本地只读 HTTP 感知服务
      nn_gui_ops.py                        # 感知结果到动作 JSON 的只读规划层
      wechat_chat_reader.py                # 微信专项只读消息与状态读取
      wechat_bot_loop.py                   # 微信专项只读循环夹具
    tables/                                # 声明式策略表（9 份 JSON）
      nn_layout_table.json
      nn_gui_service_table.json
      nn_gui_ops_table.json
      nn_hier_policy_table.json
      nn_hier_policy_v2_table.json
      nn_hier_policy_v3_table.json
      nn_hier_policy_v4_table.json
      nn_hier_policy_v5_table.json
      nn_item2_policy_table.json
    manifests/                             # 仓库相对路径、已脱敏清单
      layout_gt.json
      item2_manifest.json
      blind_full_listitem_gt.json
      split_isolation_summary.json
    training/
      track1_flat/                         # Track 1 扁平模型构建、训练与评估脚本
      track2_hierarchical/                 # Track 2 分层模型样本构建与 v1-v5 训练脚本
      track3_layout/                       # Track 3 多窗/区域布局采集与评估脚本
      track4_item2_widgets_states/         # Track 4 扩展控件与状态采集、构表、训练脚本
      verify/
        verify_service_item1.py            # Item 1 服务验证（T1-T3）
        verify_service_item1_and_item2.py  # Item 1 + Item 2 端到端验证（E1-E4）
        reproduce_all.py                   # 一键离线复现与一致性核验入口
    capture/                               # VM 截屏采集与宿主应用准备脚本
  training/
    samples/computer-use/                  # Git 忽略（仅 README.md 入库）
      README.md
      raw/
        track1_base_and_wechat/            # 33 帧（124 目标，含 Stage 1 与 WeChat）
        track1_unseen_native/              # blind_holdout_native_v2（6 帧只读盲测）
        track1_host_apps_eval/             # host_apps_eval/ 与 host_apps_v3_extra/
        track2_hier_extra/                 # v2_extra/、v3_extra/、v4_extra/、v5_native/
        track3_layout_frames/              # 3 帧多窗/模态帧与采集清单
        track4_item2_frames/               # 13 帧核验帧与采集清单
      crops/
        hierarchical_v1_v5/                # 大类/细类/_negatives 裁剪图与 manifest.json
        item2_widgets_states/              # 扩展控件/弹层/状态裁剪图与 item2_manifest.json
      caches/
        ocr_cache.json
        vit_cache.json
        ocr_frame                          # macOS 可执行 OCR 二进制
    weights/computer-use/                  # Git 忽略（仅 README.md 入库）
      README.md
      track1_flat/                         # 5 个 .nnbin + 3 个 PCA + 2 个阈值
      track2_hierarchical/
        v1/ .. v5/                         # 各 3 个 .nnbin + 1 个阈值（共 15 个 .nnbin）
        pca/                               # vit-pca-20d*.json（含 v3-v7 等）
      track4_item2/                        # 2 个 .nnbin + 2 个阈值
    results/computer-use/                  # Git 忽略（仅 README.md 入库）
      README.md
      track1_flat/                         # 报告与盲测可视化
      track2_hierarchical/                 # hierarchical-v1..v5 报告与可视化
      track3_layout/                       # layout-eval-report.json 与可视化
      track4_item2/                        # item2-eval-report.json 与可视化
      service_e2e/                         # 服务与 E2E 验证回执
```

## 3. 四个感知头的设计与 64 维输入契约

所有感知头共用固定编码器标识 `gui-64d-v1-sqvit20`：视觉分支对候选框做方形浅灰补边（`(240, 240, 240)`），经 `dinov2-small` 提取 384 维特征，再投影到 20 维 PCA 并按 `clip(z, -4, 4) / 4` 归一化填入 `slots 44..63`。

服务默认路由（`playground/computer-use/tables/nn_gui_service_table.json`）：
- 通用基础控件默认引擎：`hierarchical-v4`（`nn_hier_policy_v4_table.json` + `vit-pca-20d-v6.json` + `mac-hier-v4-thresholds.json`）。
- 微信专用覆盖：`flatOverridesByApp` 对 `微信` / `WeChat` 路由至 `mac-base-wechat-v2.nnbin`（`vit-pca-20d-v2.json` + `mac-base-v2-thresholds.json`）。
- 扩展基础控件与状态：`item2-ext-v1`（`nn_item2_policy_table.json` + 冻结 `vit-pca-20d-v6.json`）。

### 3.1 Head 1：大类头（`mac-coarse-v4.nnbin`）

职责：在纯 GUI 候选池上并行判断候选是否属于三大基础控件家族：`input_field`、`button`、`list_item`（`slots 0..2`）。

精确 64 维槽位（来自 `playground/computer-use/lib/gui_pipeline.py` 的 `encode_64d` 与 `hier_infer.py` 的 `_encode_base_with_onehot`）：

| 槽位 | 维度 | 含义 |
| --- | --- | --- |
| `0..2` | 3 | 目标大类 one-hot：`[input_field, button, list_item]` |
| `3..7` | 5 | 置零（大类头不使用细类或按钮组特征） |
| `8..19` | 12 | 窗口归一化几何：`[rx, ry, rw, rh, rcx, rcy, aspect, area_ratio, d_left, d_right, d_top, d_bot]` |
| `20..27` | 8 | 视觉/颜色/边缘：`[blue_r, green_r, red_r, gray_r, white_r, ink_row_fill, border_blue_green, max(scrollbar_sig, sat_m)]` |
| `28..35` | 8 | 候选邻域上下文：`[is_dialog_win, sib_left, sib_right, strip_below, in_bottom_right, in_top_band, in_bottom_band, in_left_col]` |
| `36..43` | 8 | OCR 统计与词桶：`[is_empty, char_len, kw_search, kw_agree, kw_cancel, kw_deny, kw_send, kw_close]` |
| `44..63` | 20 | 方形补边 `dinov2-small` 20 维 PCA 投影（`vit-pca-20d-v6.json`） |

其中 `aspect = min(bw / max(bh, 1), 20.0) / 20.0`，`border_blue_green` 覆盖蓝/绿焦点框或内部垂直插入符信号，`ink_row_fill` 为 14px 横向分带命中文本/边缘的比例，`char_len = min(len(txt), 30) / 30.0`。

### 3.2 Head 2：细类与按钮关联判例头

模型构成：
- `mac-fine-input-v4.nnbin`：区分 `search_box`（slot 0）、`text_input`（slot 1）。
- `mac-fine-button-v4.nnbin`：区分 `btn_confirm_agree`（slot 0）、`btn_cancel`（slot 1）、`btn_deny_reject`（slot 2）、`btn_send`（slot 3）、`btn_close`（slot 4）。
- 单成员大类 `list_item` 直接复用第一级 `mac-coarse-v4.nnbin` 分数。
- 微信专用覆盖 `mac-base-wechat-v2.nnbin`：保留扁平 8 类 one-hot（`slots 0..7` 为 `[search_box, text_input, btn_confirm_agree, btn_cancel, btn_deny_reject, btn_send, btn_close, list_item]`），在 `mac-base-universal-v2.nnbin` 上做 MAP 锚定微调。

按钮组关联判例槽位（仅 `mac-fine-button-v*.nnbin`，v2 起启用，复用原先闲置的 `slots 5..7`，不改变 64 维格式）：

| 槽位 | 名称 | 定义 |
| --- | --- | --- |
| `5` | `group_size_norm` | `min(len(group) - 1, 3) / 3.0`；单按钮为 `0.0`，双按钮约 `0.333`，三按钮约 `0.667` |
| `6` | `rel_accent_vs_group` | `clip(accent_i - mean(accent_others), -1.0, 1.0)`；`accent` 综合蓝/绿/紫实色占比与浅底深黑 CTA 胶囊信号 |
| `7` | `rel_pos_in_group` | 水平组从左到右 `0.0 -> 1.0`，竖直组从上到下 `1.0 -> 0.0`，单按钮为 `0.5` |

聚组与零泄漏约束：
- 仅基于矩形按钮（排除 `<= 24x24` 关闭红点及无视觉盒对比度的裸文字链），按水平（`|dcy| <= 20, hgap <= 180`）或竖直（`|dcx| <= 40, vgap <= 75`）聚类，组规模 `>= 2`。
- 推理阶段按钮池严格来自第一级大类头的预测结果（`buttonGroupCoarseThr: -0.5`），零真值泄漏。
- 训练阶段对同组 `(正例按钮, 兄弟按钮)` 施加 Pairwise Hinge Margin Loss（`margin = 2.0`，v2 `lambda_grp = 0.6`、v3 `0.5`、v4/v5 `0.55`）。

Pass-1 / Pass-2 有界回溯 DAG（唯一策略表 `nn_hier_policy_v4_table.json`）：
- Pass 1（严格门控）：过滤调用方传入的 `failedBboxes`，仅保留 `coarseScore > coarseStrictThr[C]` 且 `coarseScore >= maxOtherCoarse - 1.0` 的候选进入第二级；最高分满足 `fineScore > fineStrictThr[F]` 则返回 `PASS1_HIT`。
- 触发条件：`PASS1_FINE_REJECTED`、`PASS1_COARSE_EMPTY` 或 `CALLER_ERROR_FEEDBACK`。
- Pass 2（最大 1 次有界回溯，无环）：回到第一级分数改用 `coarseRelaxThr[C]`（维持 `backtrackMutualExclusionMargin = 0.5`）；v4/v5 开启 `buttonPartnerBacktrack: true`（横向相邻按钮伙伴补入，`|dcy| <= 16, hgap <= 80, 0.6 <= hr <= 1.6, coarseButton > -2.5`）与 `requirePositiveBacktrack: true`（要求 `fineScore > fineBacktrackThr[F]` 且 `coarseScore + fineScore >= jointBacktrackMinSum`，v4 为 `0.5`、v5 为 `0.75`）。满足返回 `PASS2_BACKTRACK_RECOVERED`，否则返回 `REJECTED_ABSENT` 并附完整 `trace`。

### 3.3 Head 3：扩展基础控件头（`mac-ext-widgets-v1.nnbin`）

职责：识别四类高频扩展基础控件：`dropdown_select`、`toggle_checkbox`、`tab_item`、`menu_item`（复用冻结 `vit-pca-20d-v6.json`）。

精确 64 维槽位（来自 `playground/computer-use/lib/item2_pipeline.py` 的 `encode_ext_widget_64d`）：

| 槽位 | 维度 | 含义 |
| --- | --- | --- |
| `0..3` | 4 | 目标类别 one-hot：`[dropdown_select, toggle_checkbox, tab_item, menu_item]` |
| `4..7` | 4 | 控件特征：`[has_right_chevron, has_toggle_thumb, peers_n, in_popover]`（`peers_n = min(tab_peers, 6) / 6.0`） |
| `8..19` | 12 | 窗口归一化几何：`[rx, ry, rw, rh, rcx, rcy, aspect, area_r, d_left, d_right, d_top, d_bot]`（`aspect` 上限归一化 `/ 16.0`） |
| `20..27` | 8 | 局部外观统计：`[mean_g, mean_sat, accent, edge, left_l - right_l, contrast, p10, p90]` |
| `28..35` | 8 | 邻域与尺寸形态：`[h_peers/5, v_peers/5, is_small_sq, is_pill_tog, is_menu_w, is_right_side, is_top_half, is_left_col]` |
| `36..43` | 8 | OCR 与快捷键线索：`[is_empty, len/24, has_modifier_key, has_ellipsis, has_checkmark_short, is_short_1_8, has_digit, is_right_with_text]` |
| `44..63` | 20 | 方形补边 `dinov2-small` 20 维 PCA 投影（冻结 `vit-pca-20d-v6.json`） |

### 3.4 Head 4：显式控件状态头（`mac-widget-state-v1.nnbin`）

职责：对已定位控件输出四项显式状态概率判定：`focused`、`disabled`、`selected`、`checked`，并按 `nn_item2_policy_table.json` 的 `derivedStates` 派生 `enabled = not disabled`、`unfocused = not focused`、`unselected = not selected`、`unchecked = not checked`（复用冻结 `vit-pca-20d-v6.json`）。

精确 64 维槽位（来自 `playground/computer-use/lib/item2_pipeline.py` 的 `encode_widget_state_64d`）：

| 槽位 | 维度 | 含义 |
| --- | --- | --- |
| `0..3` | 4 | 目标状态 one-hot：`[focused, disabled, selected, checked]` |
| `4..7` | 4 | 核心状态信号：`[focus_sig, contrast, in_minus_peer_l + in_minus_peer_a * 2.0, chk_on]` |
| `8..19` | 12 | 窗口归一化几何：`[rx, ry, rw, rh, rcx, rcy, aspect, area_r, d_left, d_right, d_top, d_bot]`（`aspect` 上限归一化 `/ 16.0`） |
| `20..27` | 8 | 亮度与边缘分布：`[p10, p50, p90, mean_sat, accent, edge, left_l, right_l]` |
| `28..35` | 8 | 背景/同类对照与尺寸：`[mean_g - ring_l, mean_sat - ring_s, in_minus_peer_l, in_minus_peer_a, in_minus_peer_c, has_peers, is_compact_12_56, is_wide_row]` |
| `36..43` | 8 | 文本与状态外观线索：`[is_empty, len/24, p10>=0.48(浅灰禁用), p10<=0.25(深色启用), accent>=0.30且宽>=20, 亮白激活标签, 灰底侧栏选中行, in_popover]` |
| `44..63` | 20 | 方形补边 `dinov2-small` 20 维 PCA 投影（冻结 `vit-pca-20d-v6.json`） |

### 3.5 与 L2 四语义头（`H_R / H_D / H_E / H_A`）的职责边界与三阶段路线

本文的四个头属于 L1/Stage 1 纯 GUI 感知层，与 [L2 四语义头实验合同](l2-four-head-experiment.md) 的语义推理四头职责正交、互不替代：

| 层次 | 模型/模块 | 输入与职责 | 输出 |
| --- | --- | --- | --- |
| Stage 1 纯 GUI 感知（本文） | Head 1（大类）、Head 2（细类+按钮组）、Head 3（扩展控件）、Head 4（显式状态）+ `gui_layout.py` | 屏幕像素 + OCR + DINOv2 PCA，零 AX | 窗口/区域框、控件角色 bbox、显式状态 JSON |
| Stage 2 通用数据提取（下一步） | 结构化表格/列表/键值/正文提取（待收口本文第 6 节缺口后启动） | Stage 1 感知区域、控件框与状态 + OCR 行 | 带来源与覆盖范围的结构化数据记录 |
| Stage 3 动作 JSON 规划 | `nn_gui_ops.py` / 后续接入 L2 四头 | 目标意图 + Stage 1/2 观测事实 | 有界动作原语 JSON（`mouse.click` / `mouse.move` / `mouse.scroll` / `key.tap` / `key.combo` / `text.input`） |
| L2 语义推理四头（独立合同） | `H_R`（对象关系）、`H_D`（目标分解）、`H_E`（状态评价）、`H_A`（当前选择） | 已测对象/属性/证据 + 根 Goal 与反馈 | 关系真值、合法分解、条件满足态、单步子目标/技能选择 |

边界原则：Stage 1 感知分数是未校准支持度（`calibrated: false`），不得直接充当 `H_E` 的满足度或概率；Stage 1 不负责跨步目标分解、授权判定或物理鼠标/键盘执行。

## 4. 四条训练轨配方、分区隔离与实测指标

全部实验严格遵守分区隔离：PCA 仅在当轨训练集拟合，阈值仅在独立验证集校准（除非验证集该类无正例，报告中显式标记 `train_item2_fallback_no_val_pos`），盲测集绝不参与训练、难例挖掘（HNM）或阈值校准。

### 4.1 Track 1：扁平模型（Flat v1–v3）

| 版本 | 权重与 PCA | 数据分区 | 训练配方与损失 | 阈值校准集 | 实测指标（Rust `dist/bin/nn-infer`） |
| --- | --- | --- | --- | --- | --- |
| Stage 1 (v1) | `mac-base-stage1.nnbin` + `vit-pca-20d.json` | `stage1_train` 16 帧、`stage1_holdout` 7 帧、`wechat_holdout` 6 帧 | 加权 BCE（`pos_weight_cap=12.0`）+ 排序 hinge（`margin=1.2, rank_weight=0.35`），360 epochs，`lr=0.012, l2=1e-4` | 零阈值基线 | `stage1_holdout` 17/18（rec 17/18, negReject 1747/1782）；7 个未见原生应用 8/16 thrTop1（absentFP 7/40）；微信零样本 12/27 |
| Stage 2 WeChat (v1) | `mac-base-stage2-wechat.nnbin` + `vit-pca-20d.json` | 在 Stage 1 上增量 `stage2_wechat_train` 4 帧 | 180 epochs，`lr=0.004, l2=1e-4` | 零阈值基线 | `wechat_holdout` 27/27（negReject 1174/1176）；原生回归 17/18；7 个未见原生应用 8/16（absentFP 10/40） |
| Universal v2 & WeChat v2 | `mac-base-universal-v2.nnbin`、`mac-base-wechat-v2.nnbin` + `vit-pca-20d-v2.json` | `universal_train` 22、`universal_val` 7、`unseen_blind_v2` 6、`wechat_train` 4、`wechat_holdout` 6 | `search_box` 水平镜像增强 + 2 轮 Adam（120 epochs `lr=0.008` -> HNM 2 条 `score>-1.0, w=3.5` -> 45 epochs `lr=0.003`）；微信分支做 MAP 锚定（90 epochs, `anchor_lambda=0.015`） | `universal_val` 7 帧（`list_item=2.0`，其余 `0.5`） | `blind_v2` 从 6/11 (FP 9/37) 提升至 raw 8/11、thr 6/11 (FP 6/37)；宿主 9 帧 raw 19/21、thr 15/21 (FP 3/51)；`wechat_v2` 盲测 25/27 (FP 2/21) |
| Universal v3 | `mac-base-universal-v3.nnbin` + `vit-pca-20d-v3.json` | `universal_train_v3` 27、`universal_val_v3` 8、`blind_holdout_native_v2` 6、`blind_holdout_host_apps_v3` 9 | `search_box` 镜像 + 2 轮 Adam（130 epochs -> HNM 3 条 -> 50 epochs `lr=0.003`） | `universal_val_v3` 8 帧（`text_input=1.0`，其余 `0.5`） | `blind_host_apps_v3`：20/23（FP 1/49）；`blind_native_v2`：raw 10/11、thr 8/11（FP 2/37）；`wechat_holdout`：25/27（FP 2/21） |

Track 1 Rust 与 Python 数值一致性最大绝对误差：`1.78e-14` ~ `2.84e-14`（远小于 `< 1e-5` 要求）。

### 4.2 Track 2：分层模型与有界回溯（Hierarchical v1–v5）

四阶段训练课程：Phase 1 大类预训练（含跨大类互斥负例、`_negatives` 与一轮 HNM） -> Phase 2 类内细分（`other_button` 作为全部特定按钮细类的负例） -> Phase 3 错误归因回流（在训练集上串联 Pass 1->2 按首次偏离归因至 `coarse_miss/fp` 或 `fine_confusion` 做一轮有界微调） -> Phase 4 仅在验证集校准双阈值（严格/放宽）。

各版本训练规模与配方演进（全部保持 `calibrated: false`、`candidateAdoption: not_applied`）：

| 版本 | PCA 与策略表 | train / val 帧数 | 按钮组 / margin 对数 | 关键变化 | Rust 一致性最大误差 |
| --- | --- | --- | --- | --- | --- |
| v1 | `vit-pca-20d-v3.json`、`nn_hier_policy_table.json` | 27 / 8 (`val_v3`) | 无（未启用 `slots 5..7`） | 首次三模型拆解 + Pass-1/Pass-2 有界回溯 | `4.26e-14` |
| v2 | `vit-pca-20d-v4.json`、`nn_hier_policy_v2_table.json` | 33 / 8 (`val_v3`) | 16 / 160 | 引入 `slots 5..7` 按钮组关联特征 + margin loss（`margin=2.0, lambda_grp=0.6`） | `2.13e-14` |
| v3 | `vit-pca-20d-v5.json`、`nn_hier_policy_v3_table.json` | 44 / 10 (`val_v4`) | 21 / 191 | Cosine 退火（200 epochs）+ 多 seed 选优（coarse=101, in=303, btn=101），`lambda_grp=0.5` | `2.84e-14` |
| v4（默认服务引擎） | `vit-pca-20d-v6.json`、`nn_hier_policy_v4_table.json` | 50 / 12 (`val_v5`) | 26 / 199 | 5 seeds 选优（coarse=101, in=202, btn=404），220 epochs，`lambda_grp=0.55` + `buttonPartnerBacktrack` + `jointBacktrackMinSum=0.5` | `2.84e-14` |
| v5 | `vit-pca-20d-v7.json`、`nn_hier_policy_v5_table.json` | 58 / 12 (`val_v5`) | 31 / 300 | 增加原生补充帧 `universal_train_v7`（8 帧），5 seeds 选优（coarse=303, in=101, btn=202），`jointBacktrackMinSum=0.75` | `2.49e-14` |

在两套完全零泄漏盲测集（`blind_holdout_host_apps_v3` 9 帧 23 正例 49 缺席；`blind_holdout_native_v2` 6 帧 11 正例 37 缺席）上的 6 路统一对照（数据源：`hierarchical-v5-eval-report.json`）：

| 模型 | 历史局部 GT：host | 历史局部 GT：native | 历史局部 GT：合计（FP） | 全量可见列表 GT：host | 全量可见列表 GT：合计（FP） | 回溯恢复量 |
| --- | --- | --- | --- | --- | --- | --- |
| `flat_v3` | 20/23 (FP 1/49) | 8/11 (FP 2/37) | 28/34 (82.35%, FP 3/86) | 22/23 (FP 1/49) | 30/34 (88.24%, FP 3/86) | — |
| `hier_v1` | 21/23 (FP 0/49) | 7/11 (FP 0/37) | 28/34 (82.35%, FP 0/86) | 22/23 (FP 0/49) | 29/34 (85.29%, FP 0/86) | 1 |
| `hier_v2` | 16/23 (FP 1/49) | 8/11 (FP 1/37) | 24/34 (70.59%, FP 2/86) | 19/23 (FP 1/49) | 27/34 (79.41%, FP 2/86) | 2 |
| `hier_v3` | 19/23 (FP 5/49) | 9/11 (FP 1/37) | 28/34 (82.35%, FP 6/86) | 22/23 (FP 5/49) | 31/34 (91.18%, FP 6/86) | 5 |
| `hier_v4`（服务默认） | 18/23 (FP 0/49) | 7/11 (FP 0/37) | 25/34 (73.53%, FP 0/86) | 22/23 (FP 0/49) | 29/34 (85.29%, FP 0/86) | 0 |
| `hier_v5` | 19/23 (FP 0/49) | 8/11 (FP 3/37) | 27/34 (79.41%, FP 3/86) | 21/23 (FP 0/49) | 29/34 (85.29%, FP 3/86) | 0 |

注：`hier_v4` 在服务默认路由中选用，因其在全量可见列表 GT 上实现 `host 22/23` 且两套盲测集均为 `0/86` 缺席误报；`hier_v1..v5` 的 `runtimeBacktrackTest`（`case1_network_list_item_fallback`、`case2_qq_close_exhausted`）全部通过。

### 4.3 Track 3：纯 GUI 多窗与区域布局（`gui_layout.py`）

规则唯一声明于 `playground/computer-use/tables/nn_layout_table.json`，通过激活/非激活红黄绿交通灯检测、窗口边框梯度扩展、亮色/强调色模态弹层检测以及 `toolbar` / `sidebar` / `main_content` / `modal_sheet` / `scroll_area` 切分，纯视觉执行，零 AX。

7 帧多窗/模态综合评测实测（数据源：`layout-eval-report.json`）：
- `windowRecall`: `14/15`（93.33%）
- `meanWinFrameIoU`: `0.877`
- `activeAccuracy`: `14/14`
- `occlusionAccuracy`: `14/14`
- `regionRecall`: `16/16`（100%）
- `meanMsPerFrame`: `55.7 ms`

唯一未匹配窗口为 `wechat_multi_msg_01` 中被大面积遮挡的后台 `Terminal`（预测框宽度外扩导致 IoU 0.169）。

### 4.4 Track 4：扩展基础控件与显式状态（Item 2）

数据分区（严格零重叠，声明于 `nn_item2_policy_table.json`）：
- `train_item2`（7 帧）：`ss_appearance`、`ss_sound`、`safari_multitab`、`safari_menu`、`textedit_format`、`iterm_multitab`、`ss_accessibility`
- `val_item2`（2 帧）：`finder_main`、`textedit_menu`
- `blind_item2`（4 帧）：`ss_controlcenter`、`ss_bluetooth`、`finder_menu`、`iterm_find`

训练配方（`train_item2_widgets_and_states.py`，复用冻结 `vit-pca-20d-v6.json`）：
- Head 3 `mac-ext-widgets-v1.nnbin`：两轮 Adam（Round 1 `epochs=180, lr=0.012, wd=2e-3, pos_weight=2.2` -> `train_item2` HNM 挖掘难负例 -> Round 2 `epochs=180, lr=0.010, wd=2e-3, pos_weight=2.0`）。
- Head 4 `mac-widget-state-v1.nnbin`：Adam（`epochs=220, lr=0.012, wd=2e-3, pos_weight=1.35`）。

`blind_item2` 盲测指标与阈值校准来源（数据源：`item2-eval-report.json`）：

Head 3 扩展基础控件（Rust 一致性最大误差 `5.33e-15`）：

| 类别 | 校准来源 | 阈值 | GT 命中 | predPos (TP/FP) | 缺席误报帧 |
| --- | --- | --- | --- | --- | --- |
| `dropdown_select` | `train_item2_fallback_no_val_pos` | `0.0` | 4/4 | 5 (5/0) | 0/3 |
| `toggle_checkbox` | `train_item2_fallback_no_val_pos` | `0.0` | 2/8 | 2 (2/0) | 0/2 |
| `tab_item` | `val_item2` (pos=4, neg=62) | `-0.25` | 3/3 | 4 (3/1) | 1/3 |
| `menu_item` | `val_item2` (pos=26, neg=40) | `-0.25` | 6/19 | 9 (6/3) | 1/3 |
| 合计 | — | — | 15/34 | 20 (16/4) | 2/11 |

Head 4 显式控件状态（Rust 一致性最大误差 `5.33e-15`）：

| 状态 | 校准来源 | 阈值 | TP / TN / FP / FN | Accuracy | Precision | Recall | F1 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `focused` | `train_item2_fallback_no_val_pos` | `-0.02` | 1 / 34 / 0 / 0 | 1.0000 | 1.0000 | 1.0000 | 1.0000 |
| `disabled` | `val_item2` (pos=7, neg=23) | `-0.94` | 3 / 33 / 3 / 0 | 0.9231 | 0.5000 | 1.0000 | 0.6667 |
| `selected` | `val_item2` (pos=3, neg=6) | `0.74` | 1 / 4 / 0 / 2 | 0.7143 | 1.0000 | 0.3333 | 0.5000 |
| `checked` | `train_item2_fallback_no_val_pos` | `-0.02` | 3 / 23 / 0 / 1 | 0.9630 | 1.0000 | 0.7500 | 0.8571 |

### 4.5 只读服务与端到端验证回执

- Item 1 服务验证（`service_e2e/item1-service-verification.json`）：`T1_autoMultiWindowAndRegions`、`T2_dualEngineRouting`（含 `hierarchical-v4` 与 `flat-wechat-v2`）、`T3_failedBboxesBacktrack` 全部通过；`overallPassed: true`、`portClosedCleanly: true`、`readOnlyNoActuation: true`。
- Item 1 + Item 2 端到端验证（`service_e2e/item1-item2-e2e-verification.json`）：`E1_autoLayoutAndDualHeads`、`E2_liveVmFrame`、`E3_item2BlindPlanAndState`（含 `dropdownAfterExclude` 排除重选）、`E4_hierBacktrackAndWechatOverride` 全部通过；`overallPassed: true`、`portClosedCleanly: true`、`readOnlyNoActuation: true`。

## 5. 一键复现与验证指南

所有脚本通过 `playground/computer-use/lib/paths.py` 解析路径，默认读写仓库相对目录；在仓库根目录 `/Volumes/extension/code/NNAnything` 下执行。

可选环境变量覆盖：
- `NN_CU_SAMPLES_ROOT`：覆盖样本根目录（默认 `training/samples/computer-use`）。
- `NN_CU_WEIGHTS_ROOT`：覆盖权重根目录（默认 `training/weights/computer-use`）。
- `NN_CU_RESULTS_ROOT`：覆盖报告根目录（默认 `training/results/computer-use`）。
- `NN_CU_HOST_IP`：覆盖远端截屏宿主地址（默认 `192.168.64.1`）。
- `TERMINAL_MAC_HOME`：覆盖虚拟机工具目录（默认 `/Volumes/extension/terminal-mac`）。

一键离线复现与核验：

```sh
python3 playground/computer-use/training/verify/reproduce_all.py
```

`reproduce_all.py` 依次核验：清单存在性与 train/val/blind 零重叠（含 `item2_manifest.json`、`item2_v2_manifest.json`、`slider_gt_manifest.json`、`slider_tasks_catalog.json` 与 `copy_icon_gt_manifest.json`）、全量 26 个 `.nnbin` 的 `dist/bin/nn-infer --info` 元数据（`64/64/1`、`calibrated=false`、`candidateAdoption=not_applied`）、Track 3 布局基线（`windowRecall >= 14/15`、`meanWinFrameIoU >= 0.85`）、候选提议召回率、只读服务自测（S1–S4）、Item 1 + Item 2 离线端到端回归（E1–E4）、Stage 2 通用数据提取离线回归（A1–A6）、Track 6 标准 UI 滑块离线回归（SL1–SL5），以及 Track 7 跨 App 复制-引用-发送离线回归（R1–R4）。

Track 6 标准 UI 滑块单头 `mac-slider-v1.nnbin` 的设计与实测回执见 [computer-use-slider-design.md](computer-use-slider-design.md)；Track 7 跨 App 复制-加前缀-发送闭环见 [computer-use-cross-app-relay.md](computer-use-cross-app-relay.md)。

各轨独立命令：

```sh
# 检查全量候选提议召回（Track 1 / 2）
python3 playground/computer-use/lib/gui_pipeline.py

# Track 3 多窗与区域布局评测
python3 playground/computer-use/training/track3_layout/eval_layout.py

# Track 4 扩展控件候选召回检查（仅 train_item2 + val_item2）
python3 playground/computer-use/lib/item2_pipeline.py

# Track 4 训练与盲测评估（需本地样本与缓存就绪）
python3 playground/computer-use/training/track4_item2_widgets_states/train_item2_widgets_and_states.py

# Track 2 分层 v4 训练与评估（需本地样本与缓存就绪）
python3 playground/computer-use/training/track2_hierarchical/train_hierarchical_v4.py

# 只读感知服务自测与 E2E 验证
python3 playground/computer-use/lib/nn_gui_service.py --run-self-test
python3 playground/computer-use/training/verify/verify_service_item1_and_item2.py --offline
```

如需验证真实虚拟机实时截屏帧，将最后一条命令的 `--offline` 替换为 `--live`。

## 6. 范围边界、模块化单头重训与 item2-v2 缺口收口

### 6.1 浏览器与桌面分工边界

- 浏览器网页控件保持走 DOM 与 [nn-browser](skills/nn-browser/SKILL.md)，不将纯 GUI 像素分类器扩展到任意网页按钮。
- macOS 桌面应用走纯 GUI 四头感知管线。常用桌面软件数量有限、特征稳定，遇到新应用或未知样式时，只需补充样本并按受影响的单个 64 维头执行局部重训，无需全量重训整条链路。

### 6.2 模块化单头局部重训（`update_head.py`）

冻结 `dinov2-small` 与 `vit-pca-20d-v6.json` 并复用 `training/samples/computer-use/caches/vit_cache.json`。新增样本仅对未缓存切片提取一次 ViT 向量，随后由 [update_head.py](../playground/computer-use/training/update_head.py) 单独更新目标 `.nnbin` 头：

- `full_head`：仅从随机 He 初始化重训该目标头。
- `warm_anchor`：从上一版本同头权重热启动，并加入 MAP 锚定正则 `BCE + anchor_lambda * ||W - W_prev||^2`（`anchor_lambda = 0.04`）。
- 其余头（Head 1 `mac-coarse-v4.nnbin`、Head 2 `mac-fine-input-v4.nnbin` / `mac-fine-button-v4.nnbin`、微信 `mac-base-wechat-v2.nnbin`）权重保持零改动，耗费 `0 ms`。

### 6.3 item2-v2 缺口收口实测（未改动 `blind_item2`）

补充 9 帧原生缺口样本（`raw/track4_item2_v2_extra/`，不含重复帧）构建 `item2_v2_manifest.json`（22 帧：`train_item2_v2` 13 帧、`val_item2_v2` 5 帧、`blind_item2` 4 帧不变，零重叠）。新增 ViT 调用 665 次（缓存命中 594 次，耗时 `35.16 s`）。

提议器在 `train_item2_v2` 达 `103/108`（95.4%），在 `val_item2_v2` 达 `53/54`（98.1%）。后续同步收紧 `_detect_menu_popover` 的垂直卡片边框连续性与安静内边距约束（`col_cov >= 0.72`），并将弹层内同 `y` 行 OCR 词合并为单行 `menu_item`，5 张菜单帧的弹层边界全部紧贴真实菜单卡片（`safari_menu` `[219, 29, 280, 587]`、`textedit_menu` `[157, 29, 223, 543]`、`finder_menu` `[166, 29, 212, 551]`、`iterm_session_menu` `[154, 29, 274, 611]`、`finder_go_menu` `[224, 29, 218, 594]`），训练/验证召回保持不变。

按 `val_item2_v2` 平均 F1 自动选型（数据源：`training/results/computer-use/track4_item2/item2-v2-eval-report.json`）：

- Head 3 `mac-ext-widgets-v2.nnbin`：选用 `warm_anchor`（训练耗时 `779.3 ms`，`valMeanF1 = 0.6214`，对比 `full_head` `520.2 ms` / `0.6149`），Rust 一致性最大误差 `3.55e-15`。
- Head 4 `mac-widget-state-v2.nnbin`：选用 `full_head`（训练耗时 `75.0 ms`，`valMeanF1 = 0.9630`，对比 `warm_anchor` `76.7 ms` / `0.9091`），Rust 一致性最大误差 `3.55e-15`。说明：在 `blind_item2` 上，`warm_anchor` 的 `selected` 为 `3/3`（F1 `1.0000`），但选型严格遵循独立验证集 `valMeanF1`，不按盲测集反选。

`blind_item2`（4 帧未变动）v1 与 v2 对比：

| 指标 | v1 | v2 | 变化 |
| --- | --- | --- | --- |
| Head 3 总 GT 命中 | 15/34 | 29/34 | +14（85.3%） |
| `dropdown_select` | 4/4（FP 0） | 4/4（FP 0） | 保持 |
| `toggle_checkbox` | 2/8（FP 0） | 8/8（FP 5） | 方形复选框与胶囊开关全命中 |
| `tab_item` | 3/3（FP 1） | 3/3（FP 1） | 保持 |
| `menu_item` | 6/19（FP 3） | 14/19（FP 4） | +8 |
| Head 4 `focused` F1 | 1.0000 | 1.0000 | 保持（35/35） |
| Head 4 `disabled` F1 | 0.6667 | 1.0000 | 39/39（误报清零） |
| Head 4 `checked` F1 | 0.8571 | 0.8571 | 保持（26/27） |
| Head 4 `selected` F1 | 0.5000 | 0.5000 | 灰底侧栏仍保守（Prec 1.0000, Rec 0.3333） |

服务已通过 `playground/computer-use/tables/nn_item2_policy_v2_table.json` 与 `nn_gui_service_table.json` 的 `item2Routing` 切换至 `v2`，所有 `v1` 权重完整保留。全部 24 个 `.nnbin` 保持 `64/64/1`、`calibrated: false`、`candidateAdoption: not_applied`。

## 7. Stage 2 通用纯 GUI 数据提取（`gui_extractor.py` + `POST /v1/extract`）

Stage 2 在 Stage 1 四头感知与布局输出基础上执行纯只读结构化数据提取（零 AX 属性、零物理操作）。规则表位于 `playground/computer-use/tables/nn_extract_table.json`，实现位于 [gui_extractor.py](../playground/computer-use/lib/gui_extractor.py)，服务入口为 `POST /v1/extract`（并在后台轮询中触发 `DATA_CHANGED` 事件）。

输出 JSON 模式（`schemaVersion: nn-gui-extract.v1`）：

- 顶层元数据：`windowFrame`、`regions`、`coverage`（`viewportOnly`、`hasScrollbar`、`scrollableRegions`、`lineCount`、`widgetCount`、`redacted`）。
- 结构化数据：`tabs`、`menuOptions`（含 `shortcut`、`enabled`、`disabled`、`checked`、`hasSubmenu`）、`sidebarItems`、`forms`（键值配对并按 `valueDedupIoU: 0.40` 去重重叠值框）、`tables`（列对齐表头识别与选中行检测）、`textBlocks`（按语义区域按阅读序分行）。
- 增量感知：`fingerprint`（24 位 SHA-256）与 `diff`（`hasChanges`、`addedLines`、`removedLines`、`changedFormKeys`、`isInitial`）。

声明式关键策略：

- 同行标签页互斥选择（`tabs.relativePeerSelection`）：当同一水平行内 `>= 2` 个标签均未超过绝对阈值，但最高神经 `selected` logit `>= 0.25` 且领先次高 `>= 0.75` 时，标记最高分标签为 `selected=true`（仅消费 Rust `mac-widget-state-v2` logit，不加像素规则）。
- 隐私脱敏（`privacyPolicy`）：仅在当前活跃聊天右侧表头带（`cx > wx + 0.30 * ww` 且 `cy < wy + 68`）命中白名单（文件传输助手/文件助手）时放行读取；未命中时 `coverage.redacted = true`，全部 `textBlocks`、`sidebarItems` 与表单标签/非开关值输出 `[redacted]`，防止左侧会话栏条目绕过脱敏。

6 类原型端到端评测（`python3 playground/computer-use/training/track5_data_extract/eval_data_extract.py --live`，报告 `training/results/computer-use/track5_data_extract/stage2-extract-eval-report.json`）：

| 检查项 | 覆盖对象 | 结果 | 关键回执 |
| --- | --- | --- | --- |
| `A1_keyValueFormsAndTabs` | `ss_sound` + 盲测 `ss_controlcenter` | PASS | `ss_sound` 6 项去重表单与 2 标签；`ss_controlcenter` 16 项表单 |
| `A2_multiColTableAndSidebar` | `finder_main` | PASS | 4 列表头、18 行、选中行与 12 侧栏项 |
| `A3_nativeMenuOptions` | 盲测 `finder_menu` | PASS | 15 个合并行菜单项，准确识别 2 个禁用项 |
| `A4_tabsConsoleAndDiff` | `iterm_multitab` -> 盲测 `iterm_find` | PASS | 3 标签且准确标出第 3 个活跃标签，`diff.hasChanges=true` |
| `A5_modalDialog` | `modal_alert_over_finder` | PASS | 自动定位弹窗区域与操作按钮文字 |
| `A6_privacyRedaction` | 助手会话与非白名单群聊 | PASS | 助手 `redacted=false`；非白名单群聊 `redacted=true` 且正文/侧栏全脱敏 |
| `liveVmExtraction` | 实时虚拟机截屏帧 | PASS | 自动定位窗口与 3 语义区域，35 行，零操作 |

全过程 `portClosedCleanly: true`、`readOnlyNoActuation: true`。
