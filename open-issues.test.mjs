import test from 'node:test';
import assert from 'node:assert/strict';
import {OpenIssues} from './open-issues.mjs';
import {currentProject, editQueue, moveRelative, filtersFor, issueLists, move, readQueue} from './public/up-next.js';

const project = (repo, id=repo) => ({id,repo,name:'Project '+id});
const parseRepo = slug => slug ? {slug} : null;
const node = number => ({
  number, title:'Issue '+number, updatedAt:'2026-10-01T12:00:00Z',
  labels:{nodes:[{name:'Backlog'}],pageInfo:{hasNextPage:false}}, assignees:{nodes:[{login:'author'}]},
  body:'never forward', url:'https://example.org/invalid'
});
const page = (nodes, cursor=null) => ({issues:{nodes,pageInfo:{hasNextPage:!!cursor,endCursor:cursor}}});
const ok = data => ({ok:true,data:{viewer:{login:'author'},...data}});

test('fetch only unique registered repositories, with bounded batches and minimal fields',async()=>{
  const calls = [];
  const store = new OpenIssues({parseRepo,gh:async args=>{
    calls.push(args);
    return ok(Object.fromEntries(Array.from({length:6},(_,i)=>['r'+i,page([node(3)])])));
  }});
  const projects = [project(null),project('A/One'),project('a/one','alias')];
  await store.read([]);
  assert.equal(calls.length,0);
  const repos = await store.read([...projects,...Array.from({length:6},(_,i)=>project('a/r'+i))]);
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0].slice(0,3),['api','graphql','-f']);
  assert.match(calls[0][3],/issues\(states:\[OPEN\]/);
  assert.doesNotMatch(calls[0][3],/pullRequests|mutation|body|alias/);
  assert.equal(repos.length,7);
  assert.equal(repos[0].id,'A/One');
  assert.equal(repos[0].slug,'a/one');
  assert.deepEqual(repos[0].issues,[{number:3,title:'Issue 3',updatedAt:node(3).updatedAt,mine:true,labels:['Backlog']}]);
  assert.deepEqual(await store.read([]),[]);
});

test('visits reuse cached pages, concurrent refreshes share one load and expiry reconciles closures',async()=>{
  let time=500, calls=0;
  const projects = [project('a/repo')];
  const store = new OpenIssues({parseRepo,now:()=>time,gh:async args=>{
    calls++;
    if (time>30_500) return ok({r0:page([])});
    return ok({r0:args[3].includes('after:"next"') ? page([node(2),node(1)]) : page([node(3),node(2)],'next')});
  }});
  const first = await store.read(projects);
  assert.deepEqual(first[0].issues.map(i=>i.number),[3,2,1]);
  assert.deepEqual(first,await store.read(projects));
  assert.equal(calls,2);
  await store.read(projects,true);
  assert.equal(calls,2);
  time+=30_000;
  await Promise.all([store.read(projects,true),store.read(projects,true),store.read(projects)]);
  assert.equal(calls,4);
  time+=300_000;
  assert.deepEqual((await store.read(projects))[0].issues,[]);
  assert.equal(calls,5);
});

test('a failed page preserves prior data, partial GraphQL errors stay scoped, rate limits stop further calls',async()=>{
  let response=ok({r0:page([node(8)]),r1:page([])});
  let calls=0;
  let now=0;
  const store = new OpenIssues({parseRepo,now:()=>now,gh:async()=>{calls++;return response;}});
  const projects = [project('a/repo'),project('b/repo')];
  await store.read(projects);
  response={...ok({r0:null,r1:page([node(1)])}),errors:[{path:['r0'],message:'PRIVATE'}]};
  now+=30_000;
  const partial=await store.read(projects,true);
  assert.equal(partial[0].problem,'unavailable');
  assert.deepEqual(partial[0].issues.map(i=>i.number),[8]);
  assert.equal(partial[1].problem,null);
  assert.equal(partial[1].issues.length,1);
  assert.doesNotMatch(JSON.stringify(partial),/PRIVATE/);
  response=ok({r0:page([node(9)],'stuck')});
  now+=30_000;
  const failed=await store.read(projects,true);
  assert.equal(failed[0].problem,'unavailable');
  assert.equal(failed[0].issues[0].number,8);
  const before=calls;
  response={ok:false,rateLimited:true};
  now+=30_000;
  const limited=await store.read([...projects,...Array.from({length:10},(_,i)=>project('c/'+i))],true);
  assert.equal(calls,before+1);
  assert.ok(limited.every(r=>r.problem==='rate-limit'));
  assert.equal(limited[0].issues[0].number,8);
});

