import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const NN_BROWSER_BIN = resolve(
  REPO_ROOT,
  "dist/bin",
  process.platform === "win32" ? "nn-browser.exe" : "nn-browser",
);
const BOOTSTRAP_MODEL = resolve(REPO_ROOT, "dist/models/nn-browser-policy.nnbin");
const DRIVER_PATH = resolve(REPO_ROOT, "application/browser-runner/driver.mjs");
const WORKFLOW_GRAPH_PATH = resolve(REPO_ROOT, "workflows/browser-feed-cruise.graph.json");
const LOOPBACK_ORIGIN = ["http", "://", "localhost"].join("");
const PRIVATE_SSRF_URL = ["http", "://", "10.0.0.8", "/feed.html"].join("");
const METADATA_SSRF_URL = ["http", "://", "169.254.169.254", "/latest/meta-data"].join("");

function makeSandbox(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `nn-browser-b3-${prefix}-`));
  const dbPath = join(dir, "state.sqlite3");
  const modelPath = join(dir, "policy.nnbin");
  const preloadPath = join(dir, "fetch-fixture-preload.cjs");
  copyFileSync(BOOTSTRAP_MODEL, modelPath);
  writeFileSync(
    preloadPath,
    `const fs = require("node:fs");
const path = require("node:path");
const origFetch = globalThis.fetch;
const prefix = ${JSON.stringify(LOOPBACK_ORIGIN)} + "/";
globalThis.fetch = async (input, init) => {
  const raw = typeof input === "string" ? input : String(input?.url || input);
  if (raw.startsWith(prefix)) {
    const u = new URL(raw);
    const file = path.join(${JSON.stringify(dir)}, path.basename(u.pathname));
    if (!fs.existsSync(file)) return new Response("not found", { status: 404 });
    return new Response(fs.readFileSync(file, "utf8"), {
      status: 200,
      headers: { "content-type": "text/html;charset=utf-8" },
    });
  }
  return origFetch(input, init);
};
`,
    "utf8",
  );
  return {
    dir,
    dbPath,
    modelPath,
    preloadPath,
    nodeOptions: `--require=${JSON.stringify(preloadPath)}`,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function writeViewportFixture(dir, name, specObj) {
  const filePath = join(dir, `${name}.html`);
  const html = `<!doctype html><html><body><script id="nn-viewport-spec" type="application/json">${JSON.stringify(specObj)}</script></body></html>`;
  writeFileSync(filePath, html, "utf8");
  return `${LOOPBACK_ORIGIN}/${name}.html`;
}

function runNnBrowser(sb, args, extraEnv = {}) {
  return spawnSync(NN_BROWSER_BIN, args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      NN_BROWSER_BACKEND: "http-viewport",
      NN_BROWSER_DRIVER_PATH: DRIVER_PATH,
      NN_BROWSER_MODEL_PATH: sb.modelPath,
      NODE_OPTIONS: sb.nodeOptions,
      ...extraEnv,
    },
  });
}

