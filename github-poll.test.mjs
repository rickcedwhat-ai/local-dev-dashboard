import {test} from 'node:test';
import assert from 'node:assert/strict';
import {GithubPoll} from './github-poll.mjs';
import {GitHubBudget} from './github-budget.mjs';

const repos=Array.from({length:15},(_,i)=>({slug:'owner/project-'+i}));
const [repo]=repos;
const slug=repo.slug;
const start=Date.parse('2026-12-16T12:00:00Z');
const card=(number,fields={})=>({number,headSha:'abc',ci:'passing',checkedAt:new Date(start).toISOString(),...fields});

test('15 repos, one running PR: faster updates with fewer requests and bounded discovery',t=>{
  let now=start;
  const poll=new GithubPoll(()=>now);
  const row=card(1,{ci:'running'});
  const cards=name=>name===slug?[row]:[];
  const sweeps=new Map();
  const times=[];
  let calls=0;
  for(let tick=0;tick<150;tick++,now+=4000) {
    const job=poll.next(repos,cards);
    if (!job) continue;
    const name=job.repo.slug;
    if (job.number) calls+=2; // one exact pull and one detail read
    else {
      calls+=name===slug?8:1;
      assert.ok(now-(sweeps.get(name)??start)<=128000);
      sweeps.set(name,now);
    }
    if(name===slug){
      times.push(now);
      row.checkedAt=new Date(now).toISOString();
    }
  }
  assert.equal(sweeps.size,repos.length);
  for(const at of sweeps.values())assert.ok(now-at<=128000);
  const maxGap=Math.max(...times.slice(1).map((at,i)=>at-times[i]));
  const baseline=10*(14+9); // old round-robin, including duplicate status
  assert.ok(calls<baseline);
  assert.ok(maxGap<=24000);
  t.diagnostic('10 minute request model: '+baseline+' to '+calls+', active maximum gap 60s to '+maxGap/1000+'s');
});

test('even continuous pressure cannot starve discovery, running PRs or scheduled background checks',()=>{
  let now=start;
  const poll=new GithubPoll(()=>now);
  const rows=repos.map((_,i)=>card(i+1,{cr:{state:i%2?'reviewing':'autofixing'}}));
  const last=new Map(),exact=new Set();
  for(let tick=0;tick<200;tick++,now+=4000){
    const job=poll.next(repos,r=>[rows[repos.findIndex(x=>x.slug===r)]]);
    if (!job)continue;
    if(job.number) exact.add(job.number);
    else {
      const prev=last.get(job.repo.slug)??start;
      // Every other tick is reserved once due, even with all repos active.
      assert.ok(now-prev<=120000+repos.length*8000);
      last.set(job.repo.slug,now);
    }
  }
  assert.equal(last.size,repos.length);
  for (const at of last.values()) assert.ok(now-at<=120000+repos.length*8000);
  assert.equal(exact.size,repos.length);
});

test('a visible selection expires, a head change gets priority, repeated identical observations expire',()=>{
  let now=start;
  const poll=new GithubPoll(()=>now);
  let row=card(10);
  const next=()=>poll.next([repo],()=>[row]);
  assert.equal(next().repo,repo);
  now+=20000;
  assert.equal(next(),null);
  poll.focus(slug.toUpperCase(),10);
  assert.equal(next().number,10);
  now+=36000;
  assert.equal(next(),null);
  poll.observe(slug,[row],[{...row,headSha:'def'}]);
  row={...row,headSha:'def'};
  assert.equal(next().number,10);
  now+=20000;
  assert.equal(next().number,10);
  now+=44000;
  poll.observe(slug,[row],[{...row,checkedAt:new Date(now).toISOString()}]);
  assert.equal(next().number,undefined);
  now+=35000;
  assert.equal(next(),null);
});

test('GraphQL backoff allows REST discovery and an expired retry can run after sleep',()=>{
  let now=start;
  const poll=new GithubPoll(()=>now);
  const budget=new GitHubBudget({now:()=>now});
  const row=card(1,{ci:'running',retryAt:new Date(start+60000).toISOString()});
  const next=()=>poll.next([repo],()=>[row],{canReadDetails:budget.pollAt(true)<=now});
  next();
  now+=30000;
  assert.equal(next(),null);
  budget.observe(true,{'retry-after':'120'});
  now+=90000;
  assert.equal(next().number,undefined);
  assert.equal(next(),null);
  now+=3600000;
  assert.equal(next().repo,repo);
  now+=4000;
  assert.equal(next().number,1);
});

test('visible widget cards expire and never schedule unknown PRs or arbitrary repos',()=>{
  let now=start;
  const poll=new GithubPoll(()=>now);
  const cards=new Map([[slug,[card(42),card(43)]]]);
  const next=()=>poll.next([repo],name=>cards.get(name));
  next();
  poll.widgetFocus('other/repo#1,OWNER/project-0#43,owner/project-0#88',cards);
  assert.equal(poll.visible.size,1);
  now+=20000;
  assert.equal(next().number,43);
  now+=20000;
  assert.equal(next(),null);
});

test('one batch shares one commit status across CI and CR, including during a GraphQL pause',async()=>{
  const {readFileSync}=await import('node:fs');
  const {runInNewContext}=await import('node:vm');
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const section=(from,to)=>source.slice(source.indexOf(from),source.indexOf(to,source.indexOf(from)));
  const reads=[], evidence=[];
  const status={context:'build',state:'PENDING'};
  const context={
    ghApi:async ([,path])=>{
      reads.push(path);
      if(path.includes('pulls?')) return {ok:true,data:[{number:1,head:{sha:'abc'}}]};
      return {ok:true,data:path.endsWith('/status')?{statuses:[status]}:[]};
    },
    githubBudget:{pollAt:()=>Infinity,until:()=>Date.now()+60000},
    openPrCounts:new Map(),ciStateBySlug:new Map(),crBySlug:new Map(),prsBySlug:new Map(),liveSlugs:new Set(),
    classifyCiFromRest:data=>{evidence.push(data.statuses[0]);return 'running';},
    classifyCrFromRest:data=>{evidence.push(data.statuses[0]);return {state:'pending',prNumber:1};},
    prPreviews:{updatePreviewFromComments(){},updateSoakFromComments(){}},
    crAutofix:{overlayAutofix:cr=>cr},mergeCrStates:([cr])=>cr,
    buildPrsList:()=>[{number:1,headSha:'abc',cr:{state:'pending'}}],partialCard:row=>row,
    aggregateCi:()=> 'running'
  };
  const run=runInNewContext(section('async function enrichCrViaRest','function updateThreadCounts')+
    section('async function refreshOneRepoInsights','function preferCrState')+'\nrefreshOneRepoInsights',context);
  const result=await run({slug:'o/r',owner:'o',name:'r'},new Map());
  assert.ok(result.ok);
  assert.equal(reads.length,7);
  assert.equal(reads.filter(path=>path.endsWith('/status')).length,1);
  assert.equal(evidence[0],status);
  assert.equal(evidence[1],status);
});
