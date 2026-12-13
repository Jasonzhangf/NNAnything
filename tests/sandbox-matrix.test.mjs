import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const script=fileURLToPath(new URL('../playground/sandbox/generate.mjs',import.meta.url));
for(const domain of ['cli','browser']) {
  test('source-preserving parameter matrix '+domain,{skip:domain==='browser'&&!process.env.NN_TEST_PLAYWRIGHT},t=>{
    const dir=mkdtempSync(join(tmpdir(),'nn-matrix-')), out=join(dir,domain);
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const p=spawnSync(process.execPath,[script,domain,out,'--matrix'],{encoding:'utf8',timeout:300000});
    assert.ifError(p.error);
    assert.equal(p.status,0,p.stderr+p.stdout);
    const owners=new Map(),ids=new Set();
    for(const split of ['train','dev','verification']) {
      const rows=readFileSync(join(out,split+'.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
      for(const row of rows) {
        assert.ok(!ids.has(row.id) && row.matchesExpected);
        ids.add(row.id);
        assert.equal(row.split,split);
        assert.equal(owners.get(row.source)??split,split);
        owners.set(row.source,split);
      }
      if(domain==='cli') {
        assert.equal(rows.length,9);
        const found=rows.filter(r=>r.input.command==='symbols');
        assert.deepEqual(found.map(r=>r.evidence.verifiedMatches[0].line),
          [0,2,5].map(offset=>found[0].expected.hits[0].line+offset));
        assert.equal(new Set(found.map(r=>r.expected.hits[0].file)).size,3);
      } else {
        const active=rows.filter(r=>r.evidence.status==='Achieved');
        assert.equal(active.length,split==='verification'?4:2);
        assert.equal(rows.length,active.length*2);
        for(const row of active) {
          const blocked=rows.find(r=>r.id===row.id.replace(/ordinary$/,'barrier'));
          assert.deepEqual(blocked.steps.map(s=>s.chosen_op),['PAUSE_NEEDS_HUMAN']);
        }
        if(split==='train') assert.deepEqual(active.map(r=>r.input.conditions[0].expectedValue),['sun','moon42']);
        if(split==='dev') {
          const trigger=active.find(r=>r.lesson==='T02');
          assert.deepEqual(trigger.witness.clicks,['Show','Continue']);
          assert.equal(trigger.witness.appeared,true);
        }
        if(split==='verification') {
          assert.deepEqual(active.map(r=>r.witness.owner),['East','West','East','West']);
          assert.equal(active[0].input.body,active[1].input.body);
          assert.notEqual(active[0].input.body,active[2].input.body);
        }
      }
    }
  });
}
