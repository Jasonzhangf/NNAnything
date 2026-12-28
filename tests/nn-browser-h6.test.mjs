import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const env = {
  ...process.env,
  NN_BROWSER_BACKEND: "http-viewport",
  NN_BROWSER_PLAYWRIGHT: process.env.NN_BROWSER_PLAYWRIGHT || "/opt/homebrew/lib/node_modules/playwright",
  NN_BROWSER_DRIVER_PATH: resolve("application/browser-runner/driver.mjs"),
};
const bin = env.NN_BROWSER_H3_CANDIDATE_BIN || resolve("dist/bin/nn-browser");

test("H6 search --read-top K sealed contract & failure isolation", async t => {
  const dir = mkdtempSync(join(tmpdir(), "h6-"));
  const dbPath = join(dir, "h6.sqlite3");

  let baseUrl = "";
  let searchBaseUrl = "";
  const server = createServer((req, res) => {
    const u = new URL(req.url, baseUrl);
    if (u.pathname === "/search-dedup-404") {
      res.writeHead(200, { "content-type": "text/html;charset=utf-8" });
      res.end(`<!doctype html><html><body>
        <ol id="b_results">
          <li class="b_algo"><h2><a href="${baseUrl}/article-ok">FiLM Paper Overview</a></h2><p>Feature-wise linear modulation paper summary.</p></li>
          <li class="b_algo"><h2><a href="${baseUrl}/article-ok">FiLM Paper Duplicate</a></h2><p>Duplicate link should be deduplicated.</p></li>
          <li class="b_algo"><h2><a href="${baseUrl}/article-404">Broken Result</a></h2><p>This link returns 404.</p></li>
          <li class="b_algo"><h2><a href="${baseUrl}/article-second">Second Good</a></h2><p>Should not be needed when top=2 hits ok+404.</p></li>
        </ol>
      </body></html>`);
      return;
    }
    if (u.pathname === "/search-captcha-and-ssrf") {
      res.writeHead(200, { "content-type": "text/html;charset=utf-8" });
      res.end(`<!doctype html><html><body>
        <ol id="b_results">
          <li class="b_algo"><h2><a href="${baseUrl}/captcha">Protected Page</a></h2><p>Gated page summary.</p></li>
          <li class="b_algo"><h2><a href="http://169.254.169.254/latest/meta-data">Metadata SSRF</a></h2><p>Should be blocked by SSRF guard.</p></li>
          <li class="b_algo"><h2><a href="${baseUrl}/article-ok">Surviving Page</a></h2><p>Should still be read despite prior failures.</p></li>
        </ol>
      </body></html>`);
      return;
    }
    if (u.pathname === "/article-ok") {
      res.writeHead(200, { "content-type": "text/html;charset=utf-8" });
      res.end(`<!doctype html><html><body><main><h1>FiLM Paper</h1><p>Feature-wise linear modulation conditions neural layers via affine parameters.</p></main></body></html>`);
      return;
    }
    if (u.pathname === "/captcha") {
      res.writeHead(200, { "content-type": "text/html;charset=utf-8" });
      res.end(`<!doctype html><html><body><p>Verify you are human</p></body></html>`);
      return;
    }
    if (u.pathname === "/redirect-ssrf") {
      res.writeHead(302, { Location: `http://user:pass@127.0.0.1:${server.address().port}/article-ok` });
      res.end();
      return;
    }
    res.writeHead(404, { "content-type": "text/html;charset=utf-8" });
    res.end("<h1>Not Found</h1>");
  });

  await new Promise(r => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  searchBaseUrl = `http://localhost:${server.address().port}`;
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const invoke = (args, expectedRc = 0) =>
    new Promise(resolvePromise => {
      execFile(bin, [...args, "--db-path", dbPath], { env, timeout: 60000 }, (err, stdout, stderr) => {
        resolvePromise([err?.code ?? 0, stdout, stderr]);
      });
    }).then(([code, stdout, stderr]) => {
      assert.equal(code, expectedRc, `rc=${code} expected=${expectedRc}\nstdout=${stdout}\nstderr=${stderr}`);
      return JSON.parse(stdout);
    });

  await t.test("reject invalid --read-top and unguarded fixture url", async () => {
    for (const badArgs of [
      ["search", "--engine", "bing", "--query", "FiLM", "--read-top", "0"],
      ["search", "--engine", "bing", "--query", "FiLM", "--read-top", "6"],
      ["search", "--engine", "bing", "--query", "FiLM", "--read-top", "abc"],
      ["search", "--engine", "bing", "--query", "FiLM", "--read-top", "2", "--fixture-search-url", `${searchBaseUrl}/search-dedup-404`],
    ]) {
      const out = await invoke(badArgs, 1);
      assert.equal(out.ok, false);
      assert.equal(out.errorCode, "ARGUMENTS_INVALID");
    }
  });

  await t.test("dedup + read-top 2 + 404 isolation + parent_run_id in shared DB", async () => {
    const res = await invoke([
      "search", "--engine", "bing", "--query", "FiLM", "--top", "3", "--read-top", "2",
      "--allow-loopback-fixture", "--fixture-search-url", `${searchBaseUrl}/search-dedup-404`,
    ]);
    assert.equal(res.ok, true);
    assert.equal(res.engine, "bing");
    assert.equal(res.query, "FiLM");
    assert.equal(res.searchStatus, "Achieved");
    assert.ok(res.searchRunId.startsWith("run-"));
    assert.equal(res.searchResults.length, 3);
    assert.equal(res.pages.length, 2);

    assert.equal(res.pages[0].url, `${baseUrl}/article-ok`);
    assert.equal(res.pages[0].status, "achieved");
    assert.ok(res.pages[0].blockCount >= 2);
    assert.match(res.pages[0].excerpt, /Feature-wise linear modulation/);

    assert.equal(res.pages[1].url, `${baseUrl}/article-404`);
    assert.equal(res.pages[1].status, "unassessed");
    assert.equal(res.pages[1].blockCount, 0);
    assert.equal(res.pages[1].excerpt, null);
    assert.match(res.pages[1].reason, /HTTP_STATUS_404/);

    const children = execFileSync(
      "sqlite3",
      [dbPath, `SELECT run_id, goal_kind, parent_run_id FROM episodes WHERE parent_run_id='${res.searchRunId}' ORDER BY created_at_ms;`],
      { encoding: "utf8" },
    ).trim().split("\n").filter(Boolean);
    assert.equal(children.length, 2);
    for (const row of children) {
      assert.ok(row.includes("page_read"));
      assert.ok(row.endsWith(res.searchRunId));
    }
  });

  await t.test("captcha + private-IP SSRF isolation without blocking valid page", async () => {
    const res = await invoke([
      "search", "--engine", "bing", "--query", "FiLM", "--top", "5", "--read-top", "3",
      "--allow-loopback-fixture", "--fixture-search-url", `${searchBaseUrl}/search-captcha-and-ssrf`,
    ]);
    assert.equal(res.ok, true);
    assert.equal(res.pages.length, 3);

    assert.equal(res.pages[0].url, `${baseUrl}/captcha`);
    assert.equal(res.pages[0].status, "paused_human");

    assert.equal(res.pages[1].url, "http://169.254.169.254/latest/meta-data");
    assert.equal(res.pages[1].status, "unassessed");
    assert.equal(res.pages[1].runId, null);
    assert.equal(res.pages[1].reason, "UNSAFE_URL_SSRF");

    assert.equal(res.pages[2].url, `${baseUrl}/article-ok`);
    assert.equal(res.pages[2].status, "achieved");
    assert.ok(res.pages[2].blockCount >= 2);
  });

  await t.test("redirect to private IP blocked when ssrfGuard=true", async () => {
    const goal = JSON.stringify({
      goalKind: "page_read",
      profileId: "iso-search",
      url: `${baseUrl}/redirect-ssrf`,
      ssrfGuard: true,
      allowLoopbackFixture: true,
      conditions: [{ id: "blocks", kind: "extract_items", targetCount: 60 }],
    });
    const out = await invoke(["run", "--goal", goal], 3);
    assert.equal(out.status, "Unachievable");
    assert.match(out.message, /REDIRECT_SSRF_BLOCKED/);
  });
});
