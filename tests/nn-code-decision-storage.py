"""Release CLI regression. Run with python3 tests/nn-code-decision-storage.py [BlackBox|WhiteBox]."""
import json
import os
import sqlite3
import subprocess
import tempfile
import unittest
from contextlib import closing
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
BINARY = Path(os.environ.get('NN_CODE_TEST_BINARY', ROOT / 'scripts/native/target/release/nn-code')).resolve()


class Fixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name).resolve()
        self.db = self.repo / 'state.sqlite3'
        src = self.repo / 'src'
        src.mkdir()
        for i in range(6):
            (src / f'a{i}.rs').write_text(f'pub fn needle() {{}}\nfn caller{i}() {{ needle(); }}\n')

    def cli(self, command, *args, rc=0, model=None, repo=None):
        model_args = ['--model', model] if model else []
        return self.invoke(command, '--repo', repo or self.repo, '--scope', 'src',
                           '--language', 'rust', *model_args, *args, rc=rc)

    def invoke(self, *args, rc=0):
        env = dict(PATH=os.environ['PATH'], HOME=str(self.repo), NN_NODE_HOME=str(self.repo),
                   NN_CODE_NO_AUTO_DAEMON='1')
        result = subprocess.run([BINARY, *args, '--db-path', self.db], cwd=self.repo,
                                env=env, text=True, capture_output=True, timeout=90)
        self.assertEqual(result.returncode, rc, (result.stderr, result.stdout[:500]))
        return json.loads(result.stdout)


class BlackBox(Fixture):
    def test_reject_before_model_or_db(self):
        for command in ('symbols', 'calls', 'discover-verify', 'value-flow'):
            for value in ('*', '?', ''):
                with self.subTest(command=command, symbol=value):
                    result = self.cli(command, '--symbol', value, rc=4, model=self.repo / 'absent.nnbin')
                    self.assertEqual(result['reasonCode'], 'INVALID_SYMBOL_WILDCARD')
                    self.assertRegex(result['message'], r'symbols --list|nn-code files')
                    self.assertFalse(self.db.exists())

    def test_pattern_alias_rejection(self):
        result = self.cli('symbols', '--pattern', '*', rc=4)
        self.assertEqual(result['reasonCode'], 'INVALID_SYMBOL_WILDCARD')
        self.assertFalse(self.db.exists())

    def test_pre_repo_rejection(self):
        result = self.cli('symbols', '--symbol', '*', repo=self.repo / 'missing', rc=4)
        self.assertEqual(result['reasonCode'], 'INVALID_SYMBOL_WILDCARD')
        self.assertFalse(self.db.exists())

    def test_list_and_exact(self):
        listing = self.cli('symbols', '--list')
        self.assertIn('needle', [s['name'] for s in listing['symbols']])
        exact = self.cli('symbols', '--symbol', 'needle')
        self.assertEqual(exact['status'], 'achieved')
        self.assertGreaterEqual(exact['verifiedCount'], 6)


