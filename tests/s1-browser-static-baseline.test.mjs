import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const sourcePath = join(root, 'scripts/native/browser_static_baseline.rs');
const fixtures = join(root, 'tests/fixtures/s1-browser-competitive');
const manifest = JSON.parse(readFileSync(join(fixtures, 'manifest.json')));
const output = join(fixtures, 'static-baseline-verification.json');
const DIFF_CLASSES = ['fixed', 'regressed', 'retained', 'unresolved', 'unassessed'];
const groups = manifest.groups.filter(g => g.partition === 'verification');
const cases = groups.flatMap(g => g.states.map(s => ({ g, s })));

// Per-example diff class: a rule-vs-model comparison needs both sides assessed.
// An unassessed side yields `unassessed`, never a fabricated fixed/regressed.
const diffClass = (ruleCorrect, modelStatus) =>
  modelStatus === 'unassessed' ? 'unassessed' : (ruleCorrect ? (modelStatus ? 'retained' : 'regressed') : (modelStatus ? 'fixed' : 'unresolved'));

function run(bin, args, stdin) {
  const r = spawnSync(bin, args, { input: stdin, encoding: 'utf8' });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

const recordOf = (g, s, order = g.candidates.map((_, i) => i)) => ({
  candidates: order.map(i => g.candidates[i]),
  goal: s.goal,
  mask: order.map(i => s.legal_mask_pool.mask[i]),
});

function metric(rows) {
  const correct = rows.filter(r => r.rule.correct).length;
  return {
    denominator_name: 'verification candidate-selection states, abstentions included',
    denominator: rows.length,
    correct,
    abstained: rows.filter(r => r.rule.status === 'abstained').length,
    accuracy: correct / rows.length,
  };
}

test('baseline source stays table-driven, geometry-relative, and evaluation-only', () => {
  const source = readFileSync(sourcePath, 'utf8').replace(/^\s*\/\/.*$/gm, '');
  const decision = source.slice(source.indexOf('fn ordered_pool'), source.indexOf('fn parse_candidates'));
  assert.doesNotMatch(decision, /\belse\b|\bswitch\b|\bmatch\b/, 'decision path must not branch by hand');
  assert.doesNotMatch(decision, /for\s+\w+\s+in\s+[^{]*\{\s*if\b/, 'no hand-written loop-with-condition chains');
  assert.doesNotMatch(source, /\bpx\b|pixel|threshold|devicePixelRatio/i, 'no absolute pixel quantity');
  assert.doesNotMatch(source, /querySelector|getElementById|className|classList/, 'no site/CSS selector');
  for (const row of ['fill_account', 'fill_password', 'submit_form', 'bind_search_input', 'card_button_active_anchor',
    'card_button_slot_0', 'card_button_slot_1', 'card_button_slot_2', 'card_button_slot_3',
    'confirm_new_results', 'confirm_terminal', 'observe_loading']) {
    assert.match(source, new RegExp(`name: "${row}"`), `missing static rule row ${row}`);
  }
  const lib = readFileSync(join(root, 'scripts/native/lib.rs'), 'utf8');
  assert.doesNotMatch(lib, /browser_static_baseline/, 'baseline must not be linked into the production lib');
});

test('native static baseline covers every verification state and keeps selection under 100 shuffles each', () => {
  const dir = mkdtempSync(join(root, '.br-base-'));
  try {
    const bin = join(dir, 'baseline');
    run('rustc', ['--edition=2021', sourcePath, '-o', bin]);

    let seed = 271828;
    const shuffled = cases.flatMap(({ g, s }) => Array.from({ length: 100 }, () => {
      const ids = g.candidates.map((_, i) => i);
      for (let i = ids.length - 1; i > 0; i--) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const j = seed % (i + 1);
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
      return recordOf(g, s, ids);
    }));
    const baseInputs = cases.map(({ g, s }) => recordOf(g, s));
    const stdout = run(bin, [], [...baseInputs, ...shuffled].map(v => JSON.stringify(v)).join('\n'));
    const predictions = stdout.trim().split('\n').map(JSON.parse);
    assert.equal(predictions.length, baseInputs.length + shuffled.length);
    assert.equal(cases.length, manifest.partitions.verification.state_count);

    const rows = cases.map(({ g, s }, i) => {
      const prediction = predictions[i];
      const allowed = s.legal_mask_pool.allowed_idx;
      assert.ok(prediction === null || allowed.some(j => g.candidates[j].cand_id === prediction),
        `${s.state_id} selected a masked candidate`);
      assert.deepEqual(predictions.slice(baseInputs.length + 100 * i, baseInputs.length + 100 * (i + 1)),
        Array(100).fill(prediction), `${s.state_id} selection changed under candidate permutation`);
      const gold = g.candidates[s.gold_idx].cand_id;
      const correct = prediction === gold;
      const model = { status: 'unassessed', reason: 'no BR-TRAIN verification prediction file was on disk at capture' };
      return {
        group_id: g.group_id, family_id: g.family_id, state_id: s.state_id, gold,
        competing: s.competing && !g.is_anchor,
        rule: { prediction, correct, status: prediction === null ? 'abstained' : 'selected' },
        model,
        difference: diffClass(correct, model.status),
        rule_already_correct: correct,
        excluded_from_learning_gain: correct,
      };
    });

    const rule = metric(rows);
    const pairs = manifest.counterfactual_pairs
      .filter(p => p.group_ids.every(id => groups.some(g => g.group_id === id)));
    const byState = new Map(rows.map(r => [`${r.group_id}|${r.state_id}`, r]));
    const pairRows = pairs.map(p => ({
      pair_id: p.pair_id,
      rule_pass: [p.a, p.b].every(x => byState.get(`${x.group_id}|${x.state_id}`).rule.correct),
      model: 'unassessed',
    }));

    const report = {
      scope: 'offline evaluation baseline, not production policy',
      partition: 'verification',
      slice: 'legacy',
      rule,
      model: { status: 'unassessed', expected_states: rows.length, assessed_states: 0 },
      difference_classes_denominator: DIFF_CLASSES,
      difference_counts: Object.fromEntries(DIFF_CLASSES
        .map(k => [k, rows.filter(r => r.difference === k).length])),
      rule_all_correct_groups: groups
        .filter(g => rows.filter(r => r.group_id === g.group_id).every(r => r.rule.correct))
        .map(g => g.group_id),
      learning_gain: {
        excluded_items: rows.filter(r => r.excluded_from_learning_gain).length,
        excluded_denominator: rows.length,
        note: 'rule-solved items must not be counted as FiLM learning gain',
      },
      goal_flip: { correct: pairRows.filter(p => p.rule_pass).length, denominator: pairRows.length, pairs: pairRows },
      permutation: { unchanged: shuffled.length, denominator: shuffled.length, measure: 'selected cand_id or abstention' },
      rows,
    };

    assert.equal(rule.denominator, manifest.partitions.verification.state_count);
    assert.equal(rule.correct, rows.filter(r => r.rule.correct).length);
    assert.equal(rule.abstained, rows.filter(r => r.rule.status === 'abstained').length);
    assert.equal(rule.correct + (rule.denominator - rule.correct), rule.denominator);
    assert.equal(rows.filter(r => r.model.status === 'unassessed').length, rule.denominator);
    assert.equal(report.difference_counts.unassessed, rule.denominator);
    for (const side of ['fixed', 'regressed', 'retained', 'unresolved']) {
      assert.equal(report.difference_counts[side], 0, `${side} needs an assessed model side`);
    }
    // Honest finding: this deterministic rule table solves all 21 verification states,
    // so the partition offers no learnable gain and no rule-vs-model regression evidence.
    assert.equal(rule.denominator, 21);
    assert.equal(report.goal_flip.denominator, 15);
    assert.equal(rule.correct, rule.denominator);
    assert.equal(report.learning_gain.excluded_items, rule.denominator);
    assert.equal(report.goal_flip.correct, report.goal_flip.denominator);
    assert.equal(report.permutation.unchanged, report.permutation.denominator);

    const { true_competition: v } = JSON.parse(readFileSync(output, 'utf8'));
    assert.equal(v.partition, 'verification');
    assert.equal(v.rows.length, 8);
    const batch = v.rows.flatMap(({ input }) => {
      const reversed = { ...input, candidates: [...input.candidates].reverse(), mask: [...input.mask].reverse() };
      return [input, ...Array(50).fill([input, reversed]).flat()];
    });
    const actual = run(bin, [], batch.map(x => JSON.stringify(x)).join('\n')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(actual, v.rows.flatMap(r => Array(101).fill(r.rule.prediction)));
    const byId = new Map(v.rows.map(r => [r.id, r]));
    assert.equal(byId.size, 8);
    for (const r of v.rows) {
      assert.equal(r.partition, 'verification');
      assert.deepEqual(r.input.mask, [true, true]);
      assert.deepEqual(r.gold, [r.input.candidates[r.gold_idx[0]].cand_id]);
      assert.equal(r.rule.correct, r.rule.prediction === r.gold[0]);
      assert.equal(r.excluded_from_learning_gain, r.rule.correct);
      assert.equal(r.relation_oracle.prediction, r.gold[0]);
      assert.deepEqual(r.permutation, { unchanged: 100, denominator: 100 });
      assert.deepEqual([r.parent.status, r.reloaded_candidate.status, r.difference], Array(3).fill('unassessed'));
    }
    assert.deepEqual(v.rule, { correct: 4, denominator: 8, abstained: 0, accuracy: 0.5 });
    assert.equal(metric(v.rows).correct, v.rule.correct);
    assert.equal(actual.includes(null), false);
    assert.deepEqual(v.permutation, { unchanged: 800, denominator: 800 });
    assert.deepEqual(v.relation_oracle, { correct: 8, denominator: 8 });
    assert.deepEqual(v.difference_counts, { fixed: 0, regressed: 0, retained: 0, unresolved: 0, unassessed: 8 });
    assert.deepEqual(v.learning_gain, { status: 'unassessed', excluded_items: 4, excluded_denominator: 8,
      net_difference: null, net_denominator: 8, repair_rate: null, repair_denominator: 4 });
    for (const [summary, pairs, count] of [
      [v.goal_flip, v.goal_flip.pairs, 4],
      [v.container_swap_directed, v.container_swap_directed.swaps, 8],
    ]) {
      assert.deepEqual([summary.correct, summary.denominator, pairs.length], [0, count, count]);
      for (const pair of pairs) {
        const [a, b] = (pair.ids ?? [pair.from, pair.to]).map(id => byId.get(id));
        assert.notDeepEqual(a.gold, b.gold);
        assert.equal(pair.rule_pass, a.rule.correct && b.rule.correct);
        assert.equal(pair.rule_pass, false);
      }
    }
    if (process.env.BR_BASE_WRITE === '1') writeFileSync(output, `${JSON.stringify({ legacy: report, true_competition: v }, null, 2)}\n`);
    assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), { legacy: report, true_competition: v });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
