import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {pathToFileURL} from 'node:url';

const root = resolve('.');
const installer = join(root, 'application/browser-runner/install-global.mjs');
const moduleUrl = pathToFileURL(installer).href;
// No installation paths are invoked. Load the same seal predicate without executing main.
const {verifySourceRevision, DIST_SHA256} = await import(moduleUrl);
const sha256 = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const git = (dir,args) => execFileSync('git',args,{cwd:dir,encoding:'utf8'});
const destination = p => ['--skip-build','--no-timer','--no-skill',
  '--nn-node-home',join(p,'nn-node'),'--bin-dir',join(p,'local-bin'),'--verify-source-only'];

test('installer fails closed on dirty/mismatched source and passes on clean sealed source', () => {
  const parent = mkdtempSync(join(tmpdir(),'install-identity-'));
  const probe = join(parent,'probe');

  try {
    mkdirSync(probe);
    execFileSync('git',['init','--quiet',probe]);
    git(probe,['fetch','--quiet','--no-tags',root,git(root,['rev-parse','HEAD']).trim()]);
    git(probe,['checkout','--quiet','FETCH_HEAD']);
    git(probe,['config','user.name','Installer Fixture']);
    git(probe,['config','user.email','installer-fixture@example.invalid']);
    const files = ['application/browser-runner/driver.mjs','application/browser-runner/search-routes.mjs',
      'application/browser-runner/kinematics.mjs','application/browser-runner/install-global.mjs',
      'scripts/lib/macos-codesign.mjs','docs/skills/nn-browser/SKILL.md','.agents/skills/nn-browser/SKILL.md'];
    for (const path of files) {
      mkdirSync(join(probe, path, '..'), {recursive: true});
      copyFileSync(join(root,path),join(probe,path));
    }
    // Isolated fixture commit, carrying the exact recorded binary and reviewed source.
    mkdirSync(join(probe,'dist/bin'),{recursive:true});
    copyFileSync(join(root,'dist/bin/nn-browser'),join(probe,'dist/bin/nn-browser'));
    assert.equal(sha256(join(probe,'dist/bin/nn-browser')),DIST_SHA256);
    // The isolated commit records the exact binary digest in its source input.
    const recorded = join(probe,files[3]);
    writeFileSync(recorded,readFileSync(recorded,'utf8').replace(DIST_SHA256,sha256(join(probe,'dist/bin/nn-browser'))));
    git(probe,['add','-f','--',...files,'dist/bin/nn-browser']);
    git(probe,['commit','--quiet','-m','isolated installer identity fixture']);
    const revision = git(probe,['rev-parse','HEAD']).trim();
    const run = args => spawnSync(process.execPath,[join(probe,'application/browser-runner/install-global.mjs'),...args],
      {cwd:probe,encoding:'utf8'});
    // The fixture was clean and its clone HEAD must equal the supplying commit.
    if (verifySourceRevision(probe,revision).sourceRevision !== revision) throw new Error('revision seal mismatch');
    const original = readFileSync(join(probe,files[0]));
    writeFileSync(join(probe,files[0]),Buffer.concat([original,Buffer.from('\n// dirty fixture\n')]));
    const dirty = run(destination(probe));
    console.log(JSON.stringify({case:'dirty',command:[process.execPath,join(probe,'application/browser-runner/install-global.mjs'),...destination(probe)],exitCode:dirty.status,stdout:dirty.stdout,stderr:dirty.stderr}));
    assert.equal(dirty.status,1);
    assert.match(String(dirty.stderr),/UNSEALED_SOURCE: dirty worktree/);
    assert.equal(existsSync(join(probe,'nn-node')),false);
    assert.equal(existsSync(join(probe,'local-bin')),false);

    writeFileSync(join(probe,files[0]),original);
    const sealed = run([...destination(probe),'--from-commit',revision]);
    console.log(JSON.stringify({case:'sealed',command:[process.execPath,join(probe,'application/browser-runner/install-global.mjs'),...destination(probe),'--from-commit',revision],exitCode:sealed.status,stdout:sealed.stdout,stderr:sealed.stderr}));
    assert.equal(sealed.status,0,sealed.stderr);
    assert.equal(JSON.parse(sealed.stdout).copied,false);
    assert.equal(JSON.parse(sealed.stdout).sourceIdentity.binarySha256,DIST_SHA256);
    assert.equal(existsSync(join(probe,'nn-node')),false);

    writeFileSync(recorded, readFileSync(recorded,'utf8').replace(/(BUILT_REVISION = ")[a-f0-9]+/, '$1abcdef0'));
    git(probe,['add','--',files[3]]);
    git(probe,['commit','--quiet','-m','isolate wrong revision label']);
    const wrongRevision = run(destination(probe));
    assert.equal(wrongRevision.status,1);
    assert.match(wrongRevision.stderr,/UNSEALED_SOURCE: dist binary revision mismatch/);
    assert.equal(existsSync(join(probe,'nn-node')),false);

    writeFileSync(join(probe,files[0]),readFileSync(join(probe,files[0]),'utf8')+'\n// mismatch\n');
    const mismatch = run([...destination(probe),'--from-commit',revision]);
    assert.equal(mismatch.status,1);
    assert.match(String(mismatch.stderr),/UNSEALED_SOURCE: dirty worktree/);
    assert.equal(existsSync(join(probe,'nn-node')),false);
  } finally {
    rmSync(parent,{recursive:true,force:true});
  }
});
