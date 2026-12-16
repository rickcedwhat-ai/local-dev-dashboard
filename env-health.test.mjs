import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import vm from 'node:vm';
import path from 'node:path';
import { EnvHealth } from './env-health.mjs';

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'env-health-'));
  t.after(() => fs.rmSync(directory, {recursive:true, force:true}));
  const project = {id:'sample',directory};
  const health = new EnvHealth();
  const file = name => path.join(directory,name);
  const write = (name,data) => fs.writeFileSync(file(name),data);
  const check = async () => {
    await health.refresh(project);
    return health.get(project);
  };
  return {health,project,file,write,check};
}

test('no template or no declared keys stays quiet, even with local keys', async t => {
  const {write,check} = fixture(t);
  write('.env','PRIVATE_ONLY=private');
  assert.equal(await check(),null);
  write('.env.example','# KEY=example\n\n# empty\n');
  assert.equal(await check(),null);
});

test('keys are case-sensitive, combined across both local files and compared by presence only', async t => {
  const {write,check,file} = fixture(t);
  write('.env.example','\ufeff# example\r\n export HOST =localhost\r\nPORT=\r\nHOST=x\r\nKey=value\r\nX.y-z=1\r\n');
  assert.deepEqual(await check(), {state:'missing',total:4,missing:['HOST','PORT','Key','X.y-z']});
  write('.env','export HOST=\nKEY=value\nX.y-z = a=b#ignored\n#Key=comment');
  write('.env.local','PORT=0\nHOST=override\n');
  assert.deepEqual(await check(), {state:'missing',total:4,missing:['Key']});
  write('.env.local','PORT=0\nKey=""\n');
  assert.deepEqual(await check(), {state:'ok',total:4,missing:[]});
  fs.unlinkSync(file('.env'));
  assert.deepEqual(await check(), {state:'missing',total:4,missing:['HOST','X.y-z']});
  fs.unlinkSync(file('.env.example'));
  assert.equal(await check(),null);
});

test('only missing template names reach the summary, including with multiline and escaped quotes', async t => {
  const {write,check,file,project,health} = fixture(t);
  const example = 'TOKEN="example-private\\"quoted\nFAKE_NAME=hidden\n"\nNEEDED=do-not-show\nTHIRD=';
  const local = "TOKEN='secret\nNEEDED=hidden\n'\nLOCAL_ONLY=" + '\x60some\nTHIRD=private\n\x60';
  write('.env.example',example);
  write('.env',local);
  const before = structuredClone(project);
  const first = await check();
  assert.deepEqual(first,{state:'missing',total:3,missing:['NEEDED','THIRD']});
  assert.equal(await check(),first);
  assert.deepEqual(project,before);
  assert.equal(fs.readFileSync(file('.env'),'utf8'),local);
  assert.equal(fs.readFileSync(file('.env.example'),'utf8'),example);
  assert.deepEqual(fs.readdirSync(project.directory).sort(),['.env','.env.example']);
  assert.equal(health.get({...project}),null);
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
  assert.equal((await check()).state,'ok');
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

test('separate projects and reloaded directories do not inherit each other’s summaries',async t=>{
  const {health,project,write} = fixture(t);
  const other = fixture(t);
  write('.env.example','BASE=');
  other.write('.env.example','OTHER=');
  await Promise.all([health.refresh(project),health.refresh(other.project)]);
  assert.deepEqual(health.get(project).missing,['BASE']);
  assert.deepEqual(health.get(other.project).missing,['OTHER']);
  const relative={id:project.id,directory:'.'};
  await health.refresh(relative);
  assert.equal(health.get(relative),null);
});

test('sidebar flags only missing keys and the header explains presence and unavailable states', () => {
  const html = fs.readFileSync(new URL('./public/index.html',import.meta.url),'utf8');
  const context = vm.createContext({});
  vm.runInContext(html.slice(html.indexOf('function envChip('),html.indexOf('function renderEnvHealth(')),context);
  const chip = context.envChip;
  const missing = {state:'missing',total:3,missing:['ONE','TWO']};
  assert.match(chip(missing,true), /Env 2/);
  assert.doesNotMatch(chip(missing,true), /ONE|TWO/);
  assert.match(chip(missing), /aria-controls="env-missing".*2 missing/);
  assert.match(chip({state:'ok',total:3}), /Keys present/);
  assert.match(chip({state:'unavailable'}), /Unavailable/);
  for (const health of [null, {state:'ok',total:3}, {state:'unavailable'}]) {
    assert.equal(chip(health,true),'');
  }
  assert.equal(chip(null),'');
});
