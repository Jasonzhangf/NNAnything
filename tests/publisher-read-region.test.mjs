// Publisher article read-region contract: the declared region table selects an article
// wrapper only on an exact landed origin plus article path, only when no native semantic
// element exists, and only on a unique match. Declared timestamp field is raw observed text.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import {resolve} from 'node:path';
import test from 'node:test';

const driver = resolve('application/browser-runner/driver.mjs');
const region = {region: '#dt > .content', timestamp: '#pubtime_baidu'};
const stamp = '2027/1/1 13:29:20';
const detail = 'The publisher describes the new processor architecture and its shipment schedule in detail. '.repeat(3);
const body = `<div id="dt"><div class="content"><h1>Declared wrapper headline</h1>
<div class="info"><span id="pubtime_baidu">${stamp}</span></div>
<div id="paragraph"><p>${detail}</p></div></div></div>
<nav><p>navigation noise</p></nav>`;
const duplicate = `<div id="dt"><div class="content"><h1>One</h1><span id="pubtime_baidu">${stamp}</span>
<p>${detail}</p></div><div class="content"><h1>Two</h1><span id="pubtime_baidu">${stamp}</span>
<p>${detail}</p></div></div>`;
const pages = {'declared.html': body, 'duplicate.html': duplicate};

async function observe(t, name, sessionRegion) {
  const dir = t.mock ? null : null;
  const child = spawn(process.execPath, [driver], {env:{...process.env, NN_BROWSER_BACKEND:'http-viewport',
    NN_BROWSER_PLAYWRIGHT:process.env.NN_BROWSER_PLAYWRIGHT || '/opt/homebrew/lib/node_modules/playwright'},
    stdio:['pipe','pipe','pipe']});
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr.on('data', data => {stderr = (stderr + data).slice(-16000);});
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const rpc = async message => {
    child.stdin.write(JSON.stringify(message)+'\n');
    const line = await lines.next();
    assert.equal(line.done, false, stderr);
    return JSON.parse(line.value);
  };
  let server;
  try {
    server = createServer((req,res) => {res.setHeader('content-type','text/html; charset=utf-8');
      res.end(pages[req.url.slice(1)] || '');});
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    const base = `http://127.0.0.1:${server.address().port}/`;
    const opened = await rpc({cmd:'OPEN', profileId:'iso-read-region-test', url:base+name,
      readRegion:sessionRegion,
      goal:{goalKind:'page_read', url:base+name, conditions:[{id:'blocks',kind:'extract_items',targetCount:60}]}});
    assert.equal(opened.ok, true, stderr);
    const observation = await rpc({cmd:'OBSERVE'});
    assert.equal(observation.ok, true, JSON.stringify(observation));
    return observation.frame.elements.filter(e=>e.itemKey).map(e=>JSON.parse(e.itemFieldsJson));
  } finally {
    server?.close();
    child.kill();
    await closed;
  }
}

test('declared region resolves one unique wrapper with its raw publication field', {timeout:40000}, async t => {
  const blocks = await observe(t, 'declared.html', region);
  assert.ok(blocks.length >= 2);
  assert.ok(blocks.every(b => b.contentRoot === 'declared_region' && !('contentFallback' in b)));
  assert.ok(blocks.every(b => !b.text.includes('noise')));
  assert.equal(blocks[0].publishedAt, stamp);
  assert.equal(blocks[0].publishedSource, 'declared_region:publication_field');
  assert.equal(blocks[0].publishedDeclared, stamp);
  assert.equal(blocks[0].publicationEvidence.declaredField, 'observed');
});

test('ambiguous declaration falls back to body scope without inventing a region', {timeout:40000}, async t => {
  const blocks = await observe(t, 'duplicate.html', region);
  assert.ok(blocks.length >= 2);
  assert.ok(blocks.every(b => b.contentRoot === 'body' && b.contentFallback === 'body'));
  assert.ok(blocks.every(b => !('publishedDeclared' in b)));
});

test('no declaration keeps the existing native semantic scope', {timeout:40000}, async t => {
  const blocks = await observe(t, 'declared.html', null);
  assert.ok(blocks.length >= 2);
  assert.ok(blocks.every(b => b.contentRoot === 'body' && b.contentFallback === 'body'));
  assert.ok(blocks.every(b => !('publishedDeclared' in b)));
});
