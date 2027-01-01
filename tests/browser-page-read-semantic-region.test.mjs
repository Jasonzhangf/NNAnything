import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync, writeFileSync, readFileSync, rmSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {once} from 'node:events';
import test from 'node:test';

const driver = resolve('application/browser-runner/driver.mjs');
const stamp = '2026-12-29 12:00:00';
const meta = '2026-12-29T12:00:00+00:00';
const detail = 'The manufacturer describes the new AI processor architecture and provides performance figures and a detailed shipment schedule. '.repeat(3);
const semantic = `<article><h1>AI processor launch</h1><p><time itemprop="datePublished" datetime="${meta}">${stamp}</time></p><p>${detail}</p></article>`;
const chrome = '<nav><p>navigation noise</p></nav><p>outside region noise</p>';
const pages = {
  article: `<meta property="article:published_time" content="${meta}">${chrome}${semantic}`,
  main: semantic.replaceAll('article>', 'main>'),
  role: semantic.replace('<article>', '<div role="main">').replace('</article>', '</div>'),
  visible: `<main><h1>AI processor launch</h1><p>Published: ${stamp}</p><p>${detail}</p></main>`,
  metadata: `<meta property="article:published_time" content="${meta}"><article><h1>AI processor launch</h1><p>${detail}</p></article>`,
  generic: `<main><h1>AI processor launch</h1><p>Conference date: ${stamp}</p><p>${detail}</p></main>`,
  unpublished: `<main><h1>AI processor launch</h1><p>Unpublished conference date: ${stamp}</p><p>${detail}</p></main>`,
  body: `<h1>AI processor launch</h1><p>${detail}</p>`,
};

for (const [name, root] of [['article','article'],['main','main'],['role','[role="main"]'],['visible','main'],['metadata','article'],['body','body'],['generic','main'],['unpublished','main']]) test('real driver page_read '+name, {timeout:20000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'page-read-semantic-'));
  const child = spawn(process.execPath, [driver], {env:{...process.env, NN_BROWSER_BACKEND:'http-viewport',
    NN_BROWSER_PLAYWRIGHT:process.env.NN_BROWSER_PLAYWRIGHT || '/opt/homebrew/lib/node_modules/playwright'}, stdio:['pipe','pipe','pipe']});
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
    console.log(JSON.stringify({baseSha:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),
      driverSha256:createHash('sha256').update(readFileSync(driver)).digest('hex')}));
    writeFileSync(join(dir, 'article.html'), pages.article);
    const open = url => rpc({cmd:'OPEN',profileId:'iso-page-read-test',url,
      goal:{goalKind:'page_read',url,conditions:[{id:'blocks',kind:'extract_items',targetCount:60}]}});
    // The session handler explicitly rejects file: for page_read. Prove it before using a port.
    const file = await open(new URL('file://'+join(dir,'article.html')).href);
    assert.equal(file.ok, false);
    assert.equal(file.message, 'INVALID_READ_URL');
    console.log('file:// page_read rejected by real session handler: INVALID_READ_URL; loopback fixture required');
    server = createServer((req,res) => {res.setHeader('content-type','text/html; charset=utf-8');res.end(pages[req.url.slice(1)] || '');});
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    const base = `http://127.0.0.1:${server.address().port}/`;
    {
      assert.equal((await open(base+name)).ok, true, stderr);
      const observation = await rpc({cmd:'OBSERVE'});
      assert.equal(observation.ok, true, JSON.stringify(observation));
      const blocks = observation.frame.elements.filter(e=>e.itemKey).map(e=>JSON.parse(e.itemFieldsJson));
      assert.ok(blocks.length >= 2);
      assert.ok(blocks.every(b=>b.contentRoot === root && b.landedUrl === base+name));
      assert.ok(blocks.every(b=>!b.text.includes('noise')));
      assert.ok(blocks.every(b=>(b.contentFallback === 'body') === (name === 'body')));
      assert.ok(blocks.every(b=>b.publicationEvidence.visibleTimestamp === (['metadata','body'].includes(name) ? 'absent' : 'observed')));
      if (['article','metadata'].includes(name)) {
        assert.equal(blocks[0].publishedAt, meta);
        assert.equal(blocks[0].publishedSource, 'meta:article:published_time');
        assert.equal(blocks[0].publishedMeta, meta);
      } else assert.equal('publishedMeta' in blocks[0], false);
      if (['article','main','role','visible','generic','unpublished'].includes(name)) {
        assert.equal(blocks[0].publishedVisible, stamp);
        assert.equal(blocks[0].publishedVisibleSource, 'semantic_region:visible_text');
      } else assert.equal('publishedVisible' in blocks[0], false);
      if (['main','role'].includes(name)) assert.equal(blocks[0].publishedSource,'time[datetime]');
      if (name === 'visible') assert.equal(blocks[0].publishedSource,'visible_text');
      if (['body','generic','unpublished'].includes(name)) assert.equal('publishedAt' in blocks[0], false);
      if (name === 'article') {
        const extracted = await rpc({cmd:'ACTUATE',op:'EXTRACT_VIEWPORT_BATCH',docEpoch:observation.frame.docEpoch,frameRev:observation.frame.frameRev});
        assert.equal(extracted.actuationStatus,'executed');
        const items = extracted.extractedItems.map(i=>({evidenceStatus:'observed',receiptId:'driver-test',fieldsJson:i.fieldsJson}));
        // Unchanged consumer's legacy parser accepts actual driver blocks, not a hand-built substitute.
        const script = `import sys,json\nsys.path.insert(0,'/Users/fanzhang/Documents/everyday news/scripts')\nimport browser_feeds\nd=json.load(sys.stdin)\nr=browser_feeds.legacy_article_fields(browser_feeds.observed_items(d), 'https://en.example/article/1', {'browser':{'domains':['en.example'],'timezone':'UTC'}})\nassert r[1]==['AI processor launch']\nprint('unchanged legacy_article_fields accepted real driver blocks:',r[3].isoformat())`;
        console.log(execFileSync('python3',['-B','-c',script], {input:JSON.stringify({items}),encoding:'utf8'}).trim());
        console.log(JSON.stringify({proof:name,blocks,extractedItems:items}));
      }
    }
    assert.equal((await rpc({cmd:'CLOSE'})).ok,true);
    child.stdin.end();
    const [code] = await closed;
    assert.equal(code,0,stderr);
  } finally {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await closed;
    await lines.return();
    if (server?.listening) await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
    rmSync(dir,{recursive:true,force:true});
    console.log('cleanup: driver exited, browser session CLOSE/finally, fixture server closed, temp directory removed');
  }
});
