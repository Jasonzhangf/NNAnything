# NNAnything Application Layer

`application/` 承载独立的应用层编排与非模型兜底能力（浏览器驱动接入、并发/调度、媒体下载与持久化落盘），与模型权重和推理引擎彻底解耦：

1. **模型产物独立发布**：训练好的 `.package.json` 经 `scripts/compile-model-bin.mjs` 编译为独立的二进制模型文件（`.nnbin`），不包含应用代码。
2. **推理引擎独立编译**：`scripts/native/nn-infer.cpp` 编译为独立原生二进制 `dist/bin/nn-infer`，不依赖 Node.js 或应用代码。
3. **应用层调用边界**：`application/` 只负责特征提取、任务流程与非模型兜底，通过 `application/native-infer-client.mjs` 调用独立原生推理引擎加载 `.nnbin` 二进制模型完成推理。