class WhiteBox(Fixture):
    def decisions(self, queued, *args):
        result = self.cli('symbols', '--symbol', 'needle', '--full', *args, rc=2 if queued else 0)
        run = result['runId']
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute('SELECT flywheel_queued FROM episodes WHERE run_id=?',
                                        (run,)).fetchone(), (int(queued),))
            db.row_factory = sqlite3.Row
            rows = db.execute('''SELECT step_idx, candidate_ref, is_selected, length(features_blob) AS size,
                                 candidates_json, candidate_costs_json FROM decision_steps
                                 WHERE run_id=? ORDER BY step_idx, cand_idx''', (run,)).fetchall()
        selected = [(d['stepIdx'], d['candidateRef']) for d in result['decisionPath'] if d['selected']]
        self.assertGreater(len(selected), 2)
        self.assertEqual([(r['step_idx'], r['candidate_ref']) for r in rows if r['is_selected']], selected)
        self.assertTrue(all(r['size'] == 512 for r in rows))
        return rows

    def tick(self):
        base = self.repo / 'models' / 'nn-code-policy.nnbin'
        base.parent.mkdir(exist_ok=True)
        base.write_bytes((ROOT / 'dist/models/nn-code-policy.nnbin').read_bytes())
        return self.invoke('flywheel', 'tick', '--base-model', base)

    def queue_query(self):
        result = self.cli('symbols', '--symbol', 'needle', '--full', '--max-steps', '3', rc=2)
        return result['runId']

    def test_tick_consumes_queued_replay(self):
        self.check_retirement('tick')

    def test_label_consumes_queued_replay(self):
        self.check_retirement('label')

    def check_retirement(self, action):
        run = self.queue_query()
        before = self.invoke('trace', '--run-id', run)
        self.assertEqual(before['status'], 'incomplete')
        self.assertTrue(before['flywheelQueued'])
        counts = '''SELECT count(candidates_json), count(candidate_costs_json)
                    FROM decision_steps WHERE run_id=?'''
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute(counts, (run,)).fetchone(), (3, 3))
        result = self.tick() if action == 'tick' else self.invoke('flywheel', 'label')
        if action == 'tick':
            self.assertEqual(result['queuedBefore'], 1)
            self.assertEqual(result['errors'], [])
        self.assertEqual(result['labeledEpisodes'], 1)
        self.assertGreater(result['labeledGroups'], 0)
        selected = [(d['stepIdx'], d['candidateRef']) for d in before['decisionPath'] if d['selected']]
        self.assertGreater(len(selected), 2)
        for phase in (action, 'repeat tick'):
            if phase == 'repeat tick':
                repeat = self.tick()
                self.assertEqual(repeat['queuedBefore'], 0)
                self.assertEqual(repeat['labeledEpisodes'], 0)
                self.assertEqual(repeat['errors'], [])
            trace = self.invoke('trace', '--run-id', run)
            self.assertEqual(trace['runId'], run)
            self.assertFalse(trace['flywheelQueued'])
            self.assertEqual(trace['receipts'], before['receipts'])
            def history(record):
                return [{k: v for k, v in d.items() if k not in ('oracleAllowed', 'partitionBucket')}
                        for d in record['decisionPath']]
            self.assertEqual(history(trace), history(before))
            with closing(sqlite3.connect(self.db)) as db:
                self.assertEqual(db.execute('SELECT flywheel_queued FROM episodes WHERE run_id=?',
                                            (run,)).fetchone(), (0,))
                self.assertEqual(db.execute('''SELECT step_idx, candidate_ref FROM decision_steps
                                               WHERE run_id=? AND is_selected=1 ORDER BY step_idx, cand_idx''',
                                            (run,)).fetchall(), selected)
                self.assertGreater(db.execute('''SELECT count(oracle_allowed) FROM decision_steps
                                                WHERE run_id=? AND is_selected=0''', (run,)).fetchone()[0], 0)
                with self.subTest(phase=phase):
                    self.assertEqual(db.execute(counts, (run,)).fetchone(), (0, 0))

    def test_tick_compacts_only_identical_legacy_copies(self):
        legacy, failed, running = [self.queue_query() for _ in range(3)]
        snapshots = '''SELECT run_id, step_idx, cand_idx, is_selected, candidates_json, candidate_costs_json
                       FROM decision_steps ORDER BY run_id, step_idx, cand_idx'''
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute('UPDATE episodes SET flywheel_queued=0')
            db.execute("UPDATE episodes SET status='running' WHERE run_id=?", (running,))
            db.execute('''INSERT INTO flywheel_replay_failures VALUES
                          (?, 0, 'missing evidence', 'restore', 'pending_evidence')''', (failed,))
            # Restore the old layout from the selected row of each real decision.
            db.execute('''UPDATE decision_steps AS copy SET (candidates_json, candidate_costs_json) =
                          (SELECT candidates_json, candidate_costs_json FROM decision_steps AS original
                           WHERE original.run_id=copy.run_id AND original.step_idx=copy.step_idx
                           AND original.is_selected=1) WHERE copy.is_selected=0''')
            before = db.execute(snapshots).fetchall()
            self.assertEqual({r[0] for r in before if not r[3] and r[4] and r[5]}, {legacy, failed, running})
        tick = self.tick()
        self.assertEqual(tick['queuedBefore'], 0)
        expected = [row[:4] + (None, None) if row[0] == legacy else row for row in before]
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute(snapshots).fetchall(), expected)

    def test_tick_preserves_unique_legacy_fields(self):
        run = self.queue_query()
        fields = '''SELECT step_idx, candidates_json, candidate_costs_json FROM decision_steps
                    WHERE run_id=? AND is_selected=1 ORDER BY step_idx'''
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute('UPDATE episodes SET flywheel_queued=0 WHERE run_id=?', (run,))
            db.execute('''UPDATE decision_steps SET candidates_json=?
                          WHERE run_id=? AND is_selected=1 AND step_idx=0''', ('[{"unique":1}]', run))
            db.execute('''UPDATE decision_steps SET candidate_costs_json=?
                          WHERE run_id=? AND is_selected=1 AND step_idx=1''', ('[{"unique":2}]', run))
        for _ in range(2):
            self.assertEqual(self.tick()['queuedBefore'], 0)
            with closing(sqlite3.connect(self.db)) as db:
                self.assertEqual(db.execute(fields, (run,)).fetchall(),
                                 [(0, '[{"unique":1}]', None), (1, None, '[{"unique":2}]'), (2, None, None)])

    def test_unqueued_selected_only(self):
        rows = self.decisions(False)
        steps = {r['step_idx'] for r in rows}
        self.assertEqual(len(rows), len(steps), 'unqueued candidate rows vs actual decision steps')
        for row in rows:
            self.assertIsNone(row['candidates_json'])
            self.assertIsNone(row['candidate_costs_json'])

    def test_queued_replay(self):
        rows = self.decisions(True, '--max-steps', '3')
        for step in range(3):
            group = [r for r in rows if r['step_idx'] == step]
            refs = [r['candidate_ref'] for r in group]
            self.assertGreater(len(refs), 1)
            for column in ('candidates_json', 'candidate_costs_json'):
                payloads = [r[column] for r in group if r[column] is not None]
                self.assertEqual(len(payloads), 1, (step, column))
                self.assertEqual([c['cand_ref'] for c in json.loads(payloads[0])], refs)


if __name__ == '__main__':
    unittest.main()
