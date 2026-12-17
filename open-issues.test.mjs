import test from 'node:test';
import assert from 'node:assert/strict';
import {OpenIssues} from './open-issues.mjs';
import {filtersFor, issueLists, move, readQueue} from './public/up-next.js';

const project = (repo, id=repo) => ({id,repo,name:'Project '+id});
const parseRepo = slug => slug ? {slug} : null;
const node = number => ({
  number, title:'Issue '+number, updatedAt:'2026-10-01T12:00:00Z',
  labels:{nodes:[{name:'Backlog'}]}, assignees:{nodes:[{login:'author'}]},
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
    if (time>500) return ok({r0:page([])});
    return ok({r0:args[3].includes('after:"next"') ? page([node(2),node(1)]) : page([node(3),node(2)],'next')});
  }});
  const first = await store.read(projects);
  assert.deepEqual(first[0].issues.map(i=>i.number),[3,2,1]);
  assert.deepEqual(first,await store.read(projects));
  assert.equal(calls,2);
  await Promise.all([store.read(projects,true),store.read(projects,true),store.read(projects)]);
  assert.equal(calls,4);
  time+=300_000;
  assert.deepEqual((await store.read(projects))[0].issues,[]);
  assert.equal(calls,5);
});

test('a failed page preserves prior data, partial GraphQL errors stay scoped, rate limits stop further calls',async()=>{
  let response=ok({r0:page([node(8)]),r1:page([])});
  let calls=0;
  const store = new OpenIssues({parseRepo,gh:async()=>{calls++;return response;}});
  const projects = [project('a/repo'),project('b/repo')];
  await store.read(projects);
  response={...ok({r0:null,r1:page([node(1)])}),errors:[{path:['r0'],message:'PRIVATE'}]};
  const partial=await store.read(projects,true);
  assert.equal(partial[0].problem,'unavailable');
  assert.deepEqual(partial[0].issues.map(i=>i.number),[8]);
  assert.equal(partial[1].problem,null);
  assert.equal(partial[1].issues.length,1);
  assert.doesNotMatch(JSON.stringify(partial),/PRIVATE/);
  response=ok({r0:page([node(9)],'stuck')});
  const failed=await store.read(projects,true);
  assert.equal(failed[0].problem,'unavailable');
  assert.equal(failed[0].issues[0].number,8);
  const before=calls;
  response={ok:false,rateLimited:true};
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
