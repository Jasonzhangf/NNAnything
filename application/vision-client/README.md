# nn-vision

Standalone HTTP client for Node.js 20+. The separately managed vision gateway owns the model catalog, backend selection, weights, and inference processes. Installing this package does not install or start a server.

From the NNAnything repository, run `npm install --global --prefix "$HOME/.local" --install-links ./application/vision-client`. Put `$HOME/.local/bin` on PATH. Use `NN_VISION_URL` to select a trusted gateway. The default is `http://127.0.0.1:8787`.

```sh
nn-vision health
nn-vision services
nn-vision infer <<'JSON'
{"task":"detection","input":{"image_path":"/Volumes/extension/code/video/segmentation/samples/common.jpg"},"options":{"prompt":"airplane"}}
JSON
```

Use `nn-vision infer request.json` or provide one JSON object on stdin. The request follows the gateway's POST /v1/infer contract. Use either a task or a service ID from GET /v1/services. The optional gateway field selects a configured route. A path must exist on the inference host. Use image_base64 for an image supplied by the caller. Local file contents are never uploaded implicitly.

The JS export `vision('infer', request, {url, signal})` returns the service response. The CLI prints JSON to stdout and exits 0 for success, including an empty result. Errors go to stderr with exit 1. No retry or offline execution. The default timeout is 125 seconds. A timeout does not prove that server processing stopped.

Run `node --test tests/nn-vision.test.mjs` from the repository for client contract tests. The separate video/serving project owns HTTP model integration tests and per-task response formats.
