import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import {Readable} from 'node:stream';
import {PrActivity} from './pr-activity.mjs';
import {CommandReceipts,PrActions,servePrAction} from './pr-actions.mjs';
import {inspectReview} from './cr-review-check.mjs';
import {ReviewQueue} from './cr-review-queue.mjs';
import {RecentChats} from './recent-chats.mjs';
import {CodexFixes} from './codex-feedback.mjs';

const headSha='a'.repeat(40);
const ref={projectId:'demo',slug:'Demo/App',prNumber:42,headSha};
const body={projectId:'demo',pr:42,headSha,action:'review'};
const now=Date.parse('2026-12-16T15:00:00Z');
const iso=ms=>new Date(ms).toISOString();
const bot={login:'coderabbitai'};
const signals={
  isCrAuthor:login=>login===bot.login,
  isRateLimitSignal:text=>/limit/i.test(text),
  crFinishedClearFromText:text=>/no actionable/i.test(text)
};
const raw=(reviews=[],comments=[])=>({
  commits:{nodes:[{commit:{committedDate:iso(now-1000)}}]},
  reviews:{nodes:reviews},comments:{nodes:comments},earlyComments:{nodes:comments}
});

function harness(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'timeline-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const x={time:now,file:path.join(dir,'history'),writes:0,notices:[],
    restart() {
      const clock=()=>x.time;
      const history=x.history=new PrActivity(x.file,{now:clock,warn:m=>x.notices.push(m)});
      const gh=async()=>({ok:true,data:{number:42,state:'open',draft:false,
        head:{sha:headSha},base:{repo:{full_name:'demo/app'}}}});
      const receipts=new CommandReceipts(path.join(dir,'receipts'),gh,clock);
      const send=(target,action)=>receipts.send(target,action,async()=>{
        x.writes++;
        if (x.fail) throw Error('secret delivery error');
        return {ok:true};
      });
      x.queue=new ReviewQueue({file:path.join(dir,'jobs'),history,now:clock,
        inspect:async()=>({eligible:true,headSha,limit:x.limit,reviewed:x.reviewed}),
        post:job=>send(job,'review')});
      x.actions=new PrActions({history,enabled:true,repository:()=>({slug:'demo/app'}),
        gh,soak:()=>null,queue:x.queue,send});
    },
    events:()=>x.history.recent('demo/app',42),
    kinds:()=>x.events().map(e=>e.kind)
  };
  x.restart();
  return x;
}

test('widget request, confirmed delivery, rate limit, sleep, restart, retry and outcome stay in order',async t=>{
  const x=harness(t);
  const req=Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),{
    method:'POST',headers:{'content-type':'application/json','x-dashboard-client':'widget'}
  });
  await servePrAction(req,{writeHead:s=>assert.equal(s,200),end(){}},'/api/cr-action',x.actions);
  assert.deepEqual(x.events().map(e=>[e.source,e.kind]),[['widget','requested'],['github','posted']]);
  x.time+=35000;
  x.limit={state:'limited',limitedSince:iso(now+1000),limitedUntil:iso(now+90000)};
  await x.queue.tick();
  x.queue.observe(ref,x.limit);
  x.history.observe(ref,raw(),x.limit,signals);
  assert.deepEqual(x.kinds(),['requested','posted','limited','queued']);
  assert.equal(x.events().at(-1).until,iso(now+150000));
  x.restart();
  x.time+=600000;
  x.limit=null;
  await x.queue.tick();
  await x.queue.tick();
  assert.equal(x.writes,2);
  assert.deepEqual(x.kinds().slice(-2),['retrying','posted']);
  assert.equal(x.events().at(-2).at,iso(x.time));
  x.time+=1000;
  x.history.observe(ref,raw(),{state:'reviewing'},signals);
  const review={author:bot,submittedAt:iso(x.time+500),commit:{oid:headSha},body:'private feedback'};
  x.time+=1000;
  x.history.observe(ref,raw([review]),{state:'actionable',actionable:2},signals);
  const content=fs.readFileSync(x.file,'utf8');
  x.restart();
  for (let i=0;i<10;i++) {
    x.time+=1000;
    x.history.observe(ref,raw([review]),{state:'actionable',actionable:2},signals);
  }
  assert.equal(fs.readFileSync(x.file,'utf8'),content);
  x.history.observe(ref,raw([review]),{state:'clear',actionable:0},signals);
  assert.deepEqual(x.kinds().slice(-4),['reviewing','reviewed','feedback','feedback']);
  assert.deepEqual(x.events().slice(-2).map(e=>e.count),[2,0]);
  assert.ok(x.events().every(e=>e.headSha===headSha));
  assert.deepEqual(x.events().map(e=>e.at),x.events().map(e=>e.at).sort());
  assert.doesNotMatch(content,/private feedback|@coderabbitai|projectId/);
});

