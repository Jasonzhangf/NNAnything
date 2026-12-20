# Computer Use 感知权重与 PCA 注册表

本目录存放所有纯 GUI Stage 1 感知候选权重（`.nnbin`）、ViT PCA 投影矩阵与阈值配置。依据 `.gitignore` 规则，仅本 `README.md` 纳入 Git 跟踪，其余二进制与 JSON 文件保持本地忽略。

全部 26 个 `.nnbin` 模型已通过 `dist/bin/nn-infer --info <path>` 核验：

- `formatVersion`: `1`（`NNBIN001`）
- 结构维度：`inputDim=64`、`hiddenDim=64`、`outputDim=1`
- 编码器版本：`gui-64d-v1-sqvit20`
- 校准与采用状态：`calibrated=false`、`candidateAdoption=not_applied`（全部保持未校准候选，未正式接入主线）

## `.nnbin` 权重清单（共 26 个）

| 相对路径 | 字节数 | 维度 | `modelId` | `version` | `calibrated` | `candidateAdoption` |
| --- | ---: | --- | --- | --- | --- | --- |
| `track1_flat/mac-base-stage1.nnbin` | 67306 | 64x64x1 | `mac-base-elements-stage1` | `0.1.0-stage1-native` | `false` | `not_applied` |
| `track1_flat/mac-base-stage2-wechat.nnbin` | 67313 | 64x64x1 | `mac-base-elements-stage2-wechat` | `0.2.0-stage2-wechat` | `false` | `not_applied` |
| `track1_flat/mac-base-universal-v2.nnbin` | 67302 | 64x64x1 | `mac-base-universal-v2` | `0.3.0-universal-v2` | `false` | `not_applied` |
| `track1_flat/mac-base-universal-v3.nnbin` | 67302 | 64x64x1 | `mac-base-universal-v3` | `0.3.0-universal-v3` | `false` | `not_applied` |
| `track1_flat/mac-base-wechat-v2.nnbin` | 67296 | 64x64x1 | `mac-base-wechat-v2` | `0.3.0-wechat-v2` | `false` | `not_applied` |
| `track2_hierarchical/v1/mac-coarse-v1.nnbin` | 67296 | 64x64x1 | `mac-coarse-v1` | `0.3.0-hier-coarse-v1` | `false` | `not_applied` |
| `track2_hierarchical/v1/mac-fine-input-v1.nnbin` | 67304 | 64x64x1 | `mac-fine-input-v1` | `0.3.0-hier-fine-input-v1` | `false` | `not_applied` |
| `track2_hierarchical/v1/mac-fine-button-v1.nnbin` | 67306 | 64x64x1 | `mac-fine-button-v1` | `0.3.0-hier-fine-button-v1` | `false` | `not_applied` |
| `track2_hierarchical/v2/mac-coarse-v2.nnbin` | 67296 | 64x64x1 | `mac-coarse-v2` | `0.3.0-hier-coarse-v2` | `false` | `not_applied` |
| `track2_hierarchical/v2/mac-fine-input-v2.nnbin` | 67304 | 64x64x1 | `mac-fine-input-v2` | `0.3.0-hier-fine-input-v2` | `false` | `not_applied` |
| `track2_hierarchical/v2/mac-fine-button-v2.nnbin` | 67310 | 64x64x1 | `mac-fine-button-v2` | `0.3.0-hier-fine-button-v2-rel` | `false` | `not_applied` |
| `track2_hierarchical/v3/mac-coarse-v3.nnbin` | 67296 | 64x64x1 | `mac-coarse-v3` | `0.3.0-hier-coarse-v3` | `false` | `not_applied` |
| `track2_hierarchical/v3/mac-fine-input-v3.nnbin` | 67304 | 64x64x1 | `mac-fine-input-v3` | `0.3.0-hier-fine-input-v3` | `false` | `not_applied` |
| `track2_hierarchical/v3/mac-fine-button-v3.nnbin` | 67310 | 64x64x1 | `mac-fine-button-v3` | `0.3.0-hier-fine-button-v3-rel` | `false` | `not_applied` |
| `track2_hierarchical/v4/mac-coarse-v4.nnbin` | 67296 | 64x64x1 | `mac-coarse-v4` | `0.3.0-hier-coarse-v4` | `false` | `not_applied` |
| `track2_hierarchical/v4/mac-fine-input-v4.nnbin` | 67304 | 64x64x1 | `mac-fine-input-v4` | `0.3.0-hier-fine-input-v4` | `false` | `not_applied` |
| `track2_hierarchical/v4/mac-fine-button-v4.nnbin` | 67310 | 64x64x1 | `mac-fine-button-v4` | `0.3.0-hier-fine-button-v4-rel` | `false` | `not_applied` |
| `track2_hierarchical/v5/mac-coarse-v5.nnbin` | 67296 | 64x64x1 | `mac-coarse-v5` | `0.3.0-hier-coarse-v5` | `false` | `not_applied` |
| `track2_hierarchical/v5/mac-fine-input-v5.nnbin` | 67304 | 64x64x1 | `mac-fine-input-v5` | `0.3.0-hier-fine-input-v5` | `false` | `not_applied` |
| `track2_hierarchical/v5/mac-fine-button-v5.nnbin` | 67310 | 64x64x1 | `mac-fine-button-v5` | `0.3.0-hier-fine-button-v5-rel` | `false` | `not_applied` |
| `track4_item2/mac-ext-widgets-v1.nnbin` | 67286 | 64x64x1 | `mac-ext-widgets-v1` | `1.0.0` | `false` | `not_applied` |
| `track4_item2/mac-widget-state-v1.nnbin` | 67287 | 64x64x1 | `mac-widget-state-v1` | `1.0.0` | `false` | `not_applied` |
| `track4_item2/mac-ext-widgets-v2.nnbin` | 67286 | 64x64x1 | `mac-ext-widgets-v2` | `2.0.0` | `false` | `not_applied` |
| `track4_item2/mac-widget-state-v2.nnbin` | 67287 | 64x64x1 | `mac-widget-state-v2` | `2.0.0` | `false` | `not_applied` |
| `track6_sliders/mac-slider-v1.nnbin` | 67281 | 64x64x1 | `mac-slider-v1` | `1.0.0` | `false` | `not_applied` |
| `track7_relay/mac-copy-icon-v1.nnbin` | 67284 | 64x64x1 | `mac-copy-icon-v1` | `1.0.0` | `false` | `not_applied` |

