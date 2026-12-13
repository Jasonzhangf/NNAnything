// Only the synthetic fixture runner supplies this local page. Never load capture HTML.
import {offlinePage} from './offline.mjs';
import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import {appendFileSync,writeFileSync} from 'node:fs';

if (process.env.NN_FIXTURE_URL !== pathToFileURL(join(process.cwd(),'scene.html')).href)
  throw new Error('Expected a sandbox fixture');
if (!process.env.NN_FIXTURE_ENDPOINT) throw new Error('Missing sandbox Chrome');
writeFileSync('driver.pid',String(process.pid));
globalThis.taskSpace = async () => {
  const session=await offlinePage({width:960,height:640},process.env.NN_FIXTURE_ENDPOINT);
  if(process.env.NN_SAMPLE_PUBLISH==='1') {
    // Release the fixture's busy state after the real first snapshot, without
    // altering any returned evidence or observing the policy's action.
    const evaluate=session.page.evaluate.bind(session.page);
    session.page.evaluate=async (...args)=>{
      const result=await evaluate(...args);
      if(result?.frameRev && Array.isArray(result.elements)) {
        const {frameRev,docEpoch,edge,recoveryWitness}=result;
        const requests=args[1]?.statusTo?.names;
        const relationRequest=args[1]?.statusTo?.relation;
        appendFileSync('observations.jsonl',JSON.stringify({frameRev,docEpoch,edge,recoveryWitness,requests,relationRequest})+'\n');
        if(frameRev===1) await evaluate(()=>window.publish());
        if(frameRev===3) await evaluate(()=>window.advance?.());
      }
      return result;
    };
  }
  return session;
};
await import('../../application/browser-runner/driver.mjs');