test('a capped list never treats unseen queued issues as closed',async()=>{
  let count=0;
  const store = new OpenIssues({parseRepo,gh:async()=>ok({r0:page([node(++count)],String(count))})});
  const repos=await store.read([project('a/repo')]);
  assert.equal(count,10);
  assert.equal(repos[0].problem,'limit');
  assert.equal(issueLists(repos,['a/repo#11']).queue[0].title,'Issue unavailable');
});

test('queue identity includes repository, manual order survives filters, refresh and missing projects',()=>{
  const keys = readQueue(JSON.stringify(['a/one#2','a/one#2','b/two#2',null,'x/..#1','invalid','b/three#7']));
  assert.deepEqual(keys,['a/one#2','b/two#2','b/three#7']);
  assert.deepEqual(readQueue('{'),[]);
  const reordered=move(keys,'b/three#7',0);
  assert.deepEqual(move(reordered,'b/three#7',2),keys);
  const repos=[
    {slug:'a/one',name:'Alpha',issues:[{...node(1),labels:['BackLog'],mine:true},{...node(2),labels:[]}]},
    {slug:'b/two',name:'Beta',issues:[{...node(3),labels:[],mine:false}]}
  ];
  const {queue,available}=issueLists(repos,reordered,{filter:'mine'});
  assert.deepEqual(queue.map(i=>i.key),reordered);
  assert.deepEqual(queue.map(i=>i.title),['Issue unavailable','Issue 2','No longer listed as open']);
  assert.deepEqual(available.map(i=>i.key),['a/one#1']);
  assert.deepEqual(filtersFor(repos),[['','All open'],['mine','Assigned to me (1)'],['label:backlog','BackLog']]);
  assert.deepEqual(issueLists(repos,keys,{filter:'label:backlog'}).available,available);
  assert.deepEqual(issueLists(repos,keys,{project:'a/one',search:' ALPHA '}).available,available);
  assert.equal(issueLists(repos,keys,{search:'#3'}).available[0].key,'b/two#3');
});

test('complete label pages before publishing searchable issues, even on a later issue page',async()=>{
  const first=node(7);
  first.labels.nodes=Array.from({length:20},(_,i)=>({name:'topic-'+i}));
  first.labels.pageInfo={hasNextPage:true,endCursor:'label-20'};
  const calls=[];
  const replies=[page([node(6)],'issue-6'),page([first]),
    {issue:{labels:{nodes:[{name:'Later'}],pageInfo:{hasNextPage:false}}}}];
  const store=new OpenIssues({parseRepo,gh:async args=>{
    calls.push(args[3]);
    return ok({r0:replies.shift()});
  }});
  const repos=await store.read([project('a/project')]);
  assert.match(calls[2],/issue\(number:7\).*labels\(first:100,after:"label-20"/s);
  assert.equal(repos[0].problem,null);
  assert.equal(repos[0].issues[1].labels.length,21);
  assert.ok(filtersFor(repos).some(([id])=>id==='label:later'));
  assert.equal(issueLists(repos,[],{filter:'label:later'}).available[0].number,7);
});

test('reject incomplete label pages and yield to the PR budget between batches',async()=>{
  let calls=0,paused=false,now=0;
  const first=node(3);
  first.labels.pageInfo={hasNextPage:true,endCursor:'more'};
  const store=new OpenIssues({parseRepo,now:()=>now,paused:()=>paused,gh:async()=>{
    calls++;
    if (calls===1) paused=true;
    return ok({r0:page([first])});
  }});
  const projects=[project('a/repo')];
  assert.equal((await store.read(projects))[0].problem,'paused');
  paused=false;
  await store.read(projects,true);
  assert.equal(calls,1);
  now+=30_000;
  const [repo]=await store.read(projects,true);
  assert.equal(repo.problem,'unavailable');
  assert.deepEqual(repo.issues,[]);
});

test('discard inaccessible, expired and wrong-account metadata, retaining unrelated results',async()=>{
  let now=0;
  const projects=[project('a/repo'),project('b/repo')];
  const both=ok({r0:page([node(1)]),r1:page([node(2)])});
  for (const result of [{ok:false,accessDenied:true}, {...both,data:{...both.data,viewer:{login:'other'}}},
    {...both,errors:[{type:'NOT_FOUND',path:['r0']}]}, {ok:false}]) {
    const replies=[both,result];
    const store=new OpenIssues({parseRepo,now:()=>now,gh:async()=>replies.shift()});
    await store.read(projects);
    now+=(!result.ok && !result.accessDenied) ? 900_000 : 30_000;
    const [a,b]=await store.read(projects,true);
    assert.deepEqual(a.issues,[]);
    assert.equal(a.checkedAt,null);
    assert.equal(b.issues.length,result.errors ? 1 : 0);
  }
});

test('routing requires both the project id and the current repository',()=>{
  const repo={id:'demo',slug:'org/first'};
  assert.equal(currentProject([{id:'demo',repoSlug:'org/second'}],repo),undefined);
  assert.equal(currentProject([{id:'second',repoSlug:'org/first'}],repo),undefined);
  assert.equal(currentProject([{id:'demo',repoSlug:'org/first'}],repo).id,'demo');
});

test('concurrent tabs apply edits under the same lock to the latest stored queue',async()=>{
  const a='a/b#1', b='a/b#2', c='a/b#3', d='a/b#4';
  let raw=JSON.stringify([a,b,c]),pending=Promise.resolve();
  const storage={getItem:()=>raw,setItem:(_,value)=>{raw=value;}};
  const locks={request:(key,fn)=>{assert.equal(key,'dev-dashboard-up-next-v1'); return pending=pending.then(fn);}};
  await Promise.all([
    editQueue(locks,storage,list=>[...list,d]),
    editQueue(locks,storage,list=>list.filter(k=>k!==b)),
    editQueue(locks,storage,list=>moveRelative(list,c,a,false)),
    editQueue(locks,storage,list=>moveRelative(list,b,c,true))
  ]);
  assert.deepEqual(readQueue(raw),[c,a,d]);
});

test('only confirmed completions in this repository disappear, with one check per snapshot',async()=>{
  const calls=[];
  const completed={number:2,state:'CLOSED',stateReason:'COMPLETED',repository:{nameWithOwner:'A/Repo'}};
  const store=new OpenIssues({parseRepo,gh:async args=>{
    calls.push(args[3]);
    if(calls.length===1)return ok({r0:page([node(1)])});
    return ok({repository:{
      i0:completed,
      i1:{...completed,number:3,stateReason:'NOT_PLANNED'},
      i2:{...completed,number:4,state:'OPEN'},
      i3:{...completed,number:5,repository:{nameWithOwner:'b/repo'}},
      i4:completed,i5:null
    }});
  }});
  await store.read([project('a/repo')]);
  assert.deepEqual(await store.completed('a/repo',['a/repo#1']),[]);
  const check=()=>store.completed('a/repo',Array.from({length:7},(_,i)=>'a/repo#'+(i+1)));
  assert.deepEqual(await Promise.all([check(),check()]),[['a/repo#2'],['a/repo#2']]);
  assert.equal(calls.length,2);
  assert.match(calls[1],/i0:issue\(number:2\)/);
  assert.doesNotMatch(calls[1],/number:1\)|mutation/);
});

