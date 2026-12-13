# NNAnything DOM Inspector (Chrome/Chromium MV3 Extension & Harness)

Local Chrome/Chromium browser extension and evaluation test harness for NNAnything DOM basic-kind visual inspection, Focus scoping, and human capture/correction.

## 操作示范

加载 `artifacts/chrome-extension`，在普通 HTTP 或 HTTPS 页面点击扩展图标，选择「操作示范」。选择任务提示，点击「开始示范」。无需启动 nn-browser、模型或采集服务。隐私窗口不提供入口。

0.2.0 起，开始示范即在扩展本地 IndexedDB 创建草稿，一个普通浏览器档案同时保留一份。点击、输入、回车等操作立即提交，渲染后的观测和暂停、撤销、标错等变化也会更新草稿。写入尚未提交时强制退出可能丢失最后一次更新。

搜索打开新标签页后，在结果页的「有未完成的示范」提示中点「在此页继续示范」。看到「示范中」后再操作。无需保留原页，也无需再次点击工具栏。刷新或重启后也能从本地恢复。关闭提示只隐藏本页提示。已进入核对或放弃确认的草稿恢复到原步骤，不自动开录。

为自动提示，扩展声明普通 HTTP/HTTPS 顶层页面的内容脚本。更新后请在扩展管理页确认版本和站点访问权限，刷新已打开的页面。系统页面、隐私窗口和未授权站点无法自动提示。每个可访问的前台页面都可能提示，包括无关网站。确认前只检查草稿状态，不采集该页面上的操作。确认后旧页面不能再修改草稿。

搜索表单、搜索框角色和搜索回车提示可以标识普通文本搜索框。没有标记时，录制条会暂停询问。确认是公开搜索框后点「确认是搜索框」，重新点击该框并输入。只对当前元素有效。不要确认个人信息输入框。

| 页面操作 | 记录边界 |
| --- | --- |
| 暂停、切换标签页 | 停采，继续后另起一段 |
| 撤销上一步 | 删除最后一条记录并暂停。请自行恢复网页后继续 |
| 完成 | 进入核对。标记错误保留错误供复核，从这里重做会删除本步及以后记录 |
| 确认完成并保存 | 保存到本扩展的 IndexedDB 待分析区，可在本地示范库导出 JSON 或删除 |
| 取消 → 放弃并删除 | 删除本地草稿，不进入已保存示范库 |

可左右移动工具条。遇到密码、部分支付或验证表单、部分验证提示时暂停，识别范围有限。不要在敏感页面示范。录制过程不保存 URL、页面文字、输入原文、截图或键盘序列。搜索输入以操作类型合并，搜索框回车、按钮点击、滚轮和原生选择框变化按事件记录。只记录顶层文档，不跨框架。网页真实操作不会随草稿撤销。

0.2.1 将同一滚动容器中相邻间隔小于 300 毫秒的同向滚轮事件合并为一步。换方向、换容器或开始下一项操作时结束本步。搜索框连续输入以 800 毫秒为间隔边界。开始时保存操作，结束时补充观测。中途经过的列表项、逐字符输入和中间帧不写入草稿。强制关闭时末次观测可能缺失。

序号 # 表示示范内的元素引用。点击单独保留目标类型和最近的结构区域，例如「链接 #2 · 列表项 #3」。编号不能识别具体帖子，虚拟列表也可能复用节点。滚轮方向表示用户输入方向。scrollY 始终表示页面纵向位置，不能代表内部列表位移或证明滚动生效。

点击前优先取指针按下时的状态。单次操作后态取下一次渲染回调或下一操作前的观测，节点消失保留 null。状态包括焦点、可用性及页面纵向滚动位置。只表明当时观测结果，不能证明异步业务完成。导出文件交给[样本分析 Skill](../.agents/skills/nnanything-sample-analysis/SKILL.md)分段检查，不能作为训练真值。删除库中示范不会删除已导出的副本。

用 `node scripts/build-extension.mjs` 构建。设置 NN_TEST_PLAYWRIGHT 和 NN_TEST_CHROMIUM 后运行 `node --test tests/extension-demo.test.mjs`。测试副本为本地夹具添加工具栏注入授权，重启恢复测试使用正式 manifest。

## Architecture & Features

1. **Manifest V3 Extension Shell (`extension/`)**:
   - The inspector uses `activeTab` and `scripting`. A declarative content script checks for unfinished demonstrations on top-level HTTP and HTTPS pages with site access. Drafts and confirmed records use extension-local IndexedDB.
   - Background service worker: Handles action click to toggle the inspector on the active tab; validates page protocols and flags restricted URLs (`chrome://`, `edge://`, `about:`, etc.) via extension badge (`ERR`) without throwing unhandled exceptions.
   - Content script: Executes in the extension's isolated world as a singleton controller.

