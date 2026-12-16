import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {Readable} from 'node:stream';
import {localDashboardHandler} from './local-request.mjs';
import {PrActions, CommandReceipts, servePrAction} from './pr-actions.mjs';
import {ReviewQueue} from './cr-review-queue.mjs';
import {threadSelection} from './cr-thread-selection.mjs';
import {postCrActionComment} from './cr-autofix.mjs';

const headSha = 'a'.repeat(40);
const repo = {owner:'demo',name:'app',slug:'demo/app'};
const ref = {projectId:'p',slug:repo.slug,prNumber:42,headSha};
const body = {projectId:'p',pr:42,headSha,action:'review'};
const route = '/api/cr-action';
const queueRoute = '/api/cr-queue-review';
const preview = '/api/cr-preview-leftovers';
const resolve = '/api/cr-resolve-leftovers';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'pr-actions-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const x = {
    now: Date.now(), writes:[], comments:[], reads:0, updates:[],
    pull:{number:42,state:'open',draft:false,head:{sha:headSha},base:{repo:{full_name:repo.slug}}},
    outcome:{ok:true},
    async gh(args) {
      x.reads++;
      if (args[1].includes('/comments?')) return {ok:true,data:x.comments};
      if (args[1]==='graphql') {
        if (args.some(a=>a.startsWith('query=mutation'))) {
          const id=args.at(-1).slice(3);
          x.writes.push(id);
          return {ok:true,data:{resolveReviewThread:{thread:{id,isResolved:true}}}};
        }
        return {ok:true,data:{repository:{nameWithOwner:repo.slug,pullRequest:x.graph}}};
      }
      assert.equal(args[1],'repos/demo/app/pulls/42');
      return {ok:true,data:x.pull};
    },
    restart() {
      const now=()=>x.now;
      x.receipts=new CommandReceipts(path.join(dir,'receipts'),x.gh,now);
      const send=(target,action)=>x.receipts.send(target,action,async()=>{
        x.writes.push(action);
        return x.outcome;
      });
      x.queue=new ReviewQueue({file:path.join(dir,'queue'),now,
        inspect:async()=>({eligible:true,headSha}),post:job=>send(job,'review'),
        blocked:job=>x.actions.busy(job)});
      x.actions=new PrActions({
        gh:x.gh,queue:x.queue,repository:id=>['p','alias'].includes(id)?repo:null,
        threads:threadSelection({gh:x.gh,now,isCrAuthor:name=>name==='coderabbitai',update:(...args)=>x.updates.push(args)}),
        enabled:true,soak:()=>x.soak,snapshot:()=>x.card,send,
        merge:async()=>{x.writes.push('merge');return {ok:true};}
      });
    },
    act(patch={},endpoint=route) {return x.actions.handle(endpoint,{...body,...patch});}
  };
  x.restart();
  return x;
}

test('missing or invalid input never defaults to a GitHub write',async t=>{
  const x=fixture(t);
  for(const patch of [{action:undefined},{action:'fix'},{pr:'42'},{pr:0},{pr:1.2},{pr:undefined},
    {headSha:null},{headSha:'short'},{projectId:'other'},{projectId:undefined},{repo:'other/app'}]) {
    await assert.rejects(x.act(patch));
  }
  for(const endpoint of ['/api/cr-autofix',queueRoute,resolve,'/api/pr-merge','/api/pr-dependabot-rebase']){
    await assert.rejects(x.act({},endpoint));
  }
  assert.equal((await postCrActionComment({owner:'demo',name:'app',prNumber:42,env:{PATH:'/nonexistent'}})).ok,false);
  assert.equal(x.reads,0);
  assert.deepEqual(x.writes,[]);
});

test('reject old head, draft, closed, wrong number, wrong repo, soak and non-Dependabot rebase',async t=>{
  const x=fixture(t);
  const saved=x.pull;
  for(const patch of [{head:{sha:'b'.repeat(40)}},{draft:true},{state:'closed'},{number:43},{base:{repo:{full_name:'wrong/app'}}}]){
    x.pull={...saved,...patch};
    for(const action of ['review','autofix']) await assert.rejects(x.act({action}),/changed/);
  }
  x.pull=saved;
  await assert.rejects(x.act({action:'rebase'},'/api/pr-dependabot-rebase'),/Dependabot/);
  x.soak={state:'soaking'};
  await assert.rejects(x.act(),/soaking/);
  assert.deepEqual(x.writes,[]);
});

test('project aliases and the worker cannot race a manual submission',async t=>{
  const x=fixture(t);
  x.queue.schedule(ref,{limitedUntil:new Date(x.now-120000).toISOString()});
  const first=x.act();
  await assert.rejects(x.act({projectId:'alias'}),/in progress/);
  await x.queue.tick();
  await first;
  await assert.rejects(x.act(),/already sent/);
  x.restart();
  await assert.rejects(x.act(),/already sent/);
  assert.deepEqual(x.writes,['review']);
});

test('a worker that wins the lock excludes manual actions and a second tick',async t=>{
  const x=fixture(t);
  x.queue.schedule(ref,{limitedUntil:new Date(x.now-120000).toISOString()});
  const running=x.queue.tick();
  await assert.rejects(x.act({action:'autofix'}),/in progress/);
  await Promise.all([running,x.queue.tick()]);
  await assert.rejects(x.act(),/already sent/);
  assert.deepEqual(x.writes,['review']);
});