test('failed requests, retry changes and cancellation stay distinct from delivery',async t=>{
  const x=harness(t);
  x.fail=true;
  await assert.rejects(x.actions.handle('/api/cr-action',{...body,action:'autofix'}));
  await assert.rejects(x.actions.handle('/api/cr-action',{...body,headSha:'b'.repeat(40)}));
  assert.deepEqual(x.kinds(),['requested','unconfirmed','requested','rejected']);
  const limit={state:'limited',limitedUntil:iso(now+5000)};
  x.queue.observe(ref,limit);
  x.time+=70000;
  await x.queue.tick();
  assert.deepEqual(x.kinds().slice(-3),['retrying','unconfirmed','rescheduled']);
  x.queue.cancel(ref);
  assert.equal(x.kinds().at(-1),'canceled');
  assert.doesNotMatch(fs.readFileSync(x.file,'utf8'),/secret|error|posted/);
});

test('the verified head, author and review timestamps constrain observed outcomes',t=>{
  const x=harness(t);
  const review={author:bot,submittedAt:iso(now),body:'raw review',commit:{oid:headSha}};
  const unrelated=[{...review,author:{login:'dev'}},{...review,commit:{oid:'old'}},{...review,body:'limit'}];
  const fix={author:bot,updatedAt:iso(now+1),body:'Autofix status by CodeRabbit **Completed:** secret'};
  x.history.observe(ref,raw(unrelated,[{...fix,author:{login:'dev'}}]),{state:'pending'},signals);
  assert.deepEqual(x.events(),[]);
  x.time+=100;
  for(let i=0;i<2;i++)x.history.observe(ref,raw([review],[fix]),{state:'clear',actionable:0},signals);
  assert.deepEqual(x.kinds(),['reviewed','autofix-completed','feedback']);
  assert.doesNotMatch(fs.readFileSync(x.file,'utf8'),/secret|raw review/);
});

test('Codex preview and preparation never claim a chat received the prompt',async t=>{
  const x=harness(t);
  const target={projectId:'demo',pr:42,repository:'demo/app',headSha,fixKind:'ci'};
  const fixes=new CodexFixes({project:()=>({repo:'https://github.com/demo/app'}),
    history:x.history,activity:()=>null,chats:{rows:[],list:()=>[]},
    read:async()=>({number:42,headSha,state:'open',draft:false,ci:'failing',
      url:'https://github.com/demo/app/pull/42',evidence:{checks:['private check name']}})});
  await fixes.handle('/api/codex-fix',{...target,mode:'preview'});
  assert.deepEqual(x.events(),[]);
  await fixes.handle('/api/codex-fix',{...target,mode:'widget'});
  assert.deepEqual(x.kinds(),['handoff']);
  assert.doesNotMatch(fs.readFileSync(x.file,'utf8'),/private|prompt|posted/);
});

