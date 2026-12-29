"""Native files oracle and isolated receipt checks."""
import json, os, sqlite3, subprocess as sp, sys, tempfile
from pathlib import Path

binary = Path('scripts/native/target/debug/nn-code').resolve(strict=True)
with tempfile.TemporaryDirectory(dir=binary.parent) as tmp:
    db = Path(tmp)/'test.db'
    repo = Path(tmp)/'repo'
    (repo/'.git').mkdir(parents=True)
    (repo/'src').mkdir()
    (repo/'src/a.rs').write_bytes(b'\n'*8191 + '汉\nlast'.encode())
    (repo/'b.ts').write_text('foo')
    (repo/'bad').write_bytes(b'\xff')
    (repo/'large').write_bytes(b'a'*(2**21+1))
    (repo/'.gitignore').write_text('skip.rs\n')
    (repo/'skip.rs').touch()
    (repo/'escape').symlink_to(tmp)

    def run(*args, rc=0, prefix=(), **env):
        p = sp.run([*prefix,binary,'files','--repo',repo,'--db-path',db,'--caller','files-test',*args],
                   capture_output=True, env=dict(os.environ, NN_TASK_ID='fixture', **env))
        assert p.returncode == rc, (args,p.returncode,p.stdout[:700],p.stderr[:500])
        return json.loads(p.stdout)

    out = run('--scope','.', '--tree','--stat')
    rows = {f['path']:f for f in out['files']}
    assert set(rows)==set(sp.check_output(['rg','--files','--no-config'],cwd=repo,text=True).splitlines())
    assert out['action']=='files'
    if sys.argv[1] == 'receipt':
        assert out['telemetry']['status']=='persisted', out['telemetry']
        with sqlite3.connect(db) as conn:
            receipt = conn.execute("""
                SELECT query_kind, target_symbol, op, flywheel_queued, caller_app, caller_task_id,
                       model_source, binary_version, json_extract(raw_payload, '$.action')
                FROM episodes JOIN receipts USING(run_id) WHERE run_id=?
            """, (out['runId'],)).fetchone()
            assert receipt == ('files','files','RG_FILES',0,'files-test','fixture',
                               'deterministic_scan',out['binaryVersion'],'files'), receipt
        table = json.loads(sp.check_output([binary, 'table', 'episodes', '--limit', '20', '--db-path', db]))
        episode, = (e for e in table['episodes'] if e['runId'] == out['runId'])
        assert episode['queryKind'] == receipt[0] and episode['flywheelQueued'] is False, episode
        print(json.dumps(dict(action=out['action'], rgFiles=sorted(rows), query_kind=receipt[0],
                              flywheel_queued=receipt[3], op=receipt[2], episode=episode)))
        sys.exit(0)
    assert 'skip.rs' not in rows and out['tree']['src']['a.rs'] is None
    assert rows['src/a.rs']['lines']==int(sp.check_output(['wc','-l'],stdin=(repo/'src/a.rs').open('rb')))
    assert rows['bad']['binary'] and rows['large']['statSkippedReason']=='FILE_TOO_LARGE'
    assert run('--ext','ts,rs','--glob','src/**','--compact')['fileCount']==1
    assert run('--scope','src,b.ts','--depth','1')['fileCount']==2
    assert run('--hidden','--depth','1')['fileCount']==4
    assert run('--ext','xyz',rc=1)['status']=='not_found'
    cut=run('--max-results','1',rc=2)
    assert cut['truncated'] and cut['gaps']==[{'code':'FILES_LIMIT'}] and cut['fileCount']==1
    for opt in [('scope','..'),('scope','escape'),('depth','21'),('max-results','5001'),('unknown','x')]:
        run('--'+opt[0],opt[1],rc=4)
    run(rc=4,NN_RG_BIN=str(repo/'absent'))
    if sys.platform=='darwin':
        assert run('--stat',prefix=['sandbox-exec','-p',f'(version 1)(allow default)(deny file-write* (subpath "{repo}"))'])['fileCount']==4
    for i in range(500): (repo/f'file{i}').touch()
    assert run(rc=2)['fileCount']==500
