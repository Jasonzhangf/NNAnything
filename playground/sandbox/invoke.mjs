import {execFile} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

export const root=fileURLToPath(new URL('../../',import.meta.url));

export {invoke};
async function invoke(cwd,name,args,env={}) {
  const {error,stdout,stderr}=await new Promise(done=>execFile(join(root,'dist/bin',name),args,
    {cwd,encoding:'utf8',timeout:45000,
    env:{PATH:process.env.PATH,HOME:cwd,NN_TEST_PLAYWRIGHT:process.env.NN_TEST_PLAYWRIGHT,
      NN_CODE_NO_AUTO_DAEMON:'1',NN_BROWSER_BACKEND:'http-viewport',...env}},
    (error,stdout,stderr)=>done({error,stdout,stderr})));
  writeFileSync(join(cwd,'stdout'),stdout);
  writeFileSync(join(cwd,'stderr'),stderr);
  if(error?.killed) throw new Error(name+' timeout');
  if(error && !Number.isInteger(error.code)) throw error;
  if(!stdout.trim()) throw new Error(name+' empty response');
  return {exit:error?.code ?? 0,evidence:JSON.parse(stdout)};
}
