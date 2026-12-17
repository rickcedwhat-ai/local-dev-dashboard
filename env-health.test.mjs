import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localCoverage } from './env-health.mjs';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'env-health-'));
  t.after(() => fs.rmSync(directory, {recursive:true, force:true}));
  const project = {id:'sample',directory};
  const file = name => path.join(directory,name);
  const write = (name,data) => fs.writeFileSync(file(name),data);
  const check = () => localCoverage(directory);
  return {project,file,write,check};
}

test('distinguishes no template from an empty template', async t => {
  const {write,check} = fixture(t);
  write('.env','PRIVATE_ONLY=private');
  assert.deepEqual(await check(),{state:'no-template'});
  write('.env.example','# KEY=example\n\n# empty\n');
  assert.deepEqual(await check(),{state:'compared',total:0,present:0,missing:[]});
});

test('keys are case-sensitive, combined across both local files and compared by presence only', async t => {
  const {write,check,file} = fixture(t);
  write('.env.example','\ufeff# example\r\n export HOST =localhost\r\nPORT=\r\nHOST=x\r\nKey=value\r\nX.y-z=1\r\n');
  assert.deepEqual(await check(), {state:'compared',total:4,present:0,missing:['HOST','Key','PORT','X.y-z']});
  write('.env','export HOST=\nKEY=value\nX.y-z = a=b#ignored\n#Key=comment');
  write('.env.local','PORT=0\nHOST=override\n');
  assert.deepEqual(await check(), {state:'compared',total:4,present:3,missing:['Key']});
  write('.env.local','PORT=0\nKey=""\n');
  assert.deepEqual(await check(), {state:'compared',present:4,total:4,missing:[]});
  fs.unlinkSync(file('.env'));
  assert.deepEqual(await check(), {state:'compared',total:4,present:2,missing:['HOST','X.y-z']});
  fs.unlinkSync(file('.env.example'));
  assert.deepEqual(await check(),{state:'no-template'});
});

test('only missing template names reach the summary, including with multiline and escaped quotes', async t => {
  const {write,check,file,project} = fixture(t);
  const example = 'TOKEN="example-private\\"quoted\nFAKE_NAME=hidden\n"\nNEEDED=do-not-show\nTHIRD=';
  const local = "TOKEN='secret\nNEEDED=hidden\n'\nLOCAL_ONLY=" + '\x60some\nTHIRD=private\n\x60';
  write('.env.example',example);
  write('.env',local);
  const before = structuredClone(project);
  const first = await check();
  assert.deepEqual(first,{state:'compared',present:1,total:3,missing:['NEEDED','THIRD']});
  assert.deepEqual(await check(),first);
  assert.deepEqual(project,before);
  assert.equal(fs.readFileSync(file('.env'),'utf8'),local);
  assert.equal(fs.readFileSync(file('.env.example'),'utf8'),example);
  assert.deepEqual(fs.readdirSync(project.directory).sort(),['.env','.env.example']);
});

test('unreadable, oversized or incomplete inputs never report false success and can recover', async t => {
  const {write,check,file} = fixture(t);
  write('.env.example','APP_KEY=example');
  fs.mkdirSync(file('.env'));
  assert.deepEqual(await check(),{state:'unavailable'});
  fs.rmdirSync(file('.env'));
  for (const data of ['APP_KEY="unterminated\nTOKEN=private', 'APP_KEY=a\0b', 'x'.repeat(256*1024+1)]) {
    write('.env',data);
    assert.deepEqual(await check(),{state:'unavailable'});
  }
  write('.env','APP_KEY=secret');
  assert.equal((await check()).present,1);
});

test('a symlink is never followed for the template or a local file', {skip:process.platform==='win32'}, async t => {
  const {file,write,check} = fixture(t);
  write('outside','TOKEN=secret');
  fs.symlinkSync(file('outside'),file('.env.example'));
  assert.deepEqual(await check(),{state:'unavailable'});
  fs.unlinkSync(file('.env.example'));
  write('.env.example','TOKEN=');
  fs.symlinkSync(file('outside'),file('.env.local'));
  assert.deepEqual(await check(),{state:'unavailable'});
});
