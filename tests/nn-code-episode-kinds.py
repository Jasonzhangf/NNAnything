"""Run from repo root after building debug nn-code. All databases are disposable."""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile


def check_slice(home, path):
    output = subprocess.check_output([
        'scripts/native/target/debug/nn-code', 'slice', '--repo', home / 'repo',
        '--range', 'a:2-3', '--db-path', path,
    ], env=dict(os.environ, HOME=str(home), NN_CALLER='episode-test'))
    data = json.loads(output)
    assert data['telemetry']['status'] == 'persisted', data
    run = data['runId']
    assert run
    table = json.loads(subprocess.check_output([
        'scripts/native/target/debug/nn-code', 'table', 'episodes', '--limit', '20', '--db-path', path,
    ], env=dict(os.environ, HOME=str(home))))
    visible = [(e['queryKind'], e['flywheelQueued']) for e in table['episodes'] if e['runId'] == run]
    assert visible == [('slice', False)], visible
    with closing(sqlite3.connect(path)) as db:
        assert db.execute('PRAGMA user_version').fetchone() == (7,)
        assert not db.execute('PRAGMA foreign_key_check').fetchall()
        row = db.execute('''SELECT query_kind, op, flywheel_queued FROM episodes
            JOIN receipts USING(run_id) WHERE run_id=?''', (run,)).fetchall()
        assert row == [('slice', 'SLICE', 0)], row
        print(path.name, run, row)
        # Constraint probes only; roll back without recording any other action.
        for kind in ('files', 'struct', 'locate-read'):
            db.execute('UPDATE episodes SET query_kind=? WHERE run_id=?', (kind, run))
        for assignment in ("query_kind='unknown'", "status='bad'", "result_mode='bad'", 'declarations_only=2'):
            try:
                db.execute(f'UPDATE episodes SET {assignment} WHERE run_id=?', (run,))
            except sqlite3.IntegrityError as error:
                assert 'CHECK constraint failed' in str(error), error
            else:
                raise AssertionError(assignment)
        db.rollback()


def check_reads(home, path):
    binary = 'scripts/native/target/debug/nn-code'
    env = dict(os.environ, HOME=str(home), NN_CALLER='episode-test')
    for cmd, args, stored, op in [
        ('files', ['--scope', '.'], 'files', 'RG_FILES'),
        ('search', ['--scope', 'a', '--pattern', 'first', '--count'], 'symbols', 'RG_EXACT'),
        ('struct', ['--file', 'config.json', '--path', 'key'], 'struct', 'STRUCT'),
    ]:
        data = json.loads(subprocess.check_output([
            binary, cmd, '--repo', home / 'repo', *args, '--db-path', path,
        ], env=env))
        assert data['telemetry']['status'] == 'persisted', data
        table = json.loads(subprocess.check_output([
            binary, 'table', 'episodes', '--limit', '20', '--db-path', path,
        ], env=env))
        episode, = (e for e in table['episodes'] if e['queryKind'] == cmd)
        assert episode['flywheelQueued'] is False, episode
        if cmd != 'search':  # streaming search exposes the run ID via table episodes
            assert episode['runId'] == data['runId']
        with closing(sqlite3.connect(path)) as db:
            row = db.execute('''SELECT query_kind, op, flywheel_queued, caller_app, binary_version
                FROM episodes JOIN receipts USING(run_id) WHERE run_id=?''', (episode['runId'],)).fetchall()
            assert row == [(stored, op, 0, 'episode-test', data['binaryVersion'])], row
            print(path.name, cmd, row)


def historical(db):
    db.row_factory = sqlite3.Row
    return [dict(db.execute(f"SELECT rowid,* FROM {table} WHERE run_id='old'").fetchone())
            for table in ('episodes', 'receipts')]


with tempfile.TemporaryDirectory(dir='scripts/native/target') as tmp:
    home = Path(tmp).resolve()
    (home / 'repo').mkdir()
    (home / 'repo/a').write_text('first\nsecond\nthird\n')
    state = home / '.nn-node'
    state.mkdir()
    fresh = state / 'fresh.db'
    (home / 'repo/config.json').write_text('{"key":1}')
    check_slice(home, fresh)
    check_reads(home, fresh)
    for version, old_kinds in (
        (4, "'symbols','symbol_list','calls','value_flow_origin','value_flow_sink'"),
        (6, "'symbols','symbol_list','calls','value_flow_origin','value_flow_sink','files','slice','struct'"),
        (7, "'symbols','symbol_list','calls','value_flow_origin','value_flow_sink','files','slice','struct'"),
    ):
        old = state / f'v{version}.db'
        with closing(sqlite3.connect(fresh)) as source, closing(sqlite3.connect(old)) as db:
            for (table,) in source.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall():
                ddl = source.execute('SELECT sql FROM sqlite_master WHERE name=?', (table,)).fetchone()[0]
                if table == 'episodes':
                    # Historical CHECK lists, not a version label on the current schema.
                    start = ddl.index('CHECK (query_kind IN (') + len('CHECK (query_kind IN (')
                    end = ddl.index('))', start)
                    ddl = ddl[:start] + old_kinds + ddl[end:]
                db.execute(ddl)
            db.executescript(f'''PRAGMA user_version={version};
                CREATE INDEX old_kind ON episodes(query_kind);
                INSERT INTO episodes(rowid,run_id,repo_id,repo_root,query_kind,target_symbol,language_filter,
                    authorized_scopes,result_mode,model_id,model_blake3,status,started_at_ms,caller_app,declarations_only)
                    VALUES(31,'old','fixture','/repo','symbol_list','','rust','[]','all','fixture','fixture','achieved',1,'prior',1);
                INSERT INTO receipts(receipt_id,run_id,step_idx,op,target_arg,truncated,exit_code,raw_payload,created_at_ms)
                    VALUES('prior','old',0,'SYMBOL_LIST','{{}}',0,0,'{{}}',1);''')
            assert db.execute('PRAGMA user_version').fetchone() == (version,)
            try:
                db.execute("UPDATE episodes SET query_kind='locate-read' WHERE run_id='old'")
            except sqlite3.IntegrityError as error:
                assert 'CHECK constraint failed' in str(error), error
            else:
                raise AssertionError(f'v{version} fixture already accepts locate-read')
            before = historical(db)
        check_slice(home, old)
        check_reads(home, old)
        with closing(sqlite3.connect(old)) as db:
            # One retained historical row plus four real command episodes.
            assert db.execute('SELECT COUNT(*) FROM episodes').fetchone() == (5,)
            assert historical(db) == before
            assert db.execute("SELECT 1 FROM sqlite_master WHERE type='index' AND name='old_kind'").fetchone()