2. **ShadowDOM Isolated Inspector UI (`extension/controller.ts`)**:
   - Single excluded host element (`#nnanything-dom-inspector-host`) attached to `document.documentElement` with an open `ShadowRoot`.
   - Host element is explicitly excluded from live DOM traversal via `excludeHost` in `createBrowserOverlayNodeDefinitions`.
   - Overlay canvas with `pointer-events: none` rendering YOLO-like category bounding box outlines (button, link, input, select, text, container, list, listitem, image, video, audio, other).
   - Distinct status outlines: unknown (dashed slate), conflict (dashed orange), Focus target (double violet with distinct badge).
   - Labels shown on hover/selected, or globally via the "显示全部标签" checkbox.
   - Fixed control panel (top-right, ~320px width, max-height responsive down to 390px, slate design system, no marketing gradients).
   - Scores are clearly marked as `未校准` (uncalibrated). They are not calibrated probabilities or percentages.
   - Coverage metrics: Reports top-document element count, traversed elements, and counts of unassessed iframe and open shadow root internals.

3. **Focus Subtree Scoping & Stale Scope Protection**:
   - Selecting a Focus element confines candidate filtering to that element's DOM subtree.
   - If the Focus target element is removed from the DOM, the inspector detects the detachment, displays `⚠️ Focus 失效：目标元素已脱离 DOM`, clears all bounding boxes, and retains the selection until the user explicitly clicks `清除Focus` (does not silently widen to the entire viewport).

4. **Single-Click Picking Mode**:
   - "检查元素" and "选择Focus" enter a dedicated single-click picking mode.
   - Event interception: Uses capture-phase window listeners (`preventDefault()` + `stopImmediatePropagation()`) so underlying website links, forms, or buttons never fire during picking.
   - ESC key cancels picking mode immediately. Normal pointer interactions restore upon selection or cancellation.

5. **Human Review, Annotation & Capture Session**:
   - Predictions are labeled as proposals (`[提议 proposal]`). No verified badge is assigned without explicit human confirmation.
   - Review options:
     - `正确` (Confirmed correct): Confirms predicted category. If category is `other`, a concrete reason is required.
     - `标错` (Mark wrong): Prompts for corrected class from dropdown. If `other` is chosen, a reason is required. If marked wrong without a corrected class, status remains `rejected`.
     - `待复核` (Unsure): Marked as ambiguous.
   - `一键收集当前未知 (N)`: Captures all qualified unknown slots (`candidateStatus === 'ok' && judgmentStatus === 'unknown'`) without overwriting previously reviewed items.
   - `收集当前候选 (N)`: Captures every qualified candidate (`candidateStatus === 'ok'`), including known, unknown, conflict, and judged `ignore` slots. Rows stay unreviewed with their original proposal; filtered and candidate-unknown slots are excluded.
   - `导出 JSON 样本包`: Calls capture workflow export and triggers a client-side Blob JSON download anchor (`nnanything-capture-<sessionId>.json`).

6. **Weight Source**:
   - A build can embed one validated weight asset. The panel then starts with that asset and classifies immediately; the source tag reads `构建加载 · <file> · <profileId>`.
   - A build without `--weight-file` uses the handwritten baseline profile. The panel shows `手写基础权重` and classifies immediately.
   - The extension never starts in file mode with no source.
   - The visible "选择权重文件" button calls `showOpenFilePicker` directly from the user click and switches the session to the selected file.
   - In file mode the controller keeps only the `FileSystemFileHandle`. Each classification calls `getFile()` and reads the file text again.
   - A read, JSON, or weight-contract failure clears the old frame and collection eligibility through the normal error path.
   - Cancelling the picker preserves the current source. The handle remains available when the controller is closed and reopened in the same document. It is not restored after navigation or browser restart.

7. **Lifecycle & Coalescing**:
   - Coalesced `requestAnimationFrame` refresh pending flag prevents concurrent workflow executions and self-observer loops.
   - MutationObserver observes document changes while ignoring mutations within the inspector's own host element.
   - Scroll (capturing on window and scrollable containers) and resize listeners trigger refreshes.
   - `destroy()` disconnects observers, cancels rAF, removes all window/document listeners, and removes the host element, fully restoring the host page.

8. **Training Request Extraction CLI (`playground/overlay/extract-training.mjs`)**:
   - Extracts a valid `BasicKindTrainingRequest` from an exported capture bundle JSON:
     ```bash
     node playground/overlay/extract-training.mjs --input <bundle.json> --out <training-request.json>
     ```
   - Enforces strict bundle validation via `extractTrainingRequestFromBundle`.
   - Creates a new output file atomically (`wx`). Existing files are not overwritten.

---

## Build Instructions

Build requires Node.js >= 20.