function buildWaterfallFeedSpec({ kinematicsLogPath, actionLogPath }) {
  return {
    vw: 1280,
    vh: 800,
    kinematicsLogPath,
    actionLogPath,
    nodes: [
      // Screen 1 (y = 80..360): Post 1 (matches "rust") -> modal_drawer with 2D x-carousel + y-comments + dismiss "×"
      {
        id: "card-1-item",
        tag: "article",
        role: "article",
        surfaceKind: "item",
        itemKey: "card:post-1",
        containerId: "c-post-1",
        containerText: "Rust Zero-Copy Parser Benchmark by @systems_lab",
        label: "Rust Zero-Copy Parser Benchmark",
        itemFields: {
          cardId: "post-1",
          title: "Rust Zero-Copy Parser Benchmark",
          author: "@systems_lab",
        },
        x: 60,
        y: 80,
        w: 480,
        h: 150,
      },
      {
        id: "card-1-open",
        tag: "a",
        role: "link",
        surfaceKind: "control",
        containerId: "c-post-1",
        containerText: "Rust Zero-Copy Parser Benchmark by @systems_lab",
        label: "Open Post 1",
        x: 560,
        y: 110,
        w: 180,
        h: 44,
        onClickEffect: {
          addNodes: [
            // Partial-width drawer (leaves x=0..300 visible behind modal to test foreground extraction isolation!)
            {
              id: "m1-backdrop",
              tag: "dialog",
              role: "dialog",
              surfaceKind: "content",
              isModalBackdrop: true,
              inModal: true,
              fixed: true,
              label: "Post 1 Detail Drawer",
              x: 320,
              y: 30,
              w: 900,
              h: 740,
              z: 50,
            },
            {
              id: "m1-close",
              tag: "button",
              role: "button",
              surfaceKind: "dismiss",
              inModal: true,
              fixed: true,
              label: "×",
              x: 1150,
              y: 44,
              w: 48,
              h: 42,
              z: 65,
              onClickEffect: { closeModal: true },
            },
            {
              id: "m1-detail",
              tag: "div",
              surfaceKind: "item",
              inModal: true,
              fixed: true,
              itemKey: "detail:post-1:body",
              label: "SIMD byte scanning cuts JSON parse time by 62%.",
              itemFields: { postId: "post-1", text: "SIMD byte scanning cuts JSON parse time by 62%." },
              x: 350,
              y: 48,
              w: 760,
              h: 44,
              z: 60,
            },
            // Horizontal 3-slide carousel container (scrollableAxes: "x")
            {
              id: "m1-carousel",
              tag: "div",
              surfaceKind: "content",
              inModal: true,
              fixed: true,
              scrollableAxes: "x",
              maxInnerScrollX: 840,
              label: "Post 1 Image Carousel",
              x: 350,
              y: 110,
              w: 420,
              h: 240,
              z: 56,
            },
            {
              id: "m1-slide-1",
              tag: "figure",
              surfaceKind: "item",
              inModal: true,
              fixed: true,
              scrollParentId: "m1-carousel",
              itemKey: "slide:post-1:1",
              label: "Slide 1 Throughput Flamegraph",
              itemFields: { slide: 1, caption: "Throughput Flamegraph" },
              x: 360,
              y: 130,
              w: 380,
              h: 180,
              z: 61,
            },
            {
              id: "m1-slide-2",
              tag: "figure",
              surfaceKind: "item",
              inModal: true,
              fixed: true,
              scrollParentId: "m1-carousel",
              itemKey: "slide:post-1:2",
              label: "Slide 2 Latency Percentiles",
              itemFields: { slide: 2, caption: "Latency Percentiles" },
              x: 780,
              y: 130,
              w: 380,
              h: 180,
              z: 61,
            },
            {
              id: "m1-slide-3",
              tag: "figure",
              surfaceKind: "item",
              inModal: true,
              fixed: true,
              scrollParentId: "m1-carousel",
              itemKey: "slide:post-1:3",
              label: "Slide 3 Memory Footprint",
              itemFields: { slide: 3, caption: "Memory Footprint" },
              x: 1200,
              y: 130,
              w: 380,
              h: 180,
              z: 61,
            },
            // Vertical 4-comment container (scrollableAxes: "y")
            {
              id: "m1-comments",
              tag: "div",
              surfaceKind: "content",
              inModal: true,
              fixed: true,
              scrollableAxes: "y",
              maxInnerScrollY: 360,
              label: "Post 1 Comments",
              x: 350,
              y: 380,
              w: 760,
              h: 240,
              z: 56,
            },
            {
              id: "m1-c1",
              tag: "div",
              surfaceKind: "item",
              inModal: true,
              fixed: true,
              scrollParentId: "m1-comments",
              itemKey: "comment:post-1:1",
              label: "Comment 1: Clean alignment trick!",
              itemFields: { author: "@alice", text: "Clean alignment trick!" },
              x: 365,
              y: 400,
              w: 700,
              h: 64,
              z: 61,
            },
            {
              id: "m1-c2",
              tag: "div",
              surfaceKind: "item",
              inModal: true,
              fixed: true,
              scrollParentId: "m1-comments",
              itemKey: "comment:post-1:2",
              label: "Comment 2: Tested on M3 Ultra.",
              itemFields: { author: "@bob", text: "Tested on M3 Ultra." },
              x: 365,
              y: 490,
              w: 700,
              h: 64,
              z: 61,
            },
            {
              id: "m1-c3",
              tag: "div",
              surfaceKind: "item",
              inModal: true,
              fixed: true,
              scrollParentId: "m1-comments",
              itemKey: "comment:post-1:3",
              label: "Comment 3: Zero heap allocations verified.",
              itemFields: { author: "@carol", text: "Zero heap allocations verified." },
              x: 365,
              y: 660,
              w: 700,
              h: 64,
              z: 61,
            },
            {
              id: "m1-c4",
              tag: "div",
              surfaceKind: "item",
              inModal: true,
              fixed: true,
              scrollParentId: "m1-comments",
              itemKey: "comment:post-1:4",
              label: "Comment 4: Works on stable toolchain.",
              itemFields: { author: "@dave", text: "Works on stable toolchain." },
              x: 365,
              y: 770,
              w: 700,
              h: 64,
              z: 61,
            },
          ],
        },
      },

      // Screen 1: Post 2 (non-matching topic -> must be cruised/extracted as card, NEVER drilled)
      {
        id: "card-2-item",
        tag: "article",
        role: "article",
        surfaceKind: "item",
        itemKey: "card:post-2",
        containerId: "c-post-2",
        containerText: "Sourdough Weekend Baking Guide by @artisan_bread",
        label: "Sourdough Weekend Baking Guide",
        itemFields: {
          cardId: "post-2",
          title: "Sourdough Weekend Baking Guide",
          author: "@artisan_bread",
        },
        x: 60,
        y: 300,
        w: 480,
        h: 150,
      },
      {
        id: "card-2-open",
        tag: "a",
        role: "link",
        surfaceKind: "control",
        containerId: "c-post-2",
        containerText: "Sourdough Weekend Baking Guide by @artisan_bread",
        label: "Open Post 2",
        x: 560,
        y: 330,
        w: 180,
        h: 44,
        onClickEffect: {
          openChildWindow: {
            layerKind: "child_tab",
            nodes: [
              { id: "wrong-p2", tag: "div", surfaceKind: "item", itemKey: "detail:post-2:body", label: "Should Never Open", x: 60, y: 60, w: 300, h: 50 },
            ],
          },
        },
      },

      // Screen 2 (y = 880..1160): Post 3 (matches "rust") -> child_tab with carousel_next button + vertical comments
      {
        id: "card-3-item",
        tag: "article",
        role: "article",
        surfaceKind: "item",
        itemKey: "card:post-3",
        containerId: "c-post-3",
        containerText: "Async Rust Tokio Work-Stealing Scheduler Notes",
        label: "Async Rust Tokio Work-Stealing Scheduler Notes",
        itemFields: {
          cardId: "post-3",
          title: "Async Rust Tokio Work-Stealing Scheduler Notes",
          author: "@runtime_eng",
        },
        x: 60,
        y: 880,
        w: 480,
        h: 150,
      },
      {
        id: "card-3-open",
        tag: "a",
        role: "link",
        surfaceKind: "control",
        containerId: "c-post-3",
        containerText: "Async Rust Tokio Work-Stealing Scheduler Notes",
        label: "Open Post 3",
        x: 560,
        y: 910,
        w: 180,
        h: 44,
        onClickEffect: {
          openChildWindow: {
            layerKind: "child_tab",
            nodes: [
              {
                id: "p3-detail",
                tag: "div",
                surfaceKind: "item",
                itemKey: "detail:post-3:body",
                label: "Local run-queue lifo slot eliminates cross-core ping-pong.",
                itemFields: { postId: "post-3", text: "Local run-queue lifo slot eliminates cross-core ping-pong." },
                x: 80,
                y: 60,
                w: 720,
                h: 56,
              },
              {
                id: "p3-slide-1",
                tag: "figure",
                surfaceKind: "item",
                itemKey: "slide:post-3:1",
                label: "Tokio Slide 1 Queue Topology",
                itemFields: { slide: 1, caption: "Queue Topology" },
                x: 80,
                y: 140,
                w: 460,
                h: 220,
              },
              {
                id: "p3-next-1",
                tag: "button",
                role: "button",
                surfaceKind: "control",
                label: "Next Slide",
                x: 570,
                y: 220,
                w: 150,
                h: 46,
                onClickEffect: {
                  removeIds: ["p3-slide-1", "p3-next-1"],
                  addNodes: [
                    {
                      id: "p3-slide-2",
                      tag: "figure",
                      surfaceKind: "item",
                      itemKey: "slide:post-3:2",
                      label: "Tokio Slide 2 Steal Half Batch",
                      itemFields: { slide: 2, caption: "Steal Half Batch" },
                      x: 80,
                      y: 140,
                      w: 460,
                      h: 220,
                    },
                    {
                      id: "p3-next-2",
                      tag: "button",
                      role: "button",
                      surfaceKind: "control",
                      label: "Next Slide",
                      x: 570,
                      y: 220,
                      w: 150,
                      h: 46,
                      onClickEffect: {
                        removeIds: ["p3-slide-2", "p3-next-2"],
                        addNodes: [
                          {
                            id: "p3-slide-3",
                            tag: "figure",
                            surfaceKind: "item",
                            itemKey: "slide:post-3:3",
                            label: "Tokio Slide 3 Tail Wakeup Histogram",
                            itemFields: { slide: 3, caption: "Tail Wakeup Histogram" },
                            x: 80,
                            y: 140,
                            w: 460,
                            h: 220,
                          },
                          // Wrap-around carousel next button returning already-seen slide 1 -> must NOT infinite-loop!
                          {
                            id: "p3-next-wrap",
                            tag: "button",
                            role: "button",
                            surfaceKind: "control",
                            label: "Next Slide",
                            x: 570,
                            y: 220,
                            w: 150,
                            h: 46,
                            onClickEffect: {
                              removeIds: ["p3-slide-3"],
                              addNodes: [
                                {
                                  id: "p3-slide-1-wrap",
                                  tag: "figure",
                                  surfaceKind: "item",
                                  itemKey: "slide:post-3:1",
                                  label: "Tokio Slide 1 Queue Topology",
                                  itemFields: { slide: 1, caption: "Queue Topology" },
                                  x: 80,
                                  y: 140,
                                  w: 460,
                                  h: 220,
                                },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
              {
                id: "p3-c1",
                tag: "div",
                surfaceKind: "item",
                itemKey: "comment:post-3:1",
                label: "Tokio Comment 1: Lifo slot saved 40us p99.",
                itemFields: { author: "@erin", text: "Lifo slot saved 40us p99." },
                x: 80,
                y: 440,
                w: 680,
                h: 64,
              },
              {
                id: "p3-c2",
                tag: "div",
                surfaceKind: "item",
                itemKey: "comment:post-3:2",
                label: "Tokio Comment 2: Coop budget prevents starvation.",
                itemFields: { author: "@frank", text: "Coop budget prevents starvation." },
                x: 80,
                y: 920,
                w: 680,
                h: 64,
              },
            ],
          },
        },
      },

      // Screen 2: Post 4 (non-matching)
      {
        id: "card-4-item",
        tag: "article",
        role: "article",
        surfaceKind: "item",
        itemKey: "card:post-4",
        containerId: "c-post-4",
        containerText: "Alpine Trail Running Shoes 500km Review",
        label: "Alpine Trail Running Shoes 500km Review",
        itemFields: {
          cardId: "post-4",
          title: "Alpine Trail Running Shoes 500km Review",
          author: "@mountain_runner",
        },
        x: 60,
        y: 1080,
        w: 480,
        h: 150,
      },
      {
        id: "card-4-open",
        tag: "a",
        role: "link",
        surfaceKind: "control",
        containerId: "c-post-4",
        containerText: "Alpine Trail Running Shoes 500km Review",
        label: "Open Post 4",
        x: 560,
        y: 1110,
        w: 180,
        h: 44,
      },

      // Screen 3 (y = 1480..1760): Post 5 (matches "rust") -> dismissless modal_drawer closed via Escape
      {
        id: "card-5-item",
        tag: "article",
        role: "article",
        surfaceKind: "item",
        itemKey: "card:post-5",
        containerId: "c-post-5",
        containerText: "Rust Embedded Embassy Async Firmware Walkthrough",
        label: "Rust Embedded Embassy Async Firmware Walkthrough",
        itemFields: {
          cardId: "post-5",
          title: "Rust Embedded Embassy Async Firmware Walkthrough",
          author: "@baremetal_dev",
        },
        x: 60,
        y: 1480,
        w: 480,
        h: 150,
      },
      {
        id: "card-5-open",
        tag: "a",
        role: "link",
        surfaceKind: "control",
        containerId: "c-post-5",
        containerText: "Rust Embedded Embassy Async Firmware Walkthrough",
        label: "Open Post 5",
        x: 560,
        y: 1510,
        w: 180,
        h: 44,
        onClickEffect: {
          addNodes: [
            {
              id: "m5-backdrop",
              tag: "dialog",
              role: "dialog",
              surfaceKind: "content",
              isModalBackdrop: true,
              inModal: true,
              fixed: true,
              label: "Post 5 Dismissless Modal",
              x: 240,
              y: 50,
              w: 840,
              h: 700,
              z: 50,
            },
            {
              id: "m5-detail",
              tag: "div",
              surfaceKind: "item",
              inModal: true,
              fixed: true,
              itemKey: "detail:post-5:body",
              label: "Zero-RTOS async interrupts draw 18uA in deep sleep.",
              itemFields: { postId: "post-5", text: "Zero-RTOS async interrupts draw 18uA in deep sleep." },
              x: 270,
              y: 80,
              w: 740,
              h: 48,
              z: 60,
            },
            {
              id: "m5-carousel",
              tag: "div",
              surfaceKind: "content",
              inModal: true,
              fixed: true,
              scrollableAxes: "x",
              maxInnerScrollX: 420,
              label: "Post 5 Carousel",
              x: 270,
              y: 150,
              w: 400,
              h: 210,
              z: 56,
            },
            {
              id: "m5-s1",
              tag: "figure",
              surfaceKind: "item",
              inModal: true,
              fixed: true,
              scrollParentId: "m5-carousel",
              itemKey: "slide:post-5:1",
              label: "Embassy Slide 1 Power Trace",
              itemFields: { slide: 1, caption: "Power Trace" },
              x: 280,
              y: 170,
              w: 360,
              h: 170,
              z: 61,
            },
            {
              id: "m5-s2",
              tag: "figure",
              surfaceKind: "item",
              inModal: true,
              fixed: true,
              scrollParentId: "m5-carousel",
              itemKey: "slide:post-5:2",
              label: "Embassy Slide 2 DMA Wiring",
              itemFields: { slide: 2, caption: "DMA Wiring" },
              x: 700,
              y: 170,
              w: 360,
              h: 170,
              z: 61,
            },
            {
              id: "m5-comments",
              tag: "div",
              surfaceKind: "content",
              inModal: true,
              fixed: true,
              scrollableAxes: "y",
              maxInnerScrollY: 260,
              label: "Post 5 Comments",
              x: 270,
              y: 390,
              w: 740,
              h: 210,
              z: 56,
            },
            {
              id: "m5-c1",
              tag: "div",
              surfaceKind: "item",
              inModal: true,
              fixed: true,
              scrollParentId: "m5-comments",
              itemKey: "comment:post-5:1",
              label: "Embassy Comment 1: Runs great on STM32.",
              itemFields: { author: "@grace", text: "Runs great on STM32." },
              x: 285,
              y: 410,
              w: 680,
              h: 64,
              z: 61,
            },
            {
              id: "m5-c2",
              tag: "div",
              surfaceKind: "item",
              inModal: true,
              fixed: true,
              scrollParentId: "m5-comments",
              itemKey: "comment:post-5:2",
              label: "Embassy Comment 2: RP2350 PIO driver is rock solid.",
              itemFields: { author: "@heidi", text: "RP2350 PIO driver is rock solid." },
              x: 285,
              y: 640,
              w: 680,
              h: 64,
              z: 61,
            },
          ],
        },
      },

      // Screen 3: Post 6 (non-matching)
      {
        id: "card-6-item",
        tag: "article",
        role: "article",
        surfaceKind: "item",
        itemKey: "card:post-6",
        containerId: "c-post-6",
        containerText: "Minimalist Warm Desk Lamp Setup Tour",
        label: "Minimalist Warm Desk Lamp Setup Tour",
        itemFields: {
          cardId: "post-6",
          title: "Minimalist Warm Desk Lamp Setup Tour",
          author: "@desk_studio",
        },
        x: 60,
        y: 1680,
        w: 480,
        h: 150,
      },
      {
        id: "card-6-open",
        tag: "a",
        role: "link",
        surfaceKind: "control",
        containerId: "c-post-6",
        containerText: "Minimalist Warm Desk Lamp Setup Tour",
        label: "Open Post 6",
        x: 560,
        y: 1710,
        w: 180,
        h: 44,
      },
    ],
  };
}

test("B3.1 waterfall feed cruise selectively drills matching cards across modal_drawer, child_tab & Escape modal with 2D carousel/comments and zero anchor loss", () => {
  const sb = makeSandbox("waterfall-cruise");
  try {
    const kinematicsLogPath = join(sb.dir, "b3-kinematics.jsonl");
    const actionLogPath = join(sb.dir, "b3-actions.jsonl");
    const feedUrl = writeViewportFixture(
      sb.dir,
      "social-feed",
      buildWaterfallFeedSpec({ kinematicsLogPath, actionLogPath }),
    );

    const res = runNnBrowser(sb, [
      "browse",
      "--url",
      feedUrl,
      "--profile-id",
      "iso-social-cruise",
      "--cards",
      "6",
      "--drill-top",
      "3",
      "--filter",
      "rust",
      "--max-slides",
      "4",
      "--comments-top",
      "5",
      "--max-steps",
      "120",
      "--allow-loopback-fixture",
      "--db-path",
      sb.dbPath,
    ]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout.trim());

    assert.equal(report.schema, "nnanything.nn-browser.feed-cruise.v1");
    assert.equal(report.workflowId, "browser-feed-cruise@0.1.0");
    assert.equal(report.ok, true);
    assert.equal(report.status, "Achieved");
    assert.equal(report.stopReason, "GOAL_ACHIEVED");
    assert.equal(report.cardsCount, 6);
    assert.equal(report.drilledCount, 3);
    assert.equal(report.anchorLossCount, 0, "parent scrollY anchor must be restored after every drill pop");
    assert.equal(report.duplicateDrillCount, 0, "no feed card may be drilled twice");

    const cruisedCardKeys = report.cards.map((c) => c.cardKey);
    assert.deepEqual(cruisedCardKeys, [
      "card:post-1",
      "card:post-2",
      "card:post-3",
      "card:post-4",
      "card:post-5",
      "card:post-6",
    ]);

    const drilledKeys = report.drilledPosts.map((p) => p.cardKey);
    assert.deepEqual(
      drilledKeys,
      ["card:post-1", "card:post-3", "card:post-5"],
      "only cards matching --filter rust should be drilled",
    );

    // Post 1: modal_drawer with 2D horizontal carousel (3 slides) + vertical comment container (4 comments) + × dismiss
    const p1 = report.drilledPosts[0];
    assert.equal(p1.layerKind, "modal_drawer");
    assert.equal(p1.anchorRestored, true);
    assert.equal(p1.slideCount, 3);
    assert.equal(p1.commentCount, 4);
    assert.equal(p1.detailBlocks.length, 1);

    // Post 3: child_tab with Next Slide button carousel (3 slides, wrap-around halted!) + page comments (2 comments) + close_child_and_pop
    const p3 = report.drilledPosts[1];
    assert.equal(p3.layerKind, "child_tab");
    assert.equal(p3.anchorRestored, true);
    assert.ok(p3.entryAnchorScrollY > 200, `expected scrolled anchor on Screen 2, got ${p3.entryAnchorScrollY}`);
    assert.equal(p3.exitScrollY, p3.entryAnchorScrollY);
    assert.equal(p3.slideCount, 3);
    assert.equal(p3.commentCount, 2);

    // Post 5: dismissless modal_drawer at Screen 3 closed via Escape only AFTER harvesting 2 slides & 2 comments
    const p5 = report.drilledPosts[2];
    assert.equal(p5.layerKind, "modal_drawer");
    assert.equal(p5.anchorRestored, true);
    assert.ok(p5.entryAnchorScrollY > 600, `expected scrolled anchor on Screen 3, got ${p5.entryAnchorScrollY}`);
    assert.equal(p5.exitScrollY, p5.entryAnchorScrollY);
    assert.equal(p5.slideCount, 2);
    assert.equal(p5.commentCount, 2);

    // Verify SkimCruise on outer root_page cruising vs DeepRead inside drilled post layers
    const kLogs = readFileSync(kinematicsLogPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const profilesUsed = new Set(kLogs.map((k) => k.pacingProfile));
    assert.equal(profilesUsed.has("SkimCruise"), true, "outer feed cruising must use SkimCruise pacing");
    assert.equal(profilesUsed.has("DeepRead"), true, "drilled detail traversal must switch to DeepRead pacing");
  } finally {
    sb.cleanup();
  }
});

test("B3.2 CLI argument, SSRF, personal profile isolation, Tier1_ScopedAccount, and zero false-achieved (RC=3) boundaries", () => {
  const sb = makeSandbox("cli-boundaries");
  try {
    const smallFeedUrl = writeViewportFixture(sb.dir, "short-feed", {
      vw: 1280,
      vh: 800,
      nodes: [
        {
          id: "c1-item",
          tag: "article",
          role: "article",
          surfaceKind: "item",
          itemKey: "card:only-1",
          containerId: "c-only-1",
          containerText: "Compiler Backend SSA Optimization Notes",
          label: "Compiler Backend SSA Optimization Notes",
          x: 80,
          y: 90,
          w: 460,
          h: 140,
        },
        {
          id: "c1-open",
          tag: "a",
          role: "link",
          surfaceKind: "control",
          containerId: "c-only-1",
          containerText: "Compiler Backend SSA Optimization Notes",
          label: "Open Only Post",
          x: 560,
          y: 115,
          w: 180,
          h: 44,
          onClickEffect: {
            openChildWindow: {
              layerKind: "child_tab",
              nodes: [
                { id: "d1", tag: "div", surfaceKind: "item", itemKey: "detail:only-1:body", label: "SSA Dominance Tree", x: 80, y: 80, w: 400, h: 50 },
              ],
            },
          },
        },
      ],
    });

    // 1. Invalid flags / bounds / SSRF private URLs rejected preflight with RC=1
    for (const badArgs of [
      ["browse"],
      ["browse", "--url", smallFeedUrl, "--cards", "0", "--allow-loopback-fixture"],
      ["browse", "--url", smallFeedUrl, "--drill-top", "15", "--allow-loopback-fixture"],
      ["browse", "--url", smallFeedUrl], // loopback without --allow-loopback-fixture
      ["browse", "--url", PRIVATE_SSRF_URL, "--allow-loopback-fixture"],
      ["browse", "--url", METADATA_SSRF_URL, "--allow-loopback-fixture"],
    ]) {
      const r = runNnBrowser(sb, badArgs);
      assert.equal(r.status, 1, `expected RC=1 for ${JSON.stringify(badArgs)}, got ${r.status}: ${r.stdout}`);
    }

    // 2. Forbidden personal profiles rejected with RC=4 before touching SQLite
    const forbiddenDb = join(sb.dir, "forbidden-default.sqlite3");
    const forbiddenRes = runNnBrowser(sb, [
      "browse",
      "--url",
      smallFeedUrl,
      "--profile-id",
      "Default",
      "--allow-loopback-fixture",
      "--db-path",
      forbiddenDb,
    ]);
    assert.equal(forbiddenRes.status, 4, forbiddenRes.stdout);
    assert.equal(JSON.parse(forbiddenRes.stdout.trim()).errorCode, "FORBIDDEN_DEFAULT_PROFILE");
    assert.equal(existsSync(forbiddenDb), false);

    // 3. Scoped Tier1_ScopedAccount profile cruises cleanly across auth-gated social feed
    const scopedRes = runNnBrowser(sb, [
      "browse",
      "--url",
      smallFeedUrl,
      "--profile-id",
      "scoped-feed-account",
      "--cards",
      "1",
      "--drill-top",
      "1",
      "--filter",
      "compiler",
      "--allow-loopback-fixture",
      "--compact",
      "--db-path",
      sb.dbPath,
    ]);
    assert.equal(scopedRes.status, 0, scopedRes.stderr || scopedRes.stdout);
    const scopedReport = JSON.parse(scopedRes.stdout.trim());
    assert.equal(scopedReport.ok, true);
    assert.equal(scopedReport.profileTier, "Tier1_ScopedAccount");
    assert.equal(scopedReport.drilledCount, 1);

    // 4. 100% Precision Red Line (false_achieved == 0): unmet --drill-top at feed bottom MUST fail closed (RC=3)
    const unmetRes = runNnBrowser(sb, [
      "browse",
      "--url",
      smallFeedUrl,
      "--cards",
      "1",
      "--drill-top",
      "2",
      "--filter",
      "compiler",
      "--allow-loopback-fixture",
      "--db-path",
      sb.dbPath,
    ]);
    assert.equal(unmetRes.status, 3, unmetRes.stdout);
    const unmetReport = JSON.parse(unmetRes.stdout.trim());
    assert.equal(unmetReport.ok, false);
    assert.equal(unmetReport.status, "Unachievable");
    assert.equal(unmetReport.stopReason, "FEED_EXHAUSTED_QUOTA_UNMET");
    assert.equal(unmetReport.drilledCount, 1);
  } finally {
    sb.cleanup();
  }
});

test("B3.3 mid-cruise CAPTCHA pauses with ResumeToken and resumes at anchorScrollY with zero duplicate post re-drills", () => {
  const sb = makeSandbox("resume-cruise");
  try {
    const step1Nodes = [
      {
        id: "r1-item",
        tag: "article",
        role: "article",
        surfaceKind: "item",
        itemKey: "card:r1",
        containerId: "cr-1",
        containerText: "SIMD Vectorized Lexer Notes",
        label: "SIMD Vectorized Lexer Notes",
        x: 60,
        y: 80,
        w: 460,
        h: 140,
      },
      {
        id: "r1-open",
        tag: "a",
        role: "link",
        surfaceKind: "control",
        containerId: "cr-1",
        containerText: "SIMD Vectorized Lexer Notes",
        label: "Open R1",
        x: 540,
        y: 105,
        w: 160,
        h: 44,
        onClickEffect: {
          openChildWindow: {
            layerKind: "child_tab",
            nodes: [
              { id: "r1-d", tag: "div", surfaceKind: "item", itemKey: "detail:r1:body", label: "NEON 128-bit lane mask", x: 80, y: 80, w: 420, h: 52 },
            ],
          },
        },
      },
      {
        id: "r2-item",
        tag: "article",
        role: "article",
        surfaceKind: "item",
        itemKey: "card:r2",
        containerId: "cr-2",
        containerText: "Ceramic Pour-Over Coffee Ratios",
        label: "Ceramic Pour-Over Coffee Ratios",
        x: 60,
        y: 280,
        w: 460,
        h: 140,
      },
      // Screen 2 triggers CAPTCHA banner when scrolled into view
      {
        id: "captcha-banner",
        tag: "div",
        surfaceKind: "content",
        label: "安全验证: captcha challenge required",
        x: 120,
        y: 960,
        w: 480,
        h: 80,
      },
    ];
    const resumeFeedUrl = writeViewportFixture(sb.dir, "captcha-feed", {
      vw: 1280,
      vh: 800,
      nodes: step1Nodes,
    });

    const part1 = runNnBrowser(sb, [
      "browse",
      "--url",
      resumeFeedUrl,
      "--profile-id",
      "scoped-cruise-resumer",
      "--cards",
      "3",
      "--drill-top",
      "2",
      "--filter",
      "simd",
      "--comments-top",
      "0",
      "--allow-loopback-fixture",
      "--db-path",
      sb.dbPath,
    ]);
    assert.equal(part1.status, 3, part1.stderr || part1.stdout);
    const rep1 = JSON.parse(part1.stdout.trim());
    assert.equal(rep1.ok, false);
    assert.equal(rep1.status, "PausedHuman");
    assert.equal(rep1.drilledCount, 1);
    assert.ok(rep1.resumeToken?.startsWith("resume-"), `expected resumeToken, got ${rep1.resumeToken}`);

    // Human clears CAPTCHA; Screen 2 now exposes card:r3 (matching "simd")
    writeViewportFixture(sb.dir, "captcha-feed", {
      vw: 1280,
      vh: 800,
      nodes: [
        ...step1Nodes.filter((n) => n.id !== "captcha-banner"),
        {
          id: "r3-item",
          tag: "article",
          role: "article",
          surfaceKind: "item",
          itemKey: "card:r3",
          containerId: "cr-3",
          containerText: "SIMD Gather Scatter Latency Table",
          label: "SIMD Gather Scatter Latency Table",
          x: 60,
          y: 940,
          w: 460,
          h: 140,
        },
        {
          id: "r3-open",
          tag: "a",
          role: "link",
          surfaceKind: "control",
          containerId: "cr-3",
          containerText: "SIMD Gather Scatter Latency Table",
          label: "Open R3",
          x: 540,
          y: 965,
          w: 160,
          h: 44,
          onClickEffect: {
            openChildWindow: {
              layerKind: "child_tab",
              nodes: [
                { id: "r3-d", tag: "div", surfaceKind: "item", itemKey: "detail:r3:body", label: "Contiguous loads beat gather 4x", x: 80, y: 80, w: 460, h: 52 },
              ],
            },
          },
        },
      ],
    });

    const part2 = runNnBrowser(sb, [
      "browse",
      "--resume-token",
      rep1.resumeToken,
      "--allow-loopback-fixture",
      "--db-path",
      sb.dbPath,
    ]);
    assert.equal(part2.status, 0, part2.stderr || part2.stdout);
    const rep2 = JSON.parse(part2.stdout.trim());
    assert.equal(rep2.ok, true);
    assert.equal(rep2.status, "Achieved");
    assert.equal(rep2.cardsCount, 3);
    assert.equal(rep2.drilledCount, 2);
    assert.equal(rep2.duplicateDrillCount, 0, "card:r1 drilled before pause must never be re-drilled on resume");
    assert.equal(rep2.anchorLossCount, 0);
    assert.deepEqual(
      rep2.drilledPosts.map((p) => p.cardKey),
      ["card:r1", "card:r3"],
    );
  } finally {
    sb.cleanup();
  }
});

test("B3.4 flywheel causal labeling + 64-dim verify-features zero-collision gate + SESE workflow DAG validation", () => {
  const sb = makeSandbox("flywheel-and-dag");
  try {
    // 1. Validate browser-feed-cruise.graph.json SESE topology
    const graphObj = JSON.parse(readFileSync(WORKFLOW_GRAPH_PATH, "utf8"));
    assert.equal(graphObj.id, "browser-feed-cruise");
    assert.equal(graphObj.nodes.length, 4);
    assert.equal(graphObj.edges.length, 4);
    const dagpipeBin = "/Users/fanzhang/.cargo/bin/dagpipe";
    if (existsSync(dagpipeBin)) {
      const dagCheck = spawnSync(dagpipeBin, ["graph", "validate", WORKFLOW_GRAPH_PATH], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      assert.equal(dagCheck.status, 0, dagCheck.stderr || dagCheck.stdout);
      assert.match(dagCheck.stdout, /valid DAG: browser-feed-cruise@0\.1\.0/);
    }

    // 2. Seed 56-family curriculum anchors, run a full multi-layer feed_cruise episode, label & verify 0 feature collisions
    const boot = runNnBrowser(sb, [
      "flywheel",
      "bootstrap",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
    ]);
    assert.equal(boot.status, 0, boot.stderr || boot.stdout);

    const feedUrl = writeViewportFixture(
      sb.dir,
      "flywheel-feed",
      buildWaterfallFeedSpec({
        kinematicsLogPath: join(sb.dir, "fw-kin.jsonl"),
        actionLogPath: join(sb.dir, "fw-act.jsonl"),
      }),
    );
    const cruise = runNnBrowser(sb, [
      "browse",
      "--url",
      feedUrl,
      "--cards",
      "6",
      "--drill-top",
      "3",
      "--filter",
      "rust",
      "--allow-loopback-fixture",
      "--db-path",
      sb.dbPath,
    ]);
    assert.equal(cruise.status, 0, cruise.stderr || cruise.stdout);

    const labeled = runNnBrowser(sb, [
      "flywheel",
      "label",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
    ]);
    assert.equal(labeled.status, 0, labeled.stderr || labeled.stdout);
    const labelReport = JSON.parse(labeled.stdout.trim());
    assert.equal(labelReport.ok, true);
    assert.equal(labelReport.labeled, 0, "execute_episode already labeled all causal progress steps inline");

    const fwStatus = runNnBrowser(sb, [
      "flywheel",
      "status",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
    ]);
    assert.equal(fwStatus.status, 0, fwStatus.stderr || fwStatus.stdout);
    const fwReport = JSON.parse(fwStatus.stdout.trim());
    assert.equal(fwReport.ok, true);
    assert.ok(
      fwReport.labeledSteps >= 62,
      `expected >= 62 total labeled steps (56 anchors + >= 6 feed_cruise progress witnesses), got ${fwReport.labeledSteps}`,
    );

    const verif = runNnBrowser(sb, [
      "verify-features",
      "--db-path",
      sb.dbPath,
      "--model-path",
      sb.modelPath,
    ]);
    assert.equal(verif.status, 0, verif.stderr || verif.stdout);
    const verifReport = JSON.parse(verif.stdout.trim());
    assert.equal(verifReport.ok, true);
    assert.equal(verifReport.featureDim, 64);
    assert.equal(verifReport.collisionCount, 0);
    assert.ok(verifReport.labeledGroups >= 62);
  } finally {
    sb.cleanup();
  }
});