## PCA 与阈值配置清单

- `track1_flat/`：
  - `vit-pca-20d.json`（177458 B）、`vit-pca-20d-v2.json`（177486 B）、`vit-pca-20d-v3.json`（177549 B）
  - `mac-base-v2-thresholds.json`（306 B）、`mac-base-v3-thresholds.json`（380 B）
- `track2_hierarchical/pca/`（共 7 个）：
  - `vit-pca-20d.json`、`vit-pca-20d-v2.json`、`vit-pca-20d-v3.json`、`vit-pca-20d-v4.json`、`vit-pca-20d-v5.json`、`vit-pca-20d-v6.json`、`vit-pca-20d-v7.json`
- `track2_hierarchical/v1..v5/`：
  - 各版本均含 `mac-hier-v{1..5}-thresholds.json`
- `track4_item2/`：
  - `mac-ext-widgets-v1-thresholds.json`（756 B）、`mac-widget-state-v1-thresholds.json`（813 B）
  - `mac-ext-widgets-v2-thresholds.json`（852 B）、`mac-widget-state-v2-thresholds.json`（825 B）
- `track6_sliders/`：
  - `mac-slider-v1-thresholds.json`（174 B）
- `track7_relay/`：
  - `mac-copy-icon-v1-thresholds.json`（257 B）

## 校验命令

```bash
find training/weights/computer-use -name '*.nnbin' | sort | xargs -I{} ./dist/bin/nn-infer --info {}
```
