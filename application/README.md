# NNAnything Application Layer

[nn-vision](vision-client/README.md) 提供独立的 HTTP 客户端。服务发现和推理分别调用外部视觉网关的 `GET /v1/services` 和 `POST /v1/infer`。模型、推理后端与服务生命周期由 video/serving 维护。

`application/` 承载独立的应用层编排与非模型兜底能力（浏览器驱动接入、媒体下载、结构化目录落盘），与模型特征编码、权重和推理引擎彻底解耦：

1. **模型产物独立编译**：训练好的 `.package.json` 经 `scripts/compile-model-bin.mjs` 编译为独立的二进制模型文件（`NNBIN001` `.nnbin`）。
2. **Rust 自适应预处理 + 原生推理 REST Server**：`scripts/native/`（`nn_infer.rs` + `preprocess.rs` + `json.rs`，纯 `std` Rust）经 `scripts/build-native-infer.mjs` 编译为独立原生二进制 `dist/bin/nn-infer`：
   - 启动服务：`dist/bin/nn-infer --http 127.0.0.1:8787 <models-dir>`
   - `GET /health`：返回服务状态与已加载模型列表
   - `GET /v1/models`：返回模型元数据与输入输出维度
   - `POST /v1/models/<name>/decide`：**自适应预处理 + 推理 + 语义输出**（按 `.nnbin` 的 `encoderVersion` 在 Rust 内自动把结构化候选/状态编码为 64 维向量并输出语义决策）
   - `POST /v1/models/<name>/infer`：兼容直接传入 64 维浮点向量的原始打分
3. **节点式采集流水线（`application/browser-collector/`）**：
   - `native-model-bundle.mjs`：纯薄 REST 客户端，零 JS 特征编码与零权重依赖，直接通过 `/v1/models/<name>/decide` 获取语义决策。
   - `nodes.mjs` / `storage.mjs`：按 `<outputRoot>/<keyword>/<platform>/<YYYY-MM-DD>/` 组织目录，交付 `stage1-search.json`、`stage2-summary.json`、`pipeline-delivery.json` 以及每帖 `posts/<rank>_<slug>/content.json`、`images/`、`videos/`。
   - `collect.mjs`：CLI 入口。
