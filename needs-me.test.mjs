import test from 'node:test';
import assert from 'node:assert/strict';
import {RecentChats} from './recent-chats.mjs';
import './public/pr-card-shared.js';
import './public/needs-me.js';

const {build, markup} = globalThis.PrInbox;
const repo = 'https://github.com/team/sample';
const pr = (number, fields={}) => ({number, title:'Work '+number, ci:'passing', cr:{state:'clear'}, ...fields});
const project = (id,prs,fields={}) => ({id, name:id, repo, prs, ...fields});
const feedback = {state:'actionable', actionable:1};

test('one reason per repository and PR with stable priority and scoped links',()=>{
  const prs = [
    pr(6,{mergeBlock:'review'}),
    pr(20,{ci:'failing',cr:feedback}),
    pr(2,{mergeBlock:'conflicts',ci:'failing',cr:feedback}),
    pr(4,{state:'merged',ci:'failing'}),
    pr(5,{state:'closed',mergeBlock:'blocked'}),
  ];
  const work = [project('A',prs),project('B',prs,{repo:repo.toUpperCase()+'.git/'}),
    project('C',[pr(6,{ci:'failing'})],{repo:repo+'-docs'})];
  const {needs,other} = build(work);
  assert.deepEqual(needs.map(r=>[r.project,r.reason,r.href]),[
    ['A','Conflicts',repo+'/pull/2/conflicts'],
    ['A','CodeRabbit feedback',repo+'/pull/20'],
    ['C','CI failing',repo+'-docs/pull/6/checks'],
    ['A','Needs your review',repo+'/pull/6/files']
  ]);
  assert.equal(other.length,0);
  prs[1].cr={state:'clear'};
  assert.equal(build(work).needs.find(r=>r.number===20).href,repo+'/pull/20/checks');
});

test('CI, soaking, retry and quiet marks stay out of count, including repo aliases',()=>{
  const prs=[
    pr(1,{ci:'running'}),pr(2,{soak:{state:'soaking'},ci:'failing'}),
    pr(3,{cr:{state:'limited',reviewRetry:{state:'queued',fireAt:'2030-01-01T03:00:00Z'}}}),
    pr(4,{ci:'failing',cr:feedback}),pr(5,{draft:true}),pr(6,{mergeBlock:'review'}),
    pr(7,{ci:'failing',staleReason:'Offline'}),pr(8,{mergeBlock:'blocked'})
  ];
  const projects=[project('A',prs),project('B',prs)];
  const marks=(id,n)=>id==='A'?{}:n===4?{quietCi:true,quietCr:true}:n===6?{waiting:true}:{};
  const {needs,other}=build(projects,marks);
  assert.deepEqual(needs.map(r=>r.reason),['Blocked']);
  assert.deepEqual(other.map(r=>r.reason),['Updates paused','Waiting on author','Draft','Quieted','Review queued','Soaking','CI running']);
  assert.equal(build(projects,(id,n)=>n===4?{quietCr:true}:{}).needs.find(r=>r.number===4).reason,'CI failing');
});

test('input outranks active work, and finish restores the blocker without confusing idle or unrelated chats',()=>{
  const p=project('A',[pr(1,{ci:'failing'}),pr(2,{mergeBlock:'behind'})]);
  p.recentChats=[{id:'x',pr:1,provider:'codex',status:{state:'idle'}},{id:'b',pr:3,status:{state:'waiting'}}];
  p.agent={pr:1,working:true};
  assert.deepEqual(build([p]).other.map(r=>r.reason),['Agent working']);
  p.recentChats[0].status={state:'waiting',reason:'approval'};
  const row=build([p]).needs[0];
  assert.equal(row.reason,'Approval requested');
  assert.equal(row.chats[0].href,'codex://threads/x');
  p.recentChats[0].status.state='idle';
  p.agent=null;
  assert.deepEqual(build([p]).needs.map(r=>r.reason),['CI failing','Behind base']);
  p.prs[0].state='merged';
  assert.equal(build([p]).needs.length,1);
});

