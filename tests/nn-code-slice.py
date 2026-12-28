"""Run with python3 tests/nn-code-slice.py whitebox|blackbox after native build."""
import json
import os
from pathlib import Path
import sqlite3
import subprocess as sp
import sys
import tempfile


with tempfile.TemporaryDirectory(dir='scripts/native/target') as tmp:
    home = Path(tmp).resolve()
    repo = home / 'repo'
    state = home / '.nn-node'
    repo.mkdir()
    state.mkdir()
    db = state / 'nn_code_state.sqlite3'
    (repo / 'a').write_bytes('alpha\r\nβ\r\n\nlast\n'.encode())
    (repo / 'b').write_bytes(b'next\n' * 1001)
    (repo / 'binary').write_bytes(b'first\n\0')
    (repo / 'nonutf').write_bytes(b'\xff')
    (repo / 'large').write_bytes(b'x' * (2**21 + 1))
    (home / 'outside').write_text('not accessible')
    (repo / 'link').symlink_to(home / 'outside')
    cmd = ['scripts/native/target/debug/nn-code', 'slice', '--repo', repo, '--db-path', db]
    if sys.platform == 'darwin':
        profile = f'(version 1)(allow default)(deny file-write*)(allow file-write* (subpath "{state}"))'
        cmd[:0] = ['sandbox-exec', '-p', profile]

    def run(rc, *ranges, flags=()):
        args = [arg for r in ranges for arg in ('--range', r)]
        p = sp.run([*cmd, *args, *flags], stdout=sp.PIPE, check=False,
                   env=dict(os.environ, HOME=str(home), NN_CALLER='slice-test', NN_TASK_ID='fixture'))
        assert p.returncode == rc, (p.returncode, p.stdout[:500])
        data = json.loads(p.stdout)
        assert data['schema'] == 'nnanything.nn-code.slice.v1'
        assert data['status'] == {0:'achieved', 2:'incomplete', 4:'rejected'}[rc]
        assert data['telemetry']['status'] == 'persisted', data['telemetry']
        return data

    if sys.argv[1] == 'whitebox':
        data = run(2, 'a:2-3', 'b:1-3', flags=['--max-total-lines', '3'])
        assert data['totalLinesReturned'] == 3 and data['truncated']
        assert data['slices'][1]['text'] == 'next\n' and data['slices'][1]['truncated']
        with sqlite3.connect(db) as conn:
            actual = conn.execute('''SELECT query_kind,flywheel_queued,caller_app,caller_task_id,
                binary_version,status,op,truncated,exit_code FROM episodes JOIN receipts USING(run_id)''').fetchall()
            assert actual == [('slice',0,'slice-test','fixture',data['binaryVersion'],'incomplete','SLICE',1,2)], actual
        assert data['binaryVersion'].startswith('2.0.0-single-table+')
    elif sys.argv[1] == 'blackbox':
        data = run(0, 'a:2-4', 'b:4-6', flags=['--compact'])
        assert len(data['slices']) == 2 and data['totalLinesReturned'] == 6
        for row, name, span in zip(data['slices'], ['a','b'], ['2,4p','4,6p']):
            assert row['file'] == name
            assert row['text'].encode() == sp.check_output(['sed','-n',span,repo/name])
            assert row['sha256'] == sp.check_output(['shasum','-a','256',repo/name]).split()[0].decode()
        bad = ['../outside:1-1','link:1-1','binary:1-1','large:1-1','nonutf:1-1','a:0-1','a:3-2','bad']
        rows = run(2, *bad, 'a:1-1')['slices']
        assert len(rows) == len(bad)+1 and rows[-1]['text'] == 'alpha\r\n'
        assert all(r['errorCode'] and not r.get('text') for r in rows[:-1])
        run(4, *bad)
        run(4, *(['a:1-1'] * 21))
        run(4, 'a:1-1', flags=['--max-total-lines','1001'])
        assert run(2, 'b:1-1001')['totalLinesReturned'] == 400
        assert run(2, 'b:1-1001', flags=['--max-total-lines','1000'])['totalLinesReturned'] == 1000
    else:
        raise ValueError(sys.argv[1])