```bash
# 1. Typecheck the UI against the real library API and DOM types
npm run typecheck:ui

# 2. Build the extension and harness bundles (via esbuild)
npm run build:extension
```

The command builds the library first, then bundles the extension and harness into `artifacts/chrome-extension` and `artifacts/overlay-harness`. A missing dependency fails the build.

To embed a validated weight asset at build time, pass `--weight-file`:

```bash
npm run build:extension -- --weight-file training/weights/<file>.weight.json
```

The build reads the file and validates it with `parseBrowserWeightAsset` before bundling. The panel then shows `构建加载 · <file> · <profileId>` and classifies on open without a manual pick. A missing file, invalid JSON, or a contract mismatch exits non-zero and leaves the existing bundle untouched. The build without `--weight-file` keeps the handwritten baseline (`手写基础权重`). Absolute input paths appear only in the local build output, never in the panel UI.

Here, reloading means refreshing the website document. Reloading the extension in the extension manager does not refresh an existing website or remove its old inspector context. Export the current samples, reload the extension, refresh each target website, then open the inspector once. Opening the inspector before that website refresh can leave old and new panels together, with different weights and counts.

---

## Loading Unpacked Extension in Chrome / Chromium

1. Open Chrome or any Chromium-based browser (Edge, Brave, Arc, etc.).
2. Navigate to `chrome://extensions/`.
3. Enable **Developer mode** toggle in the top-right corner.
4. Click **Load unpacked** (加载已解压的扩展程序).
5. Select the directory:
   `<project-root>/artifacts/chrome-extension`
6. The extension "NNAnything DOM Inspector" will appear in the toolbar.
7. Click the extension icon on any standard web page (`https://...` or `http://localhost:...`) to toggle the inspector overlay.

Warning: do not select `<project-root>/extension`. That folder holds the TypeScript sources and has no built `.js` file, so Chrome reports "Could not load manifest." and "Could not load background script". If `artifacts/chrome-extension` is missing or older than the sources, run `npm run build:extension` first; the directory only exists after that build.

---

## Running the Evaluation Test Harness

The test harness provides an interactive test page containing >2500 DOM elements, including form controls, scrollable containers with overflow clipping, hidden/zero-size elements, role conflicts, dynamic element addition/removal, and Focus target detachment tests.

```bash
# Serve the built harness directory using standard Python HTTP server:
python3 -m http.server 8080 --bind 127.0.0.1 -d artifacts/overlay-harness
```

Open `http://localhost:8080` in your browser.

### Test Harness Verification Steps

1. **Inspector Toggle**: Click "打开 DOM 审查器" to mount the overlay; click "关闭审查器" to verify clean unmount and restoration of page state.
2. **Normal vs Picking Clicks**:
   - Click "测试普通网站按钮点击": verify the click counter increments.
   - Click "检查元素" in the panel to enter picking mode. Click the same button: verify the button click is intercepted (counter does NOT increment) and the element is selected in the inspector panel.
3. **Focus Subtree & Stale Protection**:
   - Click "选择Focus", select the purple dashed "Focus 目标子树容器": verify only elements inside this container are candidates.
   - Click "移除 Focus 目标元素": verify the inspector displays the `⚠️ Focus 失效` warning, clears all bounding boxes, and does not silently widen to the viewport.
   - Click "恢复 Focus 目标元素" and "刷新": verify Focus detection recovers when the element is restored.
   - Click "清除Focus": verify overlay resets to full viewport candidates.
4. **Human Review & Correction**:
   - Inspect any candidate element.
   - Select "正确" (or "标错" and choose a corrected class from the dropdown).
   - Click "保存此元素样本": verify session stats counter updates.
5. **Bulk Unknown Collection**:
   - Click "一键收集当前未知": verify eligible unknown candidates (`candidateStatus === 'ok' && judgmentStatus === 'unknown'`) are added to the session.
   - Click "收集当前候选": verify all qualified slots are added as unreviewed rows and the button count matches the view's candidate count.
6. **Export & Extraction**:
   - Click "导出 JSON 样本包": verify the browser downloads `nnanything-capture-<sessionId>.json`.
   - Run the extraction CLI:
     ```bash
     node playground/overlay/extract-training.mjs --input nnanything-capture-xxx.json --out extracted-request.json
     ```
   - Verify the extracted file is a valid `BasicKindTrainingRequest`.
7. **Native File Weight Source**:
   - In the inspector panel, click "选择权重文件" and select a compatible weight JSON through the native file picker.
   - Verify the profile tag changes to the selected file name and the classification frame updates.
   - Replace the selected file contents and click "刷新". Verify the next classification reads the new contents without another file selection or extension reload.
   - Make the file malformed or unavailable, then click "刷新". Verify the boxes and collection eligibility clear with an inline error. Restore the file and refresh to recover without selecting it again.