test('multiple waiting chats provide choices, and untrusted targets never become links',()=>{
  const p=project('A',[pr(1,{title:'<b>hello</b>'}),pr(2,{url:'javascript:alert(1)',ci:'failing'})]);
  p.recentChats=['cursor','codex','antigravity'].map(provider=>({id:'a/b',provider,pr:1,title:provider,
    openUrl:provider==='cursor'?'cursor://chat/1':'javascript:alert(1)',status:{state:'waiting'}}));
  const list=build([p]);
  assert.equal(list.needs.length,1);
  const html=markup(list,s=>String(s).replaceAll('<','&lt;'));
  assert.match(html,/cursor:\/\/chat\/1/);
  assert.match(html,/codex:\/\/threads\/a%2Fb/);
  assert.doesNotMatch(html,/javascript:|<b>/);
  assert.match(html,/Link unavailable/);
});

test('explicit PR links survive newer discoveries and the three-chat limit, and expire',()=>{
  const store=new RecentChats(null);
  const now=Date.now();
  const chat=id=>({id,provider:'codex',projectId:'p',updatedAt:new Date(now).toISOString()});
  store.rows=[{...chat('outside'),pr:1,phase:'start',chatStatus:'waiting'},
    {...chat('newer'),pr:2,phase:'start',updatedAt:new Date(now-1000).toISOString()},
    {...chat('different'),pr:1,projectId:'other',phase:'start'}];
  store.discovered.set('p',[chat('a'),chat('b'),chat('newer')]);
  const recent=store.list('p');
  const prs=[pr(1),pr(2)];
  assert.equal(recent.length,3);
  assert.equal(recent.some(c=>c.id==='outside'),false);
  const active=store.forPullRequests('p',prs,recent,now);
  assert.deepEqual(active.map(c=>[c.pr,c.status.state]),[[1,'waiting'],[2,'working']]);
  assert.equal(store.forPullRequests('p',prs,recent,now+46*60000).length,0);
  assert.equal(store.forPullRequests('p',[pr(9)],recent,now).length,0);
  const freshDiscovery = {...chat('outside'),updatedAt:new Date(now+46*60000).toISOString(),
    status:{state:'waiting',source:'activity'}};
  assert.equal(store.forPullRequests('p',prs,[freshDiscovery],now+46*60000).length,0);
});

test('stale and partial evidence cannot prompt a fix or merge, but explicit input still surfaces',()=>{
  const p=project('A',[pr(1,{checkedAt:'2020-01-01',cr:feedback}),pr(2,{partialReason:'Rate limit',mergeable:true})]);
  const list=build([p]);
  assert.equal(list.needs.length,0);
  assert.deepEqual(list.other.map(r=>r.reason),['Partial status','Stale status']);
  p.prChats=[{pr:1,id:'input',provider:'codex',status:{state:'waiting'}}];
  assert.equal(build([p]).needs[0].reason,'Input requested');
});

test('resuming a finished or expired PR chat cannot hide an unrelated failing check',()=>{
  const now=Date.now();
  const store=new RecentChats(null);
  const row={id:'c',projectId:'a',provider:'codex',pr:1,updatedAt:new Date(now-1000).toISOString()};
  const newChat={...row,updatedAt:new Date(now).toISOString(),status:{state:'working',source:'local-events'}};
  const p=project('a',[pr(1,{ci:'failing'})],{agent:{working:true,chatLinked:true,pr:1}});
  for (const change of [{phase:'finish'},{phase:'start',updatedAt:new Date(now-46*60000).toISOString()},
    {phase:'start',chatStatus:'idle',updatedAt:newChat.updatedAt}]) {
    store.rows=[{...row,...change}];
    p.prChats=store.forPullRequests('a',p.prs,[newChat],now);
    assert.equal(p.prChats.length,0);
    assert.equal(build([p]).needs[0].reason,'CI failing');
  }
  store.rows=[{...row,phase:'start',chatStatus:'waiting',updatedAt:newChat.updatedAt}];
  p.prChats=store.forPullRequests('a',p.prs,[newChat],now);
  assert.equal(build([p]).needs[0].reason,'Input requested');
});

test('completed or active reviews supersede historic retry failures',()=>{
  const cr={state:'clear',reviewRetry:{state:'failed',error:'Previously failed'}};
  const p=project('a',[pr(1,{cr,mergeBlock:'review'})]);
  assert.equal(build([p]).needs[0].reason,'Needs your review');
  cr.state='reviewing';
  assert.equal(build([p]).other[0].reason,'Review running');
  cr.state='pending';
  assert.equal(build([p]).needs[0].reason,'Review retry failed');
});
