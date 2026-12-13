import {mkdirSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {invoke} from './invoke.mjs';

export {cli};
async function cli(cwd,scene,variant,verifyFixture) {
  const repo=join(cwd,'repo'),path=join(repo,scene.file);
  const symbols=variant==='symbols', absent=variant==='absent';
  const query=absent?scene.missing:scene.symbol;
  const args=symbols?['symbols','--language',scene.language,'--symbol',query]:['search','--pattern',query];
  const db=join(cwd,'cli.sqlite3');
  const expected={status:absent?'not_found':'achieved',hits:absent?[]:[{file:scene.file,line:scene.line}]};
  const input={command:args[0],scope:'src',query,language:scene.language,files:{[scene.file]:scene.code,'outside.txt':query}};
  verifyFixture?.({input,expected});
  mkdirSync(dirname(path),{recursive:true});
  writeFileSync(path,scene.code);
  // Include an exact same-name decoy outside the requested scope.
  writeFileSync(join(repo,'outside.txt'),query);
  const {exit,evidence}=await invoke(cwd,'nn-code',[...args,'--scope','src','--repo',repo,'--db-path',db]);
  const hits=symbols?evidence.verifiedMatches:evidence.matches;
  if(!evidence.runId || !evidence.status || evidence.dbPath!==db || !Array.isArray(evidence.gaps) ||
      !Array.isArray(hits) || hits.some(h=>!h?.file || !Number.isSafeInteger(h.line) ||
        (symbols && (!h.kind || !h.receiptId)))) throw Error('Incomplete CLI evidence');
  const matchesExpected=exit===(absent?1:0) && evidence.status===expected.status &&
    evidence.gaps.length===0 && hits.length===expected.hits.length &&
    hits.every(h=>h.file===scene.file && h.line===scene.line && (!symbols || h.kind==='declaration'));
  return {input,expected,exit,evidence,matchesExpected};
}
