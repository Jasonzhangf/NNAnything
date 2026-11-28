# NNAnything Application Layer

`application/` 承载独立的应用层编排与非模型兜底能力（浏览器驱动接入、媒体下载、结构化目录落盘），与模型权重和推理引擎彻底解耦：

1. **模型产物独立编译**：训练好的 `.package.json` 经 `scripts/compile-model-bin.mjs` 编译为独立的二进制模型文件（`NNBIN001` `.nnbin`）。
2. **Rust 原生推理引擎**：`scripts/native/nn_infer.rs`（纯 `std` Rust）经 `scripts/build-native-infer.mjs` 编译为独立原生二进制 `dist/bin/nn-infer`，通过 `--serve <.nnbin>` 常驻进程提供毫秒级推理。
3. **节点式采集流水线（`application/browser-collector/`）**：
   - `native-model-bundle.mjs`：通过 `dist/bin/nn-infer` 加载 Stage 1（6 个）+ Stage 2（5 个）`.nnbin` 二进制模型。
   - `nodes.mjs` / `storage.mjs`：按 `<outputRoot>/<keyword>/<platform>/<YYYY-MM-DD>/` 组织目录：
     - `stage1-search.json`（第一阶段节点输出：链接列表与本地路径）
     - `stage2-summary.json`（第二阶段节点汇总）
     - `pipeline-delivery.json`（完整流水线交付索引）
     - `posts/<rank>_<slug>/content.json`、`images/`、`videos/`（支持 `fetchImages` / `fetchVideos` 开关，并始终保留 `videoCdnUrls`）。
   - `collect.mjs`：CLI 入口。
