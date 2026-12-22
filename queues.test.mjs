import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Queues,update} from './queues.mjs';

const slug='org/a', keys=['org/a#2','org/a#1'], reversed=[...keys].reverse();
const proposal={slug,action:'suggest',version:1,keys:reversed,reason:'Dependency'};
const state={version:1,keys};
test('suggestions require a reason and an exact permutation, then await review',()=>{
  for(const bad of [{keys:['org/b#1',keys[0]]},{keys:[keys[0]]},{keys:[keys[0],keys[0]]},{reason:' '}])
    assert.throws(()=>update(state,{...proposal,...bad}));
  const pending=update(state,proposal);
  assert.deepEqual(pending.keys,keys);
  const applied=update(pending,{slug,version:2,action:'apply'});
  assert.deepEqual(applied.keys,reversed);
  assert.deepEqual(update(applied,{slug,version:3,action:'undo'}).keys,keys);
  const dismissed=update(pending,{slug,version:2,action:'dismiss'});
  assert.throws(()=>update(dismissed,{...proposal,version:3}));
  const edited=update(pending,{slug,version:2,action:'edit',keys:[keys[0]]});
  assert.equal(edited.proposal,undefined);
  assert.throws(()=>update(edited,{slug,version:2,action:'apply'}),{status:409});
});
test('legacy order imports once per repo, persists and restricts reads to matching chats',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'queues-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'orders.json');
  const projects=['a','b','c'].map(id=>({id,repo:'org/'+id}));
  const issues={parseRepo:slug=>({slug}),cache:new Map(),read:async ps=>ps.map(({id,repo})=>({id,slug:repo,issues:[]}))};
  const chats={rows:['a','b'].map(projectId=>({provider:'codex',projectId,id:'thread'})),discovered:new Map()};
  const run=b=>new Queues(file).run(b,projects,issues,chats);
  const legacy=[keys[0],'org/b#9',keys[1]];
  assert.deepEqual((await run({action:'dashboard',legacy}))[slug].keys,keys);
  await run({action:'edit',slug,keys:[],version:1});
  assert.deepEqual((await run({action:'dashboard',legacy}))[slug].keys,[]);
  assert.deepEqual((await run({action:'read',chatId:'thread'})).queues.map(q=>q.id),['a','b']);
  await assert.rejects(run({action:'read',chatId:'missing'}));
  await assert.rejects(run({action:'read',projectIds:[]}));
  await assert.rejects(run({action:'edit',slug,keys:['org/a#999'],version:2}));
});

test('undo and redo restore order and review state, reject stale edits and never nest history',()=>{
  const pending=update(state,proposal);
  for(const action of ['apply','dismiss','edit']) {
    const changed=update(pending,{slug,version:2,action,keys:[]});
    const undone=update(changed,{slug,version:3,action:'undo'});
    assert.deepEqual(undone.keys,keys);
    assert.deepEqual(undone.proposal,pending.proposal);
    const restored=update(undone,{slug,version:4,action:'redo'});
    assert.deepEqual(restored,{...changed,version:5});
    assert.throws(()=>update(restored,{slug,version:4,action:'redo'}),{status:409});
    const replacement=update(undone,{slug,version:4,action:'edit',keys:reversed});
    assert.throws(()=>update(replacement,{slug,version:5,action:'redo'}));
  }
});

test('both views share persisted cleanup and stale cards cannot reintroduce completed issues',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'completion-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'orders.json');
  const store=new Queues(file);
  const projects=[{id:'a',repo:slug}];
  const issues={parseRepo:slug=>({slug}),read:async()=>[{id:'a',slug,issues:[]}]};
  store.save({[slug]:update(state,proposal)});
  issues.completed=async()=>[keys[0]];
  const {queues}=await store.run({action:'read',projectIds:['a']},projects,issues);
  assert.deepEqual(queues[0].keys,[keys[1]]);
  assert.equal(queues[0].proposal,undefined);
  assert.deepEqual(new Queues(file).get(slug),{version:3,keys:[keys[1]]});
  await assert.rejects(store.run({action:'apply',version:2,slug},projects,issues),{status:409});
  issues.completed=async()=>[keys[1]];
  const dashboard=await store.run({action:'dashboard',legacy:keys},projects,issues);
  assert.deepEqual(dashboard[slug],{version:4,keys:[]});
  assert.deepEqual((await store.run({action:'dashboard',legacy:keys},projects,issues))[slug].keys,[]);
});

test('a concurrent manual edit wins over an in-flight completion check',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'race-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const store=new Queues(path.join(dir,'orders.json'));
  store.save({[slug]:state});
  await store.reconcile([slug],{completed:async()=>{
    store.save({[slug]:{version:2,keys:reversed}});
    return keys;
  }});
  assert.deepEqual(store.get(slug),{version:2,keys:reversed});
});
