import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const cli = fileURLToPath(new URL('../application/vision-client/nn-vision.mjs', import.meta.url));
async function run(url, args, input = '') {
  const p = spawn(process.execPath, [cli, ...args], {
    env:{...process.env, NN_VISION_URL:url}, stdio:['pipe','pipe','pipe']
  });
  let out = '', err = '';
  p.stdout.on('data', buf => out += buf);
  p.stderr.on('data', buf => err += buf);
  p.stdin.end(input);
  const [status] = await once(p,'close');
  return {status,out,err};
}

test('nn-vision delegates a newly registered task without a local model catalog', async t => {
  const calls = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.push([req.method, req.url, raw && JSON.parse(raw)]);
    res.setHeader('content-type','application/json');
    res.end(JSON.stringify({services:[],task:'example',service:'new-model',gateway:'local',objects:[]}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const catalog = await run(url,['services']);
  assert.equal(catalog.status,0,catalog.err);
  const payload = {task:'example',options:{prompt:'飞机'},input:{image_base64:'YWJj'}};
  const result = await run(url,['infer'],JSON.stringify(payload));
  assert.equal(result.status,0,result.err);
  assert.deepEqual(JSON.parse(result.out).objects,[]);
  assert.deepEqual(calls,[['GET','/v1/services',''],['POST','/v1/infer',payload]]);
  const mismatch = await run(url,['infer'],'{"service":"other-model"}');
  assert.equal(mismatch.status,1);
  assert.match(mismatch.err,/different route/);
  assert.equal(mismatch.out,'');
});

test('nn-vision fails explicitly on upstream error, invalid response and offline endpoint',async t => {
  const server = createServer((req,res) => {
    if (req.url === '/v1/infer') res.writeHead(404).end('{"error":"missing service"}');
    else res.end('{}');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const error = await run(url,['infer'],'{"task":"bad"}');
  assert.equal(error.status,1);
  assert.equal(JSON.parse(error.err).status,404);
  assert.match(error.err,/missing service/);
  assert.equal((await run(url,['services'])).status,1);
  await new Promise(resolve => server.close(resolve));
  const offline = await run(url,['health']);
  assert.equal(offline.status,1);
  assert.equal(offline.out,'');
});