test('failed, stale, incomplete and identity-changing reads retain the queue',async()=>{
  const data=ok({repository:{i0:{number:2,state:'CLOSED',stateReason:'COMPLETED',repository:{nameWithOwner:'a/repo'}}}});
  for(const response of [{...data,ok:false},{...data,rateLimited:true},{...data,errors:[{}]},
    {...data,accessDenied:true},{...data,data:{...data.data,viewer:{login:'other'}}},null]){
    const store=new OpenIssues({parseRepo,gh:async args=>{
      if(args[3].includes('states:[OPEN]'))return ok({r0:page([])});
      if(!response)throw Error('offline');
      return response;
    }});
    await store.read([project('a/repo')]);
    assert.deepEqual(await store.completed('a/repo',['a/repo#2']),[]);
  }
  let count=0;
  const store=new OpenIssues({parseRepo,gh:async()=>{count++;return ok({r0:page([])});}});
  await store.read([project('a/repo')]);
  for(const problem of ['paused','limit','rate-limit','denied','unavailable']){
    store.cache.get('a/repo').problem=problem;
    assert.deepEqual(await store.completed('a/repo',['a/repo#2']),[]);
  }
  Object.assign(store.cache.get('a/repo'),{problem:null,expires:0});
  assert.deepEqual(await store.completed('a/repo',['a/repo#2']),[]);
  assert.equal(count,1);
});

test('large missing sets rotate across fresh snapshots without repeated polling',async()=>{
  const checks=[];
  let time=0;
  const store=new OpenIssues({parseRepo,now:()=>time,gh:async args=>{
    if(args[3].includes('states:[OPEN]'))return ok({r0:page([])});
    checks.push(args[3]);
    return ok({repository:{}});
  }});
  const keys=Array.from({length:41},(_,i)=>'a/repo#'+(i+1));
  for(let i=0;i<2;i++){
    await store.read([project('a/repo')]);
    await store.completed('a/repo',keys);
    await store.completed('a/repo',keys);
    time+=300000;
  }
  assert.equal(checks.length,2);
  assert.equal(checks[0].match(/:issue\(/g).length,40);
  assert.match(checks[1],/i0:issue\(number:41\)/);
});
