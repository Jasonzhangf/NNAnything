import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';

test('isolated browser release: Chrome loopback, cache, migration, precedence and receipts', async t => {
  const home = mkdtempSync(join(tmpdir(), 'browser-release-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const server = createServer((_, res) => {
    res.writeHead(200, {'Content-Type':'text/html'});
    res.end('<!doctype html><body><h1>Browser release ready</h1></body>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const root = join(home,'state');
  const env = {PATH:process.env.PATH, HOME:home, NN_NODE_HOME:root, NN_CALLER:'loopback', NN_TASK_ID:'isolated',
    NN_BROWSER_BACKEND:'http-viewport', NN_BROWSER_PLAYWRIGHT:process.env.NN_BROWSER_PLAYWRIGHT || join(execFileSync('npm',['root','-g'],{encoding:'utf8'}).trim(),'playwright')};
  const goal = ['run','--goal',JSON.stringify({url:`http://127.0.0.1:${server.address().port}/`,profileId:'iso-release',sourceFamily:'verification:release',conditions:[{id:'ready',kind:'reach_text',expectedValue:'Browser release ready'}]})];
  const invoke = async (...args) => JSON.parse((await promisify(execFile)(resolve('dist/bin/nn-browser'), args, {cwd:home, env, timeout:45000})).stdout);
  const db = join(root,'nn_browser_state.sqlite3');
  const sql = query => execFileSync('sqlite3',[db,query],{encoding:'utf8'}).trim();
  const first = await invoke(...goal);
  assert.equal(first.modelSource,'embedded');
  assert.equal(first.driverSource,'embedded_cached');
  assert.equal(first.telemetry.status,'persisted');
  assert.equal(sql('select caller_app,caller_task_id,status,binary_version,bound_model_digest from episodes'),`loopback|isolated|Achieved|${first.binaryVersion}|${first.modelDigest}`);
  const bytes = readFileSync('application/browser-runner/driver.mjs');
  const driver = join(root,'cache',`driver-${createHash('sha256').update(bytes).digest('hex').slice(0,12)}.mjs`);
  assert.deepEqual(readFileSync(driver),bytes);
  const inode = statSync(driver).ino;
  const local = join(root,'models','nn-browser-policy.nnbin');
  assert.equal((await invoke('flywheel','tick','--promote-local')).outcome,'HeldInsufficientEvidence');
  assert.equal(existsSync(local),false);
  const summary = ['telemetry','summary','--since-hours','24'];
  assert.equal((await invoke(...summary)).totalRuns,1);
  sql(['caller_app','caller_task_id','binary_version','model_source','driver_source','error_code'].map(c=>`alter table episodes drop column ${c};`).join(''));
  assert.deepEqual((await invoke(...summary)).byCallerApp,{unknown:1});
  mkdirSync(join(root,'models'),{recursive:true});
  copyFileSync(approved,local);
  assert.equal((await invoke(...goal)).modelSource,'local_flywheel');
  assert.equal(statSync(driver).ino,inode);
  assert.equal(sql(`select bound_model_digest from episodes where run_id='${first.runId}'`),first.modelDigest);
  writeFileSync(driver,'corrupt');
  const invalid = async (source,...flags) => assert.rejects(invoke(...goal,...flags), e => {
    const report = JSON.parse(e.stderr);
    return e.code===1 && report.modelSource===source && report.errorCode==='POLICY_MODEL_INVALID' && report.telemetry.status==='persisted';
  });
  await invalid('explicit_file','--model',join(home,'missing'));
  writeFileSync(local,'corrupt');
  await invalid('local_flywheel');
  const report = await invoke(...summary);
  assert.equal(report.totalRuns,4);
  assert.deepEqual(report.byModelSource,{unknown:1,local_flywheel:2,explicit_file:1});
  assert.deepEqual(report.topErrorCodes,[{code:'POLICY_MODEL_INVALID',count:2}]);
  assert.equal((await invoke(...summary,'--caller','loopback')).totalRuns,3);
  const failed = await invoke(...goal,'--model',resolve('dist/models/nn-browser-policy.nnbin'),'--db-path',join(local,'blocked'));
  assert.equal(failed.modelSource,'explicit_file');
  assert.equal(failed.telemetry.status,'write_failed');
  assert.ok(failed.telemetry.error);
  assert.deepEqual(readFileSync(driver),bytes);
  t.diagnostic(JSON.stringify({version:first.binaryVersion,digest:first.modelDigest,summary:report}));
});

const approved = process.env.NN_BROWSER_EMBED_MODEL || join(homedir(),'.nn-node/models/nn-browser-policy.nnbin');

test('default native embedded driver does not turn an unpublished conference date into publication', {timeout:60000}, async t => {
  const home = mkdtempSync(join(tmpdir(), 'browser-publication-'));
  t.after(() => rmSync(home, {recursive:true, force:true}));
  const stamp = '2026-12-29 12:00:00';
  const server = createServer((_, res) => {
    res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
    res.end(`<main><h1>AI processor launch</h1><p>Unpublished conference date: ${stamp}</p><p>The manufacturer describes the new AI processor architecture and provides performance figures and a detailed shipment schedule.</p></main>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  // Deliberately omit all external driver/model overrides. Exercise native materialization.
  const env = {PATH:process.env.PATH, HOME:home, NN_NODE_HOME:join(home,'state'),
    NN_BROWSER_BACKEND:'http-viewport', NN_BROWSER_PLAYWRIGHT:process.env.NN_BROWSER_PLAYWRIGHT || '/opt/homebrew/lib/node_modules/playwright'};
  const url = `http://127.0.0.1:${server.address().port}/`;
  const goal = {goalKind:'page_read',profileId:'iso-publication-negative',url,maxSteps:8,
    conditions:[{id:'blocks',kind:'extract_items',targetCount:3}]};
  const binary = resolve(process.env.NN_BROWSER_TEST_BIN || 'dist/bin/nn-browser');
  const args = ['run','--goal',JSON.stringify(goal),'--inline-items'];
  const {stdout} = await promisify(execFile)(binary,args,{env,timeout:45000});
  const report = JSON.parse(stdout);
  assert.equal(report.driverSource,'embedded_cached');
  assert.equal(report.modelSource,'embedded');
  assert.equal(report.telemetry.status,'persisted');
  const bytes = readFileSync('application/browser-runner/driver.mjs');
  const driverDigest = createHash('sha256').update(bytes).digest('hex');
  assert.deepEqual(readFileSync(join(env.NN_NODE_HOME,'cache',`driver-${driverDigest.slice(0,12)}.mjs`)),bytes);
  const blocks = report.items.map(item => JSON.parse(item.fieldsJson));
  assert.ok(blocks.length >= 2);
  assert.ok(blocks.every(block => block.contentRoot === 'main' && block.landedUrl === url));
  assert.ok(blocks.every(block => block.publishedVisible === stamp));
  assert.ok(blocks.every(block => block.publicationEvidence.visibleTimestamp === 'observed'));
  assert.ok(blocks.every(block => block.publicationEvidence.originalVisibleTimestamp === 'absent'));
  assert.ok(blocks.every(block => !('publishedAt' in block) && !('publishedSource' in block)));
  t.diagnostic(JSON.stringify({binary,args,binaryVersion:report.binaryVersion,driverSource:report.driverSource,
    modelSource:report.modelSource,driverDigest,blocks}));
});

test('missing environment input cannot seed a scheduled tick', async t => {
  const home = mkdtempSync(join(tmpdir(),'browser-env-'));
  t.after(() => rmSync(home,{recursive:true,force:true}));
  const model = join(home,'absent.nnbin');
  await assert.rejects(promisify(execFile)(resolve('dist/bin/nn-browser'),['flywheel','tick','--promote-local'],
    {env:{HOME:home,NN_NODE_HOME:home,NN_BROWSER_MODEL_PATH:model}}), e=>e.code===1 && e.stderr.includes(model));
  assert.equal(existsSync(model),false);
});

test('finite weight bit change invalidates local release without fallback', async t => {
  const home = mkdtempSync(join(tmpdir(),'browser-checksum-'));
  t.after(() => rmSync(home,{recursive:true,force:true}));
  mkdirSync(join(home,'models'));
  const bytes = readFileSync(approved);
  bytes[bytes.length-8] ^= 1;
  assert.ok(Number.isFinite(bytes.readDoubleLE(bytes.length-8)));
  writeFileSync(join(home,'models/nn-browser-policy.nnbin'),bytes);
  await assert.rejects(promisify(execFile)(resolve('dist/bin/nn-browser'),['flywheel','status'],
    {env:{HOME:home,NN_NODE_HOME:home}}), e=>e.code===1 && JSON.parse(e.stderr).errorCode==='POLICY_MODEL_INVALID');
});
