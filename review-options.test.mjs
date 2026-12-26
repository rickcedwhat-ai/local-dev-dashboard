import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {ReviewOptions} from './review-options.mjs';
import {servePrAction} from './pr-actions.mjs';
import {CodexFixes} from './codex-feedback.mjs';

const report={protocol:2,provider:'coderabbit-cli'};
const api='/api/review-limits';
const project={id:'demo',repo:'https://github.com/owner/demo'};
const target={projectId:'demo',repository:'owner/demo',pr:12,headSha:'a'.repeat(40),mode:'widget'};
const pr={number:12,url:project.repo+'/pull/12',headSha:target.headSha,state:'open',draft:false,cr:{state:'clear'}};
const menu=(options,patch={})=>globalThis.DashboardPrUI.crMenuEntries({pr:{...pr,reviewOptions:options,...patch},mine:true});
const reviewOptions=()=>({version:1,cliLimit:null,cliDetected:true});
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cli-limit-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'limits.json');
  let time=Date.now();
  const make=()=>new ReviewOptions(file,{now:()=>time,detect:()=>false});
  return {file,make,advance:ms=>time+=ms,iso:ms=>new Date(time+ms).toISOString()};
}

test('cooldown persists across restarts, expires and never lets an estimate replace a known reset',t=>{
  const {file,make,advance,iso}=fixture(t);
  const store=make();
  assert.equal(store.status().cliLimit,null);
  assert.equal(store.status().cliDetected,false);
  assert.deepEqual(store.handle(api,report).cliLimit,{estimated:true,until:Date.parse(iso(900000))});
  const until=iso(120000);
  const exact=store.handle(api,{...report,until}).cliLimit;
  assert.deepEqual(exact,{estimated:false,until:Date.parse(until)});
  assert.deepEqual(store.handle(api,report).cliLimit,exact);
  assert.deepEqual(store.handle(api,{...report,until:iso(3000)}).cliLimit,exact);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),exact);
  assert.deepEqual(make().status().cliLimit,exact);
  advance(120000);
  assert.equal(store.status().cliLimit,null);
  assert.equal(make().status().cliLimit,null);
});

test('only validated reports can change the CLI clock',async t=>{
  const {make,iso}=fixture(t);
  const store=make();
  for(const patch of [{until:iso(-1)},{until:iso(86400001)},{until:'invalid'},{estimated:0},
    {protocol:1},{provider:'bot'},{output:'PRIVATE'},{until:Date.now()}]){
    assert.throws(()=>store.handle(api,{...report,...patch}));
  }
  assert.equal(store.status().cliLimit,null);
  const res={writeHead(status){this.status=status},end(body){this.data=JSON.parse(body)}};
  const req=Object.assign([Buffer.from(JSON.stringify(report))],{method:'POST',headers:{}});
  await servePrAction(req,res,api,store);
  assert.equal(res.status,415);
  req.headers['content-type']='application/json';
  await servePrAction(req,res,api,store);
  assert.equal(res.status,200);
  assert.equal(res.data.cliLimit.estimated,true);
});

test('the GitHub bot, CLI limit and Codex remain independent',()=>{
  const options=reviewOptions();
  const find=(list,kind)=>list.find(e=>e.fixKind===kind);
  assert.equal(menu(options).filter(e=>e.action==='review').length,1);
  assert.equal(find(menu(options),'review-cli').disabled,false);
  const limited={...options,cliLimit:{until:Date.now()+900000,estimated:true}};
  const list=menu(limited);
  assert.match(find(list,'review-cli').desc,/until ~/);
  assert.equal(find(list,'review-cli').disabled,true);
  assert.equal(find(list,'review-codex').disabled,false);
  assert.ok(list.some(e=>e.action==='review' && !e.disabled));
  const bot=menu(options,{cr:{state:'limited',limitedUntil:new Date(Date.now()+900000).toISOString()}});
  assert.ok(bot.some(e=>e.action==='queue-review'));
  assert.equal(find(bot,'review-cli').disabled,false);
  assert.equal(find(menu(undefined),'review-cli'),undefined);
  assert.equal(find(menu(options,{codexBusy:'busy'}),'review-codex').disabled,true);
  for(const patch of [{draft:true},{state:'merged'},{headSha:null},{stale:true},{soak:{}}])
    assert.equal(find(menu(options,patch),'review-cli'),undefined);
});

function request(options={}) {
  const service=new CodexFixes({project:()=>project,read:async()=>pr,activity:()=>null,
    chats:{list:()=>[{id:'thread',provider:'codex',pr:12}],rows:[]},reviewOptions,...options});
  return (fixKind,patch)=>service.handle('/api/codex-fix',{...target,fixKind,...patch});
}

test('review-only handoffs pin a clean PR with no blockers and preserve chat selection',async()=>{
  for(const kind of ['review-cli','review-codex']){
    const get=request();
    const preview=await get(kind,{mode:'preview'});
    assert.equal(preview.candidates[0].id,'thread');
    const result=await get(kind,{mode:'copy',chatId:'thread'});
    assert.equal(result.prompt,preview.prompt);
    assert.ok(result.prompt.includes(pr.url) && result.prompt.includes(target.headSha));
    assert.match(result.prompt,/Do not edit files/);
    assert.match(result.prompt,kind==='review-cli'?/coderabbit review --agent --committed/:/codex review --base/);
    assert.equal(result.prompt.includes('/api/review-limits'),kind==='review-cli');
    assert.doesNotMatch(result.prompt,/Validate the selected fix|@coderabbitai/);
    await assert.rejects(get(kind),/Recently prepared/);
  }
});

test('revalidate limits, head and availability at click time and after asynchronous GitHub reads',async()=>{
  let options=reviewOptions();
  const get=request({reviewOptions:()=>options,read:async()=>{
    options={...options,cliLimit:{until:Date.now()+900000}};
    return pr;
  }});
  await assert.rejects(get('review-cli'),/rate limited/);
  await assert.rejects(get('review-cli'),/rate limited/);
  assert.match((await get('review-codex')).prompt,/codex review/);
  await assert.rejects(request({read:async()=>({...pr,headSha:'b'.repeat(40)})})('review-codex'),/changed/);
  await assert.rejects(request({reviewOptions:null})('review-cli'),/unavailable/);
});

test('widget review uses one CLI path and stays read only',async()=>{
  const {prompt}=await request()('review-cli',{mode:'widget'});
  assert.match(prompt,/verified base as its only argument/);
  assert.match(prompt,/Never run both paths/);
  assert.match(prompt,/post to GitHub/);
  assert.doesNotMatch(prompt,/Reply in each/);
  assert.doesNotMatch((await request()('review-codex',{mode:'widget'})).prompt,/review helper/);
});
