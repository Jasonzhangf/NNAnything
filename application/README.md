# NNAnything Application Layer

`application/` 承载独立的应用层编排与非模型兜底能力（浏览器驱动接入、媒体下载、结构化目录落盘），与模型权重和推理引擎彻底解耦：

1. **模型产物独立编译**：训练好的 `.package.json` 经 `scripts/compile-model-bin.mjs` 编译为独立的二进制模型文件（`NNBIN001` `.nnbin`）。
2. **Rust 原生推理 REST Server**：`scripts/native/nn_infer.rs`（纯 `std` Rust）经 `scripts/build-native-infer.mjs` 编译为独立原生二进制 `dist/bin/nn-infer`，以 HTTP REST API 服务加载全量 `.nnbin` 模型：
   - 启动服务：`dist/bin/nn-infer --http 127.0.0.1:8787 <models-dir>`
   - `GET /health`：返回服务状态与已加载模型列表
   - `GET /v1/models`：返回模型元数据与输入输出维度
   - `POST /v1/models/<name>/infer`：接收 `{"input":[64 floats]}` 或 `{"inputs":[[64 floats],...]}` 返回 `{"score":...}` / `{"scores":[...]}`
3. **节点式采集流水线（`application/browser-collector/`）**：
   - `native-model-bundle.mjs`：通过 HTTP REST API 连接外部已启动的 `nn-infer --http` 服务（或自动拉起一个托管实例）调用全部 11 个 Stage 1 / Stage 2 模型。
   - `nodes.mjs` / `storage.mjs`：按 `<outputRoot>/<keyword>/<platform>/<YYYY-MM-DD>/` 组织目录，交付 `stage1-search.json`、`stage2-summary.json`、`pipeline-delivery.json` 以及每帖 `posts/<rank>_<slug>/content.json`、`images/`、`videos/`。
   - `collect.mjs`：CLI 入口。
