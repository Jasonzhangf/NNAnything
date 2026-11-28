# B-R 负 `tabindex` 聚焦保留修复与统一 64 维两层 MLP 训练设计

日期：2026-11-27
状态：可执行设计（待 `GCM-BR-1` 诊断数值回填后即可派发 `GCM-BR-2` 执行）
前置依据：[inference-training-ontology.md](inference-training-ontology.md)、[unified-forward.ts](../lib/training/unified-forward.ts)、[group-loss.ts](../lib/training/group-loss.ts)、[basic-kinds.ts](../lib/filters/basic-kinds.ts)、[b-a1-route-encoder.ts](../lib/training/b-a1-route-encoder.ts)。

## 1. 已知失败事实与诊断边界

- 基线实验（`/Volumes/Intel/playground/nnanything-runs/b-r-browser-fit-evaluation-henry-20261107/report.md`）已由 Alice 独立审计确认：
  - `control-final`（261 train）保留旧能力，但仍将反例 `actual-focus-native:actual-focus-candidate-112` 误判为 `judged:ignore`（score `0.895949`）；
  - `treatment-final`（291 train）将反例 112 改为 `unknown:other`，但导致旧 DOM 分类与 `ignore` 保留退化（`family-a` 18→13，`original` 274→273）；
  - 两组均未通过四项放行门。