test('lost delivery survives restart and reconciles before a second click',async t=>{
  const x=fixture(t);
  x.outcome={ok:false};
  await assert.rejects(x.act(),/unconfirmed/);
  x.restart();
  await assert.rejects(x.act(),/uncertain/);
  x.comments.push({created_at:new Date(x.now).toISOString(),body:'@coderabbitai review'});
  assert.equal((await x.act()).reconciled,true);
  assert.equal(x.queue.get(ref).state,'posted');
  assert.deepEqual(x.writes,['review']);
});

test('incomplete delivery history blocks retry until absence can be verified',async t=>{
  const x=fixture(t);
  x.outcome={ok:false};
  await assert.rejects(x.act({action:'autofix'}),/unconfirmed/);
  x.now+=31000;
  x.comments=Array(100).fill({body:'other'});
  await assert.rejects(x.act({action:'autofix'}),/uncertain/);
  x.comments=[];
  x.outcome={ok:true};
  await x.act({action:'autofix'});
  assert.deepEqual(x.writes,['autofix','autofix']);
});

test('queue controls must refer to the displayed head and rate-limit window',async t=>{
  const x=fixture(t);
  const limitedUntil=new Date(x.now+120000).toISOString();
  x.card={headSha,cr:{state:'limited',limitedUntil}};
  await assert.rejects(x.act({action:'queue'},queueRoute),/Limit changed/);
  await x.act({action:'queue',limitedUntil},queueRoute);
  await assert.rejects(x.act({action:'cancel',limitedUntil:'other'},queueRoute),/Queue changed/);
  await x.act({action:'cancel',limitedUntil},queueRoute);
  assert.equal(x.queue.get(ref).state,'canceled');
  assert.deepEqual(x.writes,[]);
});

function selection(t) {
  const x=fixture(t);
  const author={login:'coderabbitai'};
  const at=ms=>new Date(x.now+ms).toISOString();
  const thread=(id,ms=0,login=author.login)=>({id,path:'demo.js',line:3,isResolved:false,
    comments:{totalCount:1,nodes:[{author:{login},createdAt:at(ms),body:'Fix '+id}]}});
  x.graph={number:42,state:'OPEN',isDraft:false,headRefOid:headSha,
    comments:{nodes:[{body:'Autofix status by CodeRabbit **Completed:**',author,createdAt:at(1000)}]},
    reviewThreads:{pageInfo:{hasNextPage:false},nodes:[
      thread('one'),thread('two'),thread('new',3000),thread('human',0,'person'),{...thread('closed'),isResolved:true}
    ]}};
  x.preview=()=>x.act({action:'preview'},preview);
  x.resolve=(previewId,threadIds)=>x.act({action:'resolve',previewId,threadIds},resolve);
  return x;
}

test('only explicit previewed selections resolve, preserving new and omitted findings',async t=>{
  const x=selection(t);
  const {previewId,threads}=await x.preview();
  assert.deepEqual(threads.map(t=>t.id),['one','two']);
  for(const invalid of [[],['new'],['one','human'],['two','two'],['closed']]) {
    await assert.rejects(x.resolve(previewId,invalid));
  }
  assert.deepEqual(x.writes,[]);
  await x.resolve(previewId,['two']);
  await assert.rejects(x.resolve(previewId,['one']));
  assert.deepEqual(x.writes,['two']);
  assert.deepEqual(x.updates[0].slice(2),[1,1]);
});

test('stale, edited, expired, incomplete and unverified previews never resolve',async t=>{
  const x=selection(t);
  const first=await x.preview();
  x.graph.reviewThreads.nodes[0].comments.nodes[0].body='changed';
  await assert.rejects(x.resolve(first.previewId,['one']));
  const second=await x.preview();
  x.now+=301000;
  await assert.rejects(x.resolve(second.previewId,['one']));
  const third=await x.preview();
  x.graph.headRefOid='b'.repeat(40);
  await assert.rejects(x.resolve(third.previewId,['one']));
  x.graph.headRefOid=headSha;
  x.graph.reviewThreads.pageInfo.hasNextPage=true;
  await assert.rejects(x.preview());
  x.graph.reviewThreads.pageInfo.hasNextPage=false;
  x.graph.comments.nodes[0].author={login:'human'};
  await assert.rejects(x.preview());
  assert.deepEqual(x.writes,[]);
});

test('only local JSON actions reach the writer, with or without a browser origin', async t=>{
  const x=fixture(t);
  const handle=localDashboardHandler(4000,(req,res,url)=>servePrAction(req,res,url.pathname,x.actions));
  async function request(headers={}, method='POST', remoteAddress='127.0.0.1', data=body) {
    const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]),{
      method,url:route,socket:{remoteAddress},headers:{host:'127.0.0.1:4000','content-type':'application/json',...headers}
    });
    const res={writeHead(status){this.status=status;},end(){}};
    await handle(req,res);
    return res.status;
  }
  assert.equal(await request({origin:'https://elsewhere.test'}),403);
  assert.equal(await request({'sec-fetch-site':'cross-site'}),403);
  assert.equal(await request({host:'elsewhere.test:4000'}),403);
  assert.equal(await request({},'POST','192.0.2.1'),403);
  assert.equal(await request({},'GET'),405);
  assert.equal(await request({'content-type':'text/plain'}),415);
  assert.equal(await request({},'POST',undefined,'x'.repeat(33000)),413);
  assert.equal(x.reads,0);
  assert.deepEqual(x.writes,[]);
  assert.equal(await request(),200);
  const same={host:'localhost:4000',origin:'http://localhost:4000','sec-fetch-site':'same-origin'};
  assert.equal(await request(same),409);
  assert.deepEqual(x.writes,['review']);
});
