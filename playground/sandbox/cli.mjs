import {mkdirSync,writeFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {invoke} from './invoke.mjs';

export {cli};
async function cli(cwd,scene,variant) {
  const repo=join(cwd,'repo'),path=join(repo,scene.file);
  mkdirSync(dirname(path),{recursive:true});
  writeFileSync(path,scene.code);
  const symbols=variant==='symbols', absent=variant==='absent';
  const query=absent?scene.missing:scene.symbol;
  // Include an exact same-name decoy outside the requested scope.
  writeFileSync(join(repo,'outside.txt'),query);
  const args=symbols?['symbols','--language',scene.language,'--symbol',query]:['search','--pattern',query];
  const db=join(cwd,'cli.sqlite3');
  const {exit,evidence}=await invoke(cwd,'nn-code',[...args,'--scope','src','--repo',repo,'--db-path',db]);
  const hits=symbols?evidence.verifiedMatches:evidence.matches;
  const expected={status:absent?'not_found':'achieved',hits:absent?[]:[{file:scene.file,line:scene.line}]};
  const matchesExpected=exit===(absent?1:0) && evidence.status===expected.status && !!evidence.runId &&
    evidence.dbPath===db && evidence.gaps?.length===0 && hits?.length===expected.hits.length &&
    hits.every(h=>h.file===scene.file && h.line===scene.line && (!symbols || (h.kind==='declaration' && h.receiptId)));
  const input={command:args[0],scope:'src',query,language:scene.language,files:{[scene.file]:scene.code,'outside.txt':query}};
  return {input,expected,exit,evidence,matchesExpected};
}
