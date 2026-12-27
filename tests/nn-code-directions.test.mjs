import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BIN = join(ROOT, 'dist/bin/nn-code');
const HUMANAGENT = '/Volumes/extension/code/humanagent';

function decodeMatchRow(payload, row) {
  const indexed = payload.compactFormat === 'short_keys_indexed';
  const resolveField = (dictKey, shortKey, longKey) => {
    const raw = row[shortKey] ?? row[longKey];
    if (indexed && typeof raw === 'number' && Array.isArray(payload[dictKey])) {
      return payload[dictKey][raw] ?? null;
    }
    return raw ?? null;
  };
  return {
    file: resolveField('files', 'f', 'file'),
    kind: resolveField('kinds', 'k', 'kind'),
    caller: resolveField('callers', 'fn', 'caller'),
    callee: row.callee ?? row.linkedSymbol ?? row.symbol ?? null,
    line: row.l ?? row.line ?? null,
    col: row.c ?? row.col ?? null,
  };
}

function runNnCode(args, dbPath) {
  const fullArgs = [...args, '--db-path', dbPath];
  const proc = spawnSync(BIN, fullArgs, {
    cwd: ROOT,
    env: { ...process.env, NN_CODE_NO_AUTO_DAEMON: '1' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.ifError(proc.error);
  const parsed = proc.stdout.trim() ? JSON.parse(proc.stdout) : null;
  return { status: proc.status, json: parsed, stdout: proc.stdout, stderr: proc.stderr };
}

function withTempDb(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'nn-code-directions-'));
  try {
    return fn(join(dir, 'state.sqlite3'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('calls --direction supports callers, callees, both, and rejects invalid', () => {
  withTempDb((db) => {
    const base = [
      'calls',
      '--repo', HUMANAGENT,
      '--scope', 'crates/ha-runtime/src/dispatch',
      '--language', 'rust',
      '--symbol', 'handle_kernel_tool',
      '--compact',
    ];

    const callees = runNnCode([...base, '--direction', 'callees'], db);
    assert.equal(callees.status, 0, JSON.stringify(callees));
    assert.ok(callees.json, 'callees JSON output required');
    const calleeRows = (callees.json.verifiedMatches ?? []).map((r) => decodeMatchRow(callees.json, r));
    const calleeText = JSON.stringify(callees.json);
    assert.ok(
      calleeRows.some((r) => r.callee === 'handle_kernel_tool_with_save_tail')
        || calleeText.includes('handle_kernel_tool_with_save_tail'),
      `callees must include handle_kernel_tool_with_save_tail: ${calleeText}`,
    );

    const callers = runNnCode([...base, '--direction', 'callers'], db);
    assert.equal(callers.status, 0, JSON.stringify(callers));
    assert.ok(callers.json, 'callers JSON output required');
    const callerRows = (callers.json.verifiedMatches ?? []).map((r) => decodeMatchRow(callers.json, r));
    assert.ok(
      callerRows.some((r) => typeof r.file === 'string' && r.file.includes('escalation_comm.rs')),
      `callers must include escalation_comm.rs: ${JSON.stringify(callerRows)}`,
    );

    const both = runNnCode([...base, '--direction', 'both'], db);
    assert.equal(both.status, 0, JSON.stringify(both));
    assert.ok(both.json, 'both JSON output required');
    const bothRows = (both.json.verifiedMatches ?? []).map((r) => decodeMatchRow(both.json, r));
    const bothText = JSON.stringify(both.json);
    assert.ok(
      bothRows.some((r) => typeof r.file === 'string' && r.file.includes('escalation_comm.rs')),
      `both must include caller entry escalation_comm.rs: ${JSON.stringify(bothRows)}`,
    );
    assert.ok(
      bothText.includes('handle_kernel_tool_with_save_tail'),
      `both must include callee entry handle_kernel_tool_with_save_tail: ${bothText}`,
    );

    const invalid = runNnCode([...base, '--direction', 'invalid'], db);
    assert.equal(invalid.status, 4, JSON.stringify(invalid));
    assert.equal(invalid.json?.reasonCode, 'ARGUMENTS_INVALID', JSON.stringify(invalid.json));
  });
});

test('value-flow --direction supports origin, sink, and both on effective_call', () => {
  withTempDb((db) => {
    const base = [
      'value-flow',
      '--repo', HUMANAGENT,
      '--scope', 'crates/ha-runtime/src/dispatch/mod.rs',
      '--language', 'rust',
      '--symbol', 'effective_call',
      '--auto-anchor',
      '--compact',
    ];

    const origin = runNnCode([...base, '--direction', 'origin'], db);
    assert.equal(origin.status, 0, JSON.stringify(origin));
    const originKinds = (origin.json?.verifiedMatches ?? []).map((r) => decodeMatchRow(origin.json, r).kind);
    assert.ok(
      originKinds.includes('flow_origin_write'),
      `origin must include flow_origin_write: ${JSON.stringify(originKinds)}`,
    );

    const sink = runNnCode([...base, '--direction', 'sink'], db);
    assert.equal(sink.status, 0, JSON.stringify(sink));
    const sinkKinds = (sink.json?.verifiedMatches ?? []).map((r) => decodeMatchRow(sink.json, r).kind);
    assert.ok(
      sinkKinds.includes('flow_sink_read'),
      `sink must include flow_sink_read: ${JSON.stringify(sinkKinds)}`,
    );

    const both = runNnCode([...base, '--direction', 'both'], db);
    assert.equal(both.status, 0, JSON.stringify(both));
    const bothKinds = (both.json?.verifiedMatches ?? []).map((r) => decodeMatchRow(both.json, r).kind);
    assert.ok(
      bothKinds.includes('flow_origin_write'),
      `both must include flow_origin_write: ${JSON.stringify(bothKinds)}`,
    );
    assert.ok(
      bothKinds.includes('flow_sink_read'),
      `both must include flow_sink_read: ${JSON.stringify(bothKinds)}`,
    );
  });
});
