import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function verifySeseAcyclicGraph(relPath, expectedNodes, expectedEdges) {
  const full = path.join(ROOT, relPath);
  assert.ok(fs.existsSync(full), `missing workflow graph: ${relPath}`);
  const graph = JSON.parse(fs.readFileSync(full, 'utf8'));
  assert.equal(graph.nodes.length, expectedNodes, `${relPath} node count`);
  assert.equal(graph.edges.length, expectedEdges, `${relPath} edge count`);
  assert.equal(graph.inputs.length, 1, `${relPath} must have single graph input`);
  assert.equal(graph.outputs.length, 1, `${relPath} must have single graph output`);

  const nodeMap = new Map(graph.nodes.map((n) => [n.id, n]));
  assert.equal(nodeMap.size, graph.nodes.length, `${relPath} duplicate node IDs`);

  const inDeg = new Map(graph.nodes.map((n) => [n.id, 0]));
  const outDeg = new Map(graph.nodes.map((n) => [n.id, 0]));
  const adj = new Map(graph.nodes.map((n) => [n.id, []]));

  for (const e of graph.edges) {
    assert.ok(nodeMap.has(e.from), `${relPath} unknown edge.from ${e.from}`);
    assert.ok(nodeMap.has(e.to), `${relPath} unknown edge.to ${e.to}`);
    const fromOut = nodeMap.get(e.from).output.id;
    assert.equal(e.arc_id, fromOut, `${relPath} arc_id must match producer output id`);
    assert.ok(nodeMap.get(e.to).inputs.includes(e.arc_id), `${relPath} consumer must declare arc_id input`);
    outDeg.set(e.from, outDeg.get(e.from) + 1);
    inDeg.set(e.to, inDeg.get(e.to) + 1);
    adj.get(e.from).push(e.to);
  }

  const sources = [...inDeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  const sinks = [...outDeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  assert.equal(sources.length, 1, `${relPath} SESE requires exactly 1 entry node`);
  assert.equal(sinks.length, 1, `${relPath} SESE requires exactly 1 exit node`);
  assert.deepEqual(nodeMap.get(sources[0]).inputs, [graph.inputs[0].id]);
  assert.equal(nodeMap.get(sinks[0]).output.id, graph.outputs[0]);

  // Kahn topological sort checks acyclicity and full reachability
  const queue = [...sources];
  const deg = new Map(inDeg);
  let visited = 0;
  while (queue.length > 0) {
    const cur = queue.shift();
    visited += 1;
    for (const nxt of adj.get(cur)) {
      deg.set(nxt, deg.get(nxt) - 1);
      if (deg.get(nxt) === 0) queue.push(nxt);
    }
  }
  assert.equal(visited, graph.nodes.length, `${relPath} contains cycle or unreachable nodes`);
}

test('modular foundry SESE workflow graphs are acyclic single-entry single-exit', () => {
  verifySeseAcyclicGraph('workflows/code-modular-chip-dispatch.graph.json', 5, 4);
  verifySeseAcyclicGraph('workflows/code-operator-foundry-promotion.graph.json', 6, 5);
  verifySeseAcyclicGraph('workflows/code-adaptive-check.graph.json', 4, 3);
  verifySeseAcyclicGraph('workflows/code-unused-verify.graph.json', 4, 3);
});

test('unified reasoning roadmap and modular foundry docs resolve all relative Markdown links', () => {
  const docsToCheck = [
    'docs/unified-reasoning-roadmap-and-contract.md',
    'docs/implementation/nncode-modular-foundry-and-dual-promotion.md',
  ];
  const linkRe = /\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)/g;
  for (const relDoc of docsToCheck) {
    const absDoc = path.join(ROOT, relDoc);
    assert.ok(fs.existsSync(absDoc), `missing doc ${relDoc}`);
    const content = fs.readFileSync(absDoc, 'utf8');
    for (const m of content.matchAll(linkRe)) {
      const target = m[1].trim();
      if (/^[a-z]+:\/\//i.test(target)) continue;
      const resolved = path.resolve(path.dirname(absDoc), target);
      assert.ok(fs.existsSync(resolved), `${relDoc} broken relative link -> ${target}`);
    }
  }
});

test('project memory JSONL ledgers and index links are consistent', () => {
  const indexTxt = fs.readFileSync(path.join(ROOT, 'memory/index.md'), 'utf8');
  for (const ledger of ['memory/plan.jsonl', 'memory/lesson.jsonl', 'memory/path.jsonl']) {
    const lines = fs.readFileSync(path.join(ROOT, ledger), 'utf8').trim().split('\n');
    const seenIds = new Set();
    for (const line of lines) {
      const row = JSON.parse(line);
      assert.ok(typeof row.id === 'string' && row.id.length > 0, `missing memory id in ${ledger}`);
      seenIds.add(row.id);
      if (row.detail_path) {
        const absDetail = path.join(ROOT, row.detail_path);
        assert.ok(fs.existsSync(absDetail), `${ledger} missing detail_path ${row.detail_path}`);
      }
    }
    assert.ok(seenIds.size > 0, `${ledger} must be non-empty`);
  }
  assert.ok(indexTxt.includes('L3/plan-nncode-modular-foundry-dual-promotion-20261230.md'));
  assert.ok(indexTxt.includes('L3/lesson-film-two-stage-symmetric-pretrain-20261231.md'));
  assert.ok(indexTxt.includes('L3/path-nncode-external-foundry-layout-20261231.md'));
});

test('AppSDK requirements ledger binds FEAT-proj-cb4a27fd-0010 and FEAT-proj-cb4a27fd-0011 cleanly', () => {
  const req = JSON.parse(fs.readFileSync(path.join(ROOT, '.appsdk/requirements.json'), 'utf8'));
  assert.equal(req.project_id, 'nnanything');
  const feat10 = req.changes.find(
    (c) => c.result?.requirement_id === 'req-nn-code-modular-foundry-dual-promotion',
  );
  assert.ok(feat10, 'missing req-nn-code-modular-foundry-dual-promotion');
  assert.equal(feat10.result.status, 'active');
  assert.ok(feat10.result.text.includes('FEAT-proj-cb4a27fd-0010'));

  const feat11 = req.changes.find(
    (c) => c.result?.requirement_id === 'req-nn-code-modular-chip-loader-and-foundry-archiver',
  );
  assert.ok(feat11, 'missing req-nn-code-modular-chip-loader-and-foundry-archiver');
  assert.equal(feat11.result.status, 'active');
  assert.ok(feat11.result.text.includes('FEAT-proj-cb4a27fd-0011'));

  const feat12 = req.changes.find(
    (c) => c.result?.requirement_id === 'req-nn-code-auto-harvest-and-adaptive-ast-check',
  );
  assert.ok(feat12, 'missing req-nn-code-auto-harvest-and-adaptive-ast-check');
  assert.equal(feat12.result.status, 'active');
  assert.ok(feat12.result.text.includes('FEAT-proj-cb4a27fd-0012'));

  const feat13 = req.changes.find(
    (c) => c.result?.requirement_id === 'req-nn-code-check-prediff-cap-and-rc1-precedence',
  );
  assert.ok(feat13, 'missing req-nn-code-check-prediff-cap-and-rc1-precedence');
  assert.equal(feat13.result.status, 'active');
  assert.ok(feat13.result.text.includes('FEAT-proj-cb4a27fd-0013'));

  const feat14 = req.changes.find(
    (c) => c.result?.requirement_id === 'req-nn-code-deterministic-ast-gap-closure-and-unused-verifier',
  );
  assert.ok(feat14, 'missing req-nn-code-deterministic-ast-gap-closure-and-unused-verifier');
  assert.equal(feat14.result.status, 'active');
  assert.ok(feat14.result.text.includes('FEAT-proj-cb4a27fd-0014'));
});
