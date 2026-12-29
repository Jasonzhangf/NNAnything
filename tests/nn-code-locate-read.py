"""Real locate-read entrypoint; isolated telemetry and upstream comparisons."""
import json, os, sqlite3, subprocess as sp, tempfile
from pathlib import Path
binary = Path(os.environ.get('NN_CODE_TEST_BIN', 'scripts/native/target/debug/nn-code')).resolve()
with tempfile.TemporaryDirectory(dir='scripts/native/target') as tmp:
    home = Path(tmp).resolve(); repo = home/'repo'; repo.mkdir(); db=home/'state.sqlite3'
    (repo/'a.rs').write_text('zero\nneedle one\nkeep\nneedle two\nend\n')
    def run(rc, *args):
        p=sp.run([binary,'locate-read','--repo',repo,'--scope','.','--db-path',db,*args],capture_output=True)
        assert p.returncode==rc,(p.returncode,p.stdout,p.stderr)
        d=json.loads(p.stdout); assert d.get('runId'), d
        assert d['telemetry']['status']=='persisted',d
        assert [s['node'] for s in d['executionTrace']['steps']]==['LocateHits','MergeLineWindows','BoundedSlice','MergeLocateReadReport']
        return d
    d=run(1,'--pattern','absent'); assert not d['hits'] and not d['slices']
    d=run(0,'--pattern','needle','--context-lines','1')
    assert len(d['hits'])==2 and len(d['mergedWindows'])==1
    assert d['slices'][0]['text'].encode()==sp.check_output(['sed','-n','1,5p',repo/'a.rs'])
    assert len(d['childRunIds'])==2
    d=run(2,'--pattern','needle','--context-lines','1','--max-total-lines','3')
    assert d['truncated'] and d['totalLinesReturned']==3
    trace=json.loads(sp.check_output([binary,'trace','--run-id',d['runId'],'--db-path',db]))
    assert trace['childRunIds']==d['childRunIds'] and trace['executionTrace']==d['executionTrace']
    for i in range(25): (repo/f'f{i}.rs').write_text('needle\n')
    d=run(0,'--pattern','needle','--context-lines','0'); assert len(d['slices'])==27
    for args in [('--pattern','[','--regex'),('--pattern','needle','--scope','../'),('--pattern','needle','--max-total-lines','601')]:
        p=sp.run([binary,'locate-read','--repo',repo,'--db-path',db,*args],capture_output=True)
        assert p.returncode==4,(args,p.stdout)
    with sqlite3.connect(db) as c:
        for child in d['childRunIds']:
            assert c.execute('select count(*) from episodes where run_id=?',(child,)).fetchone()[0]==1
        assert c.execute("select min(flywheel_queued) from episodes where query_kind='locate-read'").fetchone()==(0,)
print('locate-read entrypoint: PASS')
