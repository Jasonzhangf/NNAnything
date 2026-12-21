import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const enc = new TextEncoder();
const dec = new TextDecoder();

function loadChip(chipId, version = "0.1.0") {
  const dir = resolve("chips/sealed", chipId, version);
  const manifest = JSON.parse(readFileSync(resolve(dir, "manifest.json"), "utf8"));
  assert.equal(manifest.chip_id, chipId);
  assert.equal(manifest.version, version);
  assert.equal(manifest.abi_version, 1);
  assert.equal(manifest.pure_no_imports, true);
  assert.equal(manifest.conformance_status, "PASS");
  const bytes = readFileSync(resolve(dir, manifest.wasm_file));
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0, `${chipId}: must have zero host imports`);
  const inst = new WebAssembly.Instance(mod, {});
  const ex = inst.exports;
  assert.equal(Number(ex.chip_abi_version()), 1);
  return { manifest, ex };
}

function evalChip(ex, tableText, inputText, outCap = 256, fillByte = 0xaa) {
  const tb = enc.encode(tableText);
  const ib = enc.encode(inputText);
  const tp = tb.length ? Number(ex.chip_alloc(tb.length)) : 0;
  const ip = ib.length ? Number(ex.chip_alloc(ib.length)) : 0;
  const op = outCap ? Number(ex.chip_alloc(outCap)) : 0;
  try {
    if (tb.length) new Uint8Array(ex.memory.buffer, tp, tb.length).set(tb);
    if (ib.length) new Uint8Array(ex.memory.buffer, ip, ib.length).set(ib);
    if (outCap) new Uint8Array(ex.memory.buffer, op, outCap).fill(fillByte);
    const code = Number(ex.chip_eval(tp, tb.length, ip, ib.length, op, outCap));
    const slice = new Uint8Array(ex.memory.buffer, op, outCap);
    return {
      code,
      output: code >= 0 ? dec.decode(slice.subarray(0, code)) : null,
      untouched: slice.every((b) => b === fillByte),
    };
  } finally {
    if (op) ex.chip_dealloc(op, outCap);
    if (ip) ex.chip_dealloc(ip, ib.length);
    if (tp) ex.chip_dealloc(tp, tb.length);
  }
}

test("sealed score-gate-chip enforces ABI, table switching, fail-closed errors, and zero memory growth", () => {
  const { ex } = loadChip("score-gate-chip");
  const inp = "blocked=disabled\nfirst=2.0\nsecond=2.0\n";
  assert.equal(evalChip(ex, "threshold=1.0\ntie_break=first\n", inp).output, "ADMIT:first:1");
  assert.equal(evalChip(ex, "threshold=1.0\ntie_break=last\nadmit_code=PICK\n", inp).output, "PICK:second:2");

  // Fail-closed -1..-5 without mutating output buffer
  assert.equal(Number(ex.chip_eval(0, 4, 1, 4, 1, 4)), -1);
  for (const [tbl, data, expected] of [
    ["threshold=bad\n", "a=1\n", -2],
    ["threshold=0.5\n", "", -3],
    ["threshold=0.5\n", "a=NaN\n", -3],
    ["threshold=5.0\n", "a=1.0\n", -5],
  ]) {
    const r = evalChip(ex, tbl, data);
    assert.equal(r.code, expected);
    assert.equal(r.untouched, true);
  }
  const tiny = evalChip(ex, "threshold=0.0\n", "long_candidate=1.0\n", 4);
  assert.equal(tiny.code, -4);
  assert.equal(tiny.untouched, true);

  // Zero linear-memory page growth over 1000 resident-table iterations
  const tb = enc.encode("threshold=0.5\nmin_margin=0.1\nadmit_code=OK\n");
  const ib = enc.encode("a=disabled\nb=1.8\nc=0.4\n");
  const tp = Number(ex.chip_alloc(tb.length));
  const ip = Number(ex.chip_alloc(ib.length));
  const op = Number(ex.chip_alloc(64));
  try {
    new Uint8Array(ex.memory.buffer, tp, tb.length).set(tb);
    new Uint8Array(ex.memory.buffer, ip, ib.length).set(ib);
    const pagesBefore = ex.memory.buffer.byteLength;
    for (let i = 0; i < 1000; i++) {
      assert.ok(Number(ex.chip_eval(tp, tb.length, ip, ib.length, op, 64)) > 0);
    }
    assert.equal(ex.memory.buffer.byteLength, pagesBefore);
  } finally {
    ex.chip_dealloc(op, 64);
    ex.chip_dealloc(ip, ib.length);
    ex.chip_dealloc(tp, tb.length);
  }
});

test("sealed box-nms-chip enforces ABI, table switching, fail-closed errors, and zero memory growth", () => {
  const { ex } = loadChip("box-nms-chip");
  const inp = "b1,3.0,10,10,100,40\nb2,1.0,20,10,100,40\nb3,2.0,300,300,40,40\n";
  assert.equal(evalChip(ex, "iou_threshold=0.5\nmode=suppress\n", inp).output, "b1,b3");
  assert.equal(
    evalChip(ex, "iou_threshold=0.5\nmode=merge\n", inp).output,
    "b1:10,10,110,40;b3:300,300,40,40",
  );

  assert.equal(Number(ex.chip_eval(0, 4, 1, 4, 1, 4)), -1);
  for (const [tbl, data, expected] of [
    ["iou_threshold=1.5\n", "a,1,0,0,10,10\n", -2],
    ["iou_threshold=0.5\n", "", -3],
    ["iou_threshold=0.5\n", "a,1,0,0,0,10\n", -3],
    ["iou_threshold=0.5\nwin=0,0,5,5\n", "a,1,50,50,10,10\n", -5],
  ]) {
    const r = evalChip(ex, tbl, data);
    assert.equal(r.code, expected);
    assert.equal(r.untouched, true);
  }
  const tiny = evalChip(ex, "iou_threshold=0.5\n", "very_long_id,1,0,0,10,10\n", 4);
  assert.equal(tiny.code, -4);
  assert.equal(tiny.untouched, true);

  const tb = enc.encode("iou_threshold=0.5\nmode=suppress\nmin_area=100\nwin=0,0,1280,800\n");
  const ib = enc.encode(inp);
  const tp = Number(ex.chip_alloc(tb.length));
  const ip = Number(ex.chip_alloc(ib.length));
  const op = Number(ex.chip_alloc(128));
  try {
    new Uint8Array(ex.memory.buffer, tp, tb.length).set(tb);
    new Uint8Array(ex.memory.buffer, ip, ib.length).set(ib);
    const pagesBefore = ex.memory.buffer.byteLength;
    for (let i = 0; i < 1000; i++) {
      assert.ok(Number(ex.chip_eval(tp, tb.length, ip, ib.length, op, 128)) > 0);
    }
    assert.equal(ex.memory.buffer.byteLength, pagesBefore);
  } finally {
    ex.chip_dealloc(op, 128);
    ex.chip_dealloc(ip, ib.length);
    ex.chip_dealloc(tp, tb.length);
  }
});