test('agent follow-up suppresses heartbeats and never persists identities, summaries or chat contents',t=>{
  const x=harness(t);
  const source=fs.readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const ctx=vm.createContext({agentActivityByProject:new Map(),AGENT_IDLE_MS:2700000,
    AGENT_PROTOCOL_VERSION:2,recentChats:new RecentChats(path.join(path.dirname(x.file),'chats'))});
  vm.runInContext(source.slice(source.indexOf('function getAgentActivity('),
    source.indexOf('\nsetInterval(',source.indexOf('function setAgentActivity('))),ctx);
  function report(fields) {
    ctx.setAgentActivity('demo',{phase:'start',agent:'codex',chatId:'secret chat',summary:'secret summary',...fields},
      (prNumber,kind,agent)=>x.history.record({...ref,prNumber},{source:'agent',kind,agent}));
  }
  report({pr:42});
  report({});
  report({chatStatus:'waiting'});
  report({chatStatus:'waiting'});
  report({phase:'finish'});
  report({phase:'finish'});
  report({pr:41,agent:'secret user'});
  assert.deepEqual(x.kinds(),['started','waiting','finished']);
  assert.equal(x.history.recent(ref.slug,41)[0].agent,'other');
  assert.deepEqual(x.history.recent('other/app',42),[]);
  assert.doesNotMatch(fs.readFileSync(x.file,'utf8'),/secret|summary|chat/);
});

test('bounded private storage survives restart and malformed history never blocks a review',async t=>{
  const x=harness(t);
  for (let i=1;i<=129;i++) x.history.record({...ref,prNumber:i},{kind:'requested',source:'dashboard',prompt:'secret'});
  for (let i=0;i<40;i++) x.history.record(ref,{kind:'started',source:'agent',at:iso(now+i)});
  assert.equal(fs.statSync(x.file).mode&0o777,0o600);
  x.restart();
  assert.deepEqual(x.history.recent(ref.slug,1),[]);
  assert.equal(x.events().length,12);
  assert.equal(x.events()[0].at,iso(now+28));
  const saved=JSON.parse(fs.readFileSync(x.file,'utf8'));
  assert.equal(saved.length,128);
  assert.equal(saved.at(-1)[1].length,32);
  fs.writeFileSync(x.file,'not valid');
  x.restart();
  await x.actions.handle('/api/cr-action',body);
  assert.equal(x.writes,1);
  assert.equal(x.notices.length,1);
  assert.equal(fs.readFileSync(x.file,'utf8'),'not valid');
});

test('a confirmed review command stays posted even when the tracking file cannot be updated',async t=>{
  const x=harness(t);
  x.queue.file=path.join(x.file,'not-a-directory');
  await assert.rejects(x.actions.handle('/api/cr-action',body),/posted but tracking failed/);
  assert.equal(x.writes,1);
  assert.deepEqual(x.kinds(),['requested','posted']);
});

test('retry inspection and late polls record a matching review once, even out of order',async t=>{
  const x=harness(t);
  const pr={...raw(),number:42,state:'OPEN',isDraft:false,headRefOid:headSha,
    early:{nodes:[]},comments:{nodes:[],pageInfo:{}},
    commits:{nodes:[{commit:{oid:headSha,checkSuites:{nodes:[]}}}]}};
  const opts={...signals,history:x.history,collectRateLimitWindows:()=>null,crLiveReviewing:()=>true,
    previews:{updateSoakFromComments(){},getSoak(){}},
    ghApi:async()=>({ok:true,data:{repository:{nameWithOwner:ref.slug,pullRequest:pr}}})};
  const review={author:bot,commit:{oid:headSha},submittedAt:iso(now),body:'done'};
  pr.reviews.nodes=[{...review,commit:{oid:'b'.repeat(40)}},{...review,body:'rate limit'}];
  await inspectReview(ref,opts);
  assert.deepEqual(x.kinds(),[]);
  pr.reviews.nodes=[review];
  await inspectReview(ref,opts);
  assert.deepEqual(x.kinds(),['reviewed']);
  x.history.observe(ref,raw([{...review,submittedAt:iso(now+2000)}]),{},signals);
  x.restart();
  await inspectReview(ref,{...opts,history:x.history});
  assert.deepEqual(x.events().map(e=>e.at),[iso(now),iso(now+2000)]);
});
