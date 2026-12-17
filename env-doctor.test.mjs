import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { EnvDoctor, runDoctor, sanitizedReport, serveEnvironment } from './env-doctor.mjs';

const fixtures = JSON.parse(fs.readFileSync(new URL('./doctor-fixtures.json',import.meta.url)));
function project(t, files={}) {
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'env check ; $-'));
  t.after(()=>fs.rmSync(directory,{force:true,recursive:true}));
  for (const [name,value] of Object.entries(files)) {
    const file=path.join(directory,name);
    if (value===null) fs.mkdirSync(file);
    else fs.writeFileSync(file,value);
  }
  return {id:'demo',name:'Demo',directory};
}

async function request(doctor,p,method='GET',query='projectId=demo',type='application/json') {
  const req = {method,headers:{'content-type':type}};
  const res = {writeHead(status,headers){this.status=status;assert.equal(headers['Cache-Control'],'no-store');},
    end(body){this.data=JSON.parse(body);}};
  await serveEnvironment(req,res,new URL('http://localhost/api/env-health?'+query),[p],doctor);
  return res;
}

for (const {name,files,expected} of fixtures) {
  test('Scaffold v1 fixture '+name,async t=>{
    const p=project(t,files);
    const doctor=new EnvDoctor({run:async directory=>{
      const report=process.env.TEST_SCAFFOLD_CLI
        ? await runDoctor(directory,process.env.TEST_SCAFFOLD_CLI) : structuredClone(expected);
      assert.deepEqual(report,expected);
      report.extra='VALUE_SENTINEL';
      report.provider.projectId='ID_SENTINEL';
      report.local.script='COMMAND_SENTINEL';
      return report;
    }});
    await doctor.sync([p]);
    const health=doctor.get(p);
    assert.equal(health.source,'scaffold');
    assert.deepEqual(health.report,expected);
    const card=(await request(doctor,p)).data;
    assert.doesNotMatch(JSON.stringify([health,card]),/SENTINEL|hidden/);
    assert.equal('missing' in card.envHealth.report.local,false);
    assert.equal('total' in card.envHealth.report.local,expected.local.state==='compared');
  });
}

test('CLI argument array, no inherited secrets, timeout, missing dependency and invalid stdout',async t=>{
  const p=project(t);
  const cli=path.join(p.directory,'mock cli.mjs');
  fs.writeFileSync(cli,'console.log(JSON.stringify([process.argv.slice(2),process.env.PATH]))');
  assert.deepEqual(await runDoctor(p.directory,cli),[['env','doctor',p.directory,'--json'],null]);
  for (const code of ["console.log('VALUE_SENTINEL')","import 'missing-sentinel-dependency'","setInterval(()=>{},1000)"]) {
    fs.writeFileSync(cli,code);
    const doctor=new EnvDoctor({run:dir=>runDoctor(dir,cli,200)});
    await doctor.refresh(p);
    assert.equal(doctor.get(p).source,'local');
    assert.doesNotMatch(JSON.stringify(doctor.get(p)),/SENTINEL|dependency/);
  }
});

test('untrusted reports never supply arbitrary names, values, claims or counts',async t=>{
  const {files,expected}=fixtures[0];
  const p=project(t,files);
  for (const fields of [
    {version:'1'}, {version:2}, {runtime:'ready'}, {provider:null},
    {provider:{...expected.provider,kind:'ID_SENTINEL'}},
    {provider:{...expected.provider,path:'/PATH_SENTINEL'}},
    {provider:{...expected.provider,verification:'verified'}},
    ...[{present:-1},{present:1},{missing:['PRIVATE_SENTINEL']},{missing:['A=B']},
      {missing:['C','C'],present:1},{total:100,present:99}].map(overrides=>({local:{...expected.local,...overrides}}))
  ]) {
    await assert.rejects(sanitizedReport({...expected,...fields},p.directory));
  }
  const doctor=new EnvDoctor({run:()=>({...expected,version:2})});
  await doctor.sync([p]);
  assert.equal(doctor.get(p).source,'local');
  assert.deepEqual(doctor.get(p).report.local,expected.local);
  assert.equal(doctor.get(p).report.provider,undefined);
  assert.doesNotMatch(JSON.stringify(doctor.get(p)),/SENTINEL/);
});

