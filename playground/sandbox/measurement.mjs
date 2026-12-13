import {DatabaseSync} from 'node:sqlite';
import {join} from 'node:path';

// Descriptive counts only. Neither the policy nor sample admission consumes them.
export const measurementContract = {
  version:1, mode:'measure_only', criterion:'matchesExpected', denominator:'planned',
  metrics:{operationCount:'receipts',decisionCount:'selected_steps',elapsedMs:'sandbox_wall_ms'}
};

function cliCounts(cwd,{evidence}) {
  const db=new DatabaseSync(join(cwd,'cli.sqlite3'),{readOnly:true});
  try {
    const counts=db.prepare(`SELECT
        (SELECT COUNT(*) FROM receipts WHERE run_id=e.run_id) AS operationCount,
        (SELECT COUNT(*) FROM decision_steps WHERE run_id=e.run_id AND is_selected=1) AS decisionCount
      FROM episodes e WHERE e.run_id=? AND e.status=?`).get(evidence.runId,evidence.status);
    if(!counts) throw Error('Missing matching CLI episode');
    return counts;
  } finally { db.close(); }
}

const counters={
  cli:cliCounts,
  browser:(_,sample)=>({operationCount:sample.receipts.length,decisionCount:sample.steps.length})
};

export function measure(domain,cwd,sample) {
  if(typeof sample.matchesExpected!=='boolean')
    throw Error('Incomplete sandbox evidence');
  return counters[domain](cwd,sample);
}
