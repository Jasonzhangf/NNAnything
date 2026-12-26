import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = process.env.NN_BROWSER_H3_CANDIDATE_BIN ?? resolve(ROOT, "dist/bin/nn-browser");
const DRIVER = resolve(ROOT, "application/browser-runner/driver.mjs");
const MODEL = process.env.NN_BROWSER_H3_MODEL_PATH ?? resolve(ROOT, "dist/models/nn-browser-policy.nnbin");

function articlePage(targetCount) {
  const nodes = Array.from({ length: targetCount }, (_, i) => ({
    id: `card-${i}`, tag: "article", surfaceKind: "item", itemKey: `post-${i + 1}`,
    label: `文章 ${i + 1}`, itemFields: { rank: i + 1, title: `文章 ${i + 1}` },
    x: 30, y: 20 + i * 64, w: 630, h: 52,
  }));
  const spec = { vw: 720, vh: 712, nodes };
  return `<!doctype html><html><body><script id="nn-viewport-spec" type="application/json">${JSON.stringify(spec)}</script></body></html>`;
}

test("nn-browser H3 sealed CLI contract", async t => {
  const dir = mkdtempSync(join(tmpdir(), "nn-browser-h3-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, "episodes.sqlite3");
  const modelPath = join(dir, "policy.nnbin");
  copyFileSync(MODEL, modelPath);

  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html;charset=utf-8" });
    res.end(articlePage(Number(req.url.slice(1))));
  });
  await new Promise((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
  t.after(() => new Promise(done => server.close(done)));

  async function invoke(args, status = 0) {
    const { error, stdout, stderr } = await new Promise(done => {
      execFile(BIN, [...args, "--db-path", dbPath], {
        cwd: ROOT, encoding: "utf8", timeout: 30000,
        env: { ...process.env, NN_BROWSER_BACKEND: "http-viewport" },
      }, (error, stdout, stderr) => done({ error, stdout, stderr }));
    });
    assert.equal(error ? error.code : 0, status, `${args.join(" ")}\n${stderr}\n${stdout}`);
    return JSON.parse(stdout);
  }

  async function run(count, ...flags) {
    const goal = { profileId: "iso-h3", url: `http://127.0.0.1:${server.address().port}/${count}`,
      sourceFamily: "fixture:known-feed", maxSteps: 200,
      conditions: [{ id: "items", kind: "extract_items", targetCount: count }] };
    const receipt = await invoke(["run", "--model-path", modelPath, "--driver-path", DRIVER,
      "--goal", JSON.stringify(goal), ...flags]);
    assert.equal(receipt.profileId, "iso-h3");
    assert.equal(receipt.status, "Achieved");
    assert.equal(receipt.extractedItemsCount, count);
    return receipt;
  }

  await t.test("nonblocking fixture invocation and default receipt", async () => {
    await invoke(["verify-features", "--model-path", modelPath]);
    const receipt = await run(2);
    assert.equal(Object.hasOwn(receipt, "items"), false);
    assert.equal(Object.hasOwn(receipt, "itemsTruncated"), false);
    assert.deepEqual(await invoke(["trace", "--run-id", receipt.runId]), receipt);
  });

  for (const count of [200, 201]) {
    await t.test(`inline items match persisted trace at ${count} articles`, async () => {
      const { items, itemsTruncated, ...receipt } = await run(count, "--inline-items");
      assert.ok(Array.isArray(items));
      assert.equal(items.length, 200);
      assert.equal(itemsTruncated, count > 200);
      const { items: replay, ...plain } = await invoke(["trace", "--run-id", receipt.runId, "--items"]);
      assert.deepEqual(plain, receipt);
      assert.equal(replay.length, count);
      assert.deepEqual(items, replay.slice(0, 200));
      for (const [i, item] of replay.entries()) {
        assert.equal(item.itemKey, `post-${i + 1}`);
        assert.equal(item.evidenceStatus, "observed");
        assert.deepEqual(JSON.parse(item.fieldsJson), { rank: i + 1, title: `文章 ${i + 1}` });
      }
    });
  }

  await t.test("reject invalid engine and file/userinfo URLs", async () => {
    for (const args of [["search", "--engine", "not-an-engine", "--query", "x"],
      ["read", "--url", "file:///etc/passwd"], ["read", "--url", "https://user:pass@example.com/"]]) {
      assert.deepEqual(await invoke(args, 1), { ok: false, errorCode: "ARGUMENTS_INVALID" });
    }
  });
});

// §5.1.2: execute the driver's actual page callback against intercepted HTML.
test("H3 sealed foreground card matrix", async t => {
  const { searchRoutes } = await import("../application/browser-runner/search-routes.mjs");
  const { readFileSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const { createRequire } = await import("node:module");
  const globalRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  const { chromium } = createRequire(import.meta.url)(join(globalRoot, "playwright"));
  const callback = readFileSync(DRIVER, "utf8").split("const snapshot = await page.evaluate(")[1]
    .split(", {goalSpec: goal, riskSource:")[0];
  const observe = Function(`return (${callback})`)();
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const shapes = [
    ["google", "div id=search", "div", '<a href="KEY"><h3>LABEL</h3></a>', "data-text-ad"],
    ["bing", "ol id=b_results", "li class=b_algo", '<h2><a href="KEY">LABEL</a></h2>', "class=b_ad"],
    ["baidu", "main id=content_left", "div class=c-container", '<h3><a href="KEY">LABEL</a></h3>', "class=ad-block"],
    ["duckduckgo", "main", "article", '<h2><a data-testid=result-title-a href="KEY">LABEL</a></h2>', "class=result--ad"],
    ["github", "main data-testid=results-list", "article", '<div><h3><a href="KEY">LABEL</a></h3></div>', "hidden"],
    ["wikipedia", "ul class=mw-search-results", "li", '<div class=mw-search-result-heading><a href="KEY">LABEL</a></div>', "class=iw-results"],
    ["google", "main id=search", "section", '<a href="KEY"><h3>LABEL</h3></a>', "data-text-ad", "no eligible card"],
    ["google", "main id=search", "article", '<a href="KEY"><h3>LABEL</h3></a><a href="/more"><span>Related</span></a><h2>Other heading</h2><nav>Navigation</nav><header>Header</header><footer>Footer</footer>', "data-text-ad", "non-summary descendants"],
  ];
  for (const [engine, list, card, title, excluded, scenario] of shapes) {
    await t.test(scenario ? `${engine}: ${scenario}` : engine, async sub => {
      const [base, media, goalSpec] = searchRoutes.find(([, route]) => route.engine === engine);
      const startUrl = `${base}?${new URLSearchParams({ [media.param]: "alpha", ...media.fixed })}`;
      const expected = ["Alpha", "Beta", "Gamma"].map((label, i) => ({
        key: `${media.origin ?? "https://example.org"}/wiki/${label}`, label, engine,
        ...(["google", "bing", "github", "wikipedia"].includes(engine) ? { page: 1 } : {}),
        query: "alpha", linkKind: "direct", snippet: i === 1 || card === "section" ? null : `Summary ${i}`,
        snippetStatus: i === 1 || card === "section" ? "not_present_in_card" : "observed",
      }));
      const cards = expected.map(({ key, label }, i) => `<${card}>
        ${title.replace("KEY", key).replace("LABEL", label)}
        <span ${excluded}>Excluded</span><span hidden>Hidden</span>
        <span style="position:relative">Covered<i style="position:absolute;inset:0;background:black"></i></span>
        <span style="position:absolute;top:4000px">Outside</span>
        ${i === 1 ? "" : `<p>Summary   <b>${i}</b></p>`}
      </${card.split(" ")[0]}>`).join("");
      const body = `<!doctype html><${list}>${cards}</${list.split(" ")[0]}>`;
      const page = await browser.newPage();
      sub.after(() => page.close());
      await page.route("**/*", route => route.request().url() === startUrl
        ? route.fulfill({ contentType: "text/html", body }) : route.abort());
      await page.goto(startUrl);
      const frame = await page.evaluate(observe, { goalSpec, media, startUrl, prior: [], pageNumber: 1, riskSource: "^never$" });
      assert.deepEqual(frame.elements.filter(el => el.itemKey).map(el => JSON.parse(el.itemFieldsJson)), expected);
    });
  }
});