test('polls reuse cache, file edits debounce, registered refreshes coalesce and unavailable projects do not run',async t=>{
  let calls=0;
  const p=project(t);
  const doctor=new EnvDoctor({run:async()=>{calls++;return fixtures[3].expected;}});
  await doctor.sync([p]);
  for (let i=0;i<3;i++) {
    await doctor.sync([{...p}]);
    assert.equal((await request(doctor,p)).status,200);
  }
  assert.equal(calls,1);
  for (const file of ['.env','.env.local','.infisical.json','.infisical.yaml','package.json']) {
    const prior=calls;
    const dest=path.join(p.directory,file);
    fs.writeFileSync(dest,'a');
    await doctor.sync([p]);
    assert.equal(doctor.get(p).stale,true);
    fs.writeFileSync(dest,'abc');
    await doctor.sync([p]);
    assert.equal(prior,calls);
    await doctor.sync([p]);
    assert.equal(calls,prior+1);
    assert.equal(doctor.get(p).stale,false);
  }
  const before=calls;
  const replies=await Promise.all([request(doctor,p,'POST'),request(doctor,p,'POST')]);
  assert.ok(replies.every(r=>r.status===200));
  const q=new URLSearchParams({projectDirectory:p.directory}).toString();
  assert.equal((await request(doctor,p,'GET',q)).status,200);
  assert.equal((await request(doctor,p,'POST',q)).status,400);
  assert.equal((await request(doctor,p,'POST','projectId=/tmp')).status,404);
  assert.equal((await request(doctor,p,'POST',undefined,'text/plain')).status,415);
  assert.equal((await request(doctor,p,'DELETE')).status,405);
  const moved={...p,directory:p.directory+'/missing'};
  assert.equal(doctor.get(moved),null);
  await doctor.sync([moved]);
  assert.equal(doctor.get(moved).report.local.state,'unavailable');
  assert.equal(calls,before+1);
  await doctor.sync([]);
  assert.equal(doctor.get(moved),null);
});

test('a failed reconciliation retains last known results as stale until a successful retry',async t=>{
  const p=project(t);
  let time=0,fail=false,calls=0;
  const doctor=new EnvDoctor({now:()=>time,run:()=>{
    calls++;
    if(fail) throw Error('TOKEN_SENTINEL');
    return fixtures[3].expected;
  }});
  await doctor.sync([p]);
  time=900000;
  fail=true;
  assert.equal(doctor.get(p).stale,true);
  await doctor.sync([p]);
  await doctor.sync([p]);
  assert.equal(calls,2);
  assert.equal(doctor.get(p).checkedAt,0);
  assert.equal(doctor.get(p).stale,true);
  assert.doesNotMatch(JSON.stringify(doctor.get(p)),/SENTINEL/);
  time+=60000;
  fail=false;
  await doctor.sync([p]);
  assert.equal(doctor.get(p).checkedAt,time);
  assert.equal(doctor.get(p).stale,false);
});

test('losing the directory keeps the previous report stale until a successful inspection',async t=>{
  const p=project(t);
  let fail=false;
  const doctor=new EnvDoctor({run:()=>{
    if (fail) throw Error('Offline');
    return fixtures[3].expected;
  }});
  await doctor.sync([p]);
  const prior=doctor.get(p);
  fs.rmdirSync(p.directory);
  await doctor.refresh(p);
  assert.deepEqual(doctor.get(p),{...prior,stale:true});
  fs.mkdirSync(p.directory);
  fail=true;
  await doctor.refresh(p);
  assert.deepEqual(doctor.get(p),{...prior,stale:true});
  fail=false;
  await doctor.refresh(p);
  assert.equal(doctor.get(p).stale,false);
});

test('rechecks arriving after the read await one shared follow-up inspection',async t=>{
  const p=project(t,fixtures[0].files);
  const file=path.join(p.directory,'.env.local');
  let started,release,calls=0;
  const reading=new Promise(resolve=>{started=resolve;});
  const blocked=new Promise(resolve=>{release=resolve;});
  const doctor=new EnvDoctor({run:async()=>{
    const report=structuredClone(fixtures[0].expected);
    if (fs.readFileSync(file,'utf8').includes('C=')) {
      Object.assign(report.local,{present:3,missing:[]});
    }
    if (++calls===1) {started();await blocked;}
    return report;
  }});
  const first=doctor.sync([p]);
  await reading;
  fs.appendFileSync(file,'\nC=');
  const followups=[request(doctor,p,'POST'),request(doctor,p,'POST')];
  release();
  await first;
  for (const reply of await Promise.all(followups)) {
    assert.equal(reply.data.envHealth.report.local.present,3);
    assert.equal(reply.data.envHealth.stale,false);
  }
  assert.equal(calls,2);
});

test('startup limits parallel subprocesses across projects',async t=>{
  let peak=0,active=0;
  const doctor=new EnvDoctor({run:async()=>{
    peak=Math.max(peak,++active);
    await new Promise(resolve=>setTimeout(resolve,10));
    active--;
    return fixtures[3].expected;
  }});
  await doctor.sync(Array.from({length:6},(_,i)=>({...project(t),id:String(i)})));
  assert.equal(peak,2);
});

test('local gaps and ambiguous provider evidence never imply a runtime failure',()=>{
  const html=fs.readFileSync(new URL('./public/index.html',import.meta.url),'utf8');
  const ui=vm.createContext({});
  vm.runInContext(html.slice(html.indexOf('function environmentText('),html.indexOf('const checkingEnv')),ui);
  const card=i=>({report:fixtures[i].expected});
  assert.match(ui.envChip(card(0)),/2\/3 configured locally/);
  assert.match(ui.envChip(card(1)),/Infisical · Unverified/);
  assert.equal(ui.envChip(card(1),true),'');
  assert.match(ui.envChip(card(3)),/No environment template/);
  assert.match(ui.envChip({report:{local:{state:'compared',total:0,present:0,missing:[]}}}),/No template keys declared/);
  assert.match(ui.envChip(card(4)),/unavailable/i);
  assert.match(ui.envChip({...card(0),stale:true}),/Stale/);
});