- **第一偏差诊断结论**（依据 [attribution-evidence.md](file:///Volumes/Intel/playground/nnanything-runs/b-r-browser-fit-evaluation-henry-20261107/attribution-evidence.md)）：
  - `control` 上反例 112 的 `container=[0.459877, 0.459877]`、`ignore=[0.895949, 0.895949]`，判 `judged:ignore`；
  - `treatment` 为抑制 `ignore` 将其压至 `[0.644952, 0.645788]`、将 `container` 抬至 `[0.598780, 0.601554]`（间隔 `< 0.15` 变 `unknown:other`），同时因线性模型无交叉项/容量不足，拖累了共享 `neutral_single_element_wrapper` / `neutral_single_positive_wrapper` 的 `family-a` S3 `ignore` 样本（18→13）与 `original`（274→273）；
  - 且反例 112 的 `explicit_negative_tabindex` 为 `null`（缺测），`neutral_actual_focus=1`、`neutral_focusable_control=0`。
  - 本设计直接采用用户已裁定的统一 64 维两层 MLP 架构（`lib/training/b-r-unified-training.ts`），用非线性隐层与独立缺测 mask 消除线性特征干扰。

## 2. 统一 64 维两层 MLP 编码合同（`nnanything.browser.b-r-basic-kind.encoder.v1`）

- **模型结构**：`UnifiedModelPackage`（`schema: "nnanything.unified.model-package.v1"`，`route: { domain: "browser", decisionKind: "R" }`，`input: 64`，`hidden: [64, 64]`，`output: 1`，`activation: "relu"`，总参数 8385）。
- **多类别组评分**：每个 DOM 节点作为一个 `EncodedGroup`（`group-loss.ts`），包含 13 个 `EncodedCandidate`（对应 13 个 `BasicKindLabel`：`button`, `input`, `select`, `image`, `video`, `audio`, `link`, `text`, `container`, `list`, `listitem`, `ignore`, `other`），`optionSemantics: "judge=<label>"`，`candidateKind: "relation"`。
- **64 槽位分配（缺测保持独立 mask，绝不把 `null` 补为 `false` 或 `absent`）**：
  - `0..12`：候选类别 one-hot（`option.button` .. `option.other`）
  - `13..26`：基础 DOM/角色/文本/外观特征（`tag.buttonOrSummary`, `tag.inputOrTextarea`, `tag.select`, `role.interactive`, `role.structuralOrSearch`, `role.presentationOrNone`, `hrefPresent`, `contentEditable`, `disabled`, `hidden`, `directTextPresent`, `nonFormatDirectTextPresent`, `descendantTextPresent`, `hasAppearance`）
  - `27..31`（与 `b-a1-route-encoder.ts` 槽位对齐）：
    - `27`: `explicitTabIndex.negative`
    - `28`: `explicitTabIndex.nonnegative`
    - `29`: `explicitTabIndex.absent`
    - `30`: `explicitTabIndex.invalid`
    - `31`: `tabIndexFocus`
  - `32..43`：焦点与结构特征（`activeElementFocus`, `pointerCursor`, `parentPointerCursor`, `ownLabelPresent`, `childElementCount.{zero,one,many}`, `singleChildSameRect`, `withinControlAncestor`, `inSvgAncestor`, `svgOrGraphicDescendant`, `inVerifiedListOrDirectListChild`）
  - `44..49`：6 个独立缺测 mask（`missing.explicitTabIndexKind`, `missing.tabIndexFocus`, `missing.activeElementFocus`, `missing.pointerOrLabel`, `missing.textOrAppearance`, `missing.structureOrRole`）
  - `50..55`：`inputType` 与媒体/SVG 细分（`inputType.buttonLike`, `inputType.choiceLike`, `tag.video`, `tag.audio`, `tag.svg`, `singleChildTagIsImgOrSvg`）
  - `56..63`：控制与细粒度标签位（`56`: `candidateKindIsRelation=1`, `57`: `optionSemanticsIsJudge=1`, `58`: `tag.anchor`, `59`: `tag.list`, `60`: `tag.listitem`, `61`: `tag.image`, `62`: `tag.neutralContainer`, `63`: `tag.headingOrText`）

## 3. 训练集、重放与验证分区

1. **`TRAIN`（参与梯度）**：
   - 旧 DOM 黄金样本全量重放（`/Volumes/Intel/playground/nnanything-runs/b-r-browser-fit-evaluation-henry-20261107/treatment-final` 所用 `train` 集 + `baseline-gold.json` 对应旧黄金训练行，缺测 `explicitTabIndexKind` 走 `missing.explicitTabIndexKind=1`）；
   - 负 `tabindex` 正反对照（脚本可聚焦控件、纯装饰不可聚焦容器、保留 `tabindex="-1"` 的结构容器）。
2. **`DEV`（仅选参/诊断，严禁入梯度）**：
   - 原 `dev` 30 行 + 反例 `actual-focus-native:actual-focus-candidate-112`（作为已知回归检查项，不单独针对 112 过拟合）。
3. **`VERIFICATION`（独立未见）**：
   - 仅在 `TRAIN` + `DEV` 全部四项门禁通过后，由独立验证入口解封评价。

## 4. 固定训练配方与放行门槛（供 `GCM-BR-2` 直接执行）

- **损失与优化器**：`group-loss.ts` 的 `fullBatchEpochStep`（`logZ_all - logZ_allowed`），`lr: 0.12`，`maxEpochs: 1000`，`seed: 20261104`，`xavier_uniform`。
- **判定规则（推理后置）**：对 13 个类别分别计算 `forwardUnified` 分数及 softmax 概率/间隔；若最高分类别置信度或间隔不足，输出 `unknown`，**禁止**将 `unknown` 充当正确类别。
- **候选状态**：保存为独立文件 `/Volumes/extension/playground/nnanything-runs/browser-training-20261127/gcm-br-2/br-unified-candidate.package.json`，保持 `calibrated=false`、`candidateAdoption=not_applied`，必须完成新进程回载校验。
- **四项放行门（缺一不可）**：
  1. 反例 `actual-focus-native:actual-focus-candidate-112` 及同类负 `tabindex` 可聚焦/可读元素不再误判为 `ignore`（目标为 `container`）。
  2. 旧 DOM 黄金分类（`original 419` / `baseline-gold`）与原有 `ignore` 保留 **0 退化**。
  3. `family-a` 与 `DEV` 集全部 gold 通过，无 `unknown` 冒充通过。
  4. 遮挡/未知样本保持 `unknown` 或按遮挡排除证据处理，不强制转 `other` 或 `ignore`。
