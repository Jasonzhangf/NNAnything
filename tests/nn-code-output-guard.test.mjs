import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BIN = join(ROOT, 'dist/bin/nn-code');
const MODEL = join(ROOT, 'dist/models/nn-code-policy.nnbin');

// The shell creates the fixture before exec, so its PID is the saving CLI's PID.
// No timing hook or production test instrumentation is needed.
for (const command of ['train', 'tick']) {
  for (const scenario of ['normal', 'model-file', 'model-symlink', 'package-file', 'package-symlink']) {
    test(`${command} exclusively creates candidate temporary files: ${scenario}`, () => {
      const dir = mkdtempSync(join(tmpdir(), 'nn-output-temporary-'));
      try {
        const home = join(dir, 'home');
        const base = join(dir, 'base.nnbin');
        const db = join(dir, 'state.sqlite3');
        const out = command === 'tick'
          ? join(dir, 'models-candidate/nn-code-policy.diagnostic.nnbin') : join(dir, 'out.nnbin');
        const pkg = out.replace(/\.nnbin$/, '.package.json');
        mkdirSync(dirname(out), { recursive: true });
        copyFileSync(MODEL, base);
        const protectedBytes = readFileSync(base);
        const env = { ...process.env, NN_CODE_HOME: home, NN_CODE_MODEL: base, NN_CODE_NO_AUTO_DAEMON: '1' };
        const run = (args, fixture = false) => {
          const asset = scenario.startsWith('package-') ? pkg : out;
          const prefix = asset.replace(/\.[^.]+$/, '') + (asset === pkg ? '.json.' : '.nnbin.');
          const script = 'kind=$1; prefix=$2; base=$3; shift 3; tmp="${prefix}$$.tmp"; '
            + 'case "$kind" in *-symlink) ln -s "$base" "$tmp" || exit 90;; '
            + '*-file) printf "existing temporary sentinel\\n" > "$tmp" || exit 91;; esac; exec "$@"';
          const r = fixture
            ? spawnSync('/bin/sh', ['-c', script, 'temporary-fixture', scenario, prefix, base, BIN, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 60_000 })
            : spawnSync(BIN, args, { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
          assert.ifError(r.error);
          return { status: r.status, json: JSON.parse(r.stdout), stderr: r.stderr, pid: r.pid, prefix };
        };
        writeFileSync(join(dir, 'sample.ts'), 'export function dispatchJob() {}\n');
        const query = ['discover-verify', '--repo', dir, '--scope', 'sample.ts', '--language', 'ts', '--symbol', 'dispatchJob', '--model', base, '--db-path', db];
        assert.equal(run([...query, '--max-steps', '1']).status, 2);
        assert.equal(run(['flywheel', 'label', '--db-path', db, '--force-train-bucket']).status, 0);
        const result = run(command === 'tick'
          ? ['flywheel', 'tick', '--db-path', db, '--base-model', base, '--force-train', '--force-train-bucket']
          : ['flywheel', 'train', '--db-path', db, '--base-model', base, '--out', out, '--package-out', pkg, '--force-train-bucket'], true);
        assert.ok(readFileSync(base).equals(protectedBytes), 'temporary collision must not overwrite the active model');
        assert.equal(run(query).status, 0, 'a fresh process must still infer with the protected model');
        if (scenario === 'normal') {
          assert.equal(result.status, 0, JSON.stringify(result));
          assert.equal(result.json.promoted, false);
          assert.ok(readFileSync(out).subarray(0, 8).equals(Buffer.from('NNBIN001')));
          assert.equal(JSON.parse(readFileSync(pkg, 'utf8')).schema, 'nnanything.unified.model-package.v1');
          assert.equal(run(query.map(arg => arg === base ? out : arg)).status, 0, 'saved candidate reloads in a fresh process');
          assert.deepEqual(readdirSync(dirname(out)).filter(name => name.endsWith('.tmp')), []);
        } else {
          assert.equal(result.status, 4, JSON.stringify(result));
          assert.match(result.json.message, /create temporary .*File exists/);
          const tmp = `${result.prefix}${result.pid}.tmp`;
          if (scenario.endsWith('symlink')) {
            assert.ok(lstatSync(tmp).isSymbolicLink(), 'collision must not remove the existing link');
            assert.equal(readlinkSync(tmp), base);
          } else {
            assert.equal(readFileSync(tmp, 'utf8'), 'existing temporary sentinel\n');
          }
          assert.equal(existsSync(pkg), false, 'conflicting temporary file must not be published');
          if (scenario.startsWith('model-')) assert.equal(existsSync(out), false);
        }
      } finally { rmSync(dir, { recursive: true, force: true }); }
    });
  }
}

for (const scenario of ['base', 'relative-parent', 'symlink-file', 'symlink-parent', 'hardlink', 'global', 'active', 'base-package', 'global-package', 'active-package', 'missing-package', 'package-to-model', 'model-to-package', 'outputs-alias', 'tick-base', 'tick-active', 'tick-package']) {
  test(`candidate output rejects ${scenario} before writing either asset`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'nn-output-guard-'));
    try {
      const home = join(dir, 'home');
      const base = join(dir, 'base.nnbin');
      const global = join(home, 'models/nn-code-policy.nnbin');
      const active = join(dir, 'active.nnbin');
      const db = join(dir, 'state.sqlite3');
      const candidate = join(dir, 'models-candidate/nn-code-policy.candidate.nnbin');
      mkdirSync(dirname(global), { recursive: true });
      mkdirSync(dirname(candidate), { recursive: true });
      for (const p of [base, global, active]) {
        copyFileSync(MODEL, p);
        writeFileSync(p.replace(/\.nnbin$/, '.package.json'), 'protected package\n');
      }
      const env = { ...process.env, NN_CODE_HOME: home, NN_CODE_MODEL: active, NN_CODE_NO_AUTO_DAEMON: '1' };
      const run = args => {
        const r = spawnSync(BIN, args, { cwd: dir, env, encoding: 'utf8', timeout: 60_000 });
        assert.ifError(r.error);
        return { status: r.status, json: JSON.parse(r.stdout), stderr: r.stderr };
      };
      writeFileSync(join(dir, 'sample.ts'), 'export function dispatchJob() {}\n');
      const q = run(['discover-verify', '--repo', dir, '--scope', 'sample.ts', '--language', 'ts', '--symbol', 'dispatchJob', '--model', base, '--max-steps', '1', '--db-path', db]);
      assert.equal(q.status, 2);
      assert.equal(run(['flywheel', 'label', '--db-path', db, '--force-train-bucket']).status, 0);
      let out = join(dir, 'out.nnbin');
      let pkg = join(dir, 'out.package.json');
      let trainBase = base;
      const packageOf = p => p.replace(/\.nnbin$/, '.package.json');
      if (scenario === 'base') out = base;
      if (scenario === 'relative-parent') { mkdirSync(join(dir, 'nested')); out = 'nested/../base.nnbin'; }
      if (scenario === 'symlink-file') { out = join(dir, 'alias.nnbin'); symlinkSync(base, out); }
      if (scenario === 'symlink-parent') { symlinkSync(home, join(dir, 'alias')); out = join(dir, 'alias/models/nn-code-policy.nnbin'); }
      if (scenario === 'hardlink') { out = join(dir, 'alias.nnbin'); linkSync(base, out); }
      if (scenario === 'global') out = global;
      if (scenario === 'active') out = active;
      if (scenario === 'base-package') pkg = packageOf(base);
      if (scenario === 'global-package') pkg = packageOf(global);
      if (scenario === 'active-package') pkg = packageOf(active);
      if (scenario === 'missing-package') { pkg = packageOf(global); rmSync(pkg); }
      if (scenario === 'package-to-model') pkg = active;
      if (scenario === 'model-to-package') out = packageOf(active);
      if (scenario === 'outputs-alias') { pkg = join(dir, 'pkg-alias'); writeFileSync(out, 'candidate sentinel'); linkSync(out, pkg); }
      if (scenario === 'tick-base') { copyFileSync(base, candidate); trainBase = candidate; }
      if (scenario === 'tick-active') { copyFileSync(active, candidate); env.NN_CODE_MODEL = candidate; }
      if (scenario === 'tick-package') {
        // Protect a companion even when the derived model output is a different file.
        symlinkSync(packageOf(active), packageOf(candidate));
      }
      const paths = [...new Set([base, global, active, candidate, packageOf(base), packageOf(global), packageOf(active), resolve(dir, out), resolve(dir, pkg)])];
      const before = paths.map(p => [p, existsSync(p) ? readFileSync(p) : null]);
      const result = run(scenario.startsWith('tick-')
        ? ['flywheel', 'tick', '--db-path', db, '--base-model', trainBase, '--force-train']
        : ['flywheel', 'train', '--db-path', db, '--base-model', trainBase, '--out', out, '--package-out', pkg]);
      const changed = before.filter(([p, b]) => b === null ? existsSync(p) : !readFileSync(p).equals(b)).map(([p]) => p);
      assert.equal(result.status, 4, JSON.stringify({ result, changed }));
      assert.match(result.json.message, /CANDIDATE_OUTPUT_CONFLICT/);
      assert.deepEqual(changed, [], 'rejection must precede both candidate writes');
      const reload = run(['discover-verify', '--repo', dir, '--scope', 'sample.ts', '--language', 'ts', '--symbol', 'dispatchJob', '--model', base, '--db-path', db]);
      assert.equal(reload.status, 0, JSON.stringify(reload));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}
