import test from 'node:test';
import assert from 'node:assert/strict';
import {PrCardLookup} from './pr-card-lookup.mjs';
import {Queues} from './queues.mjs';
const projects=[{id:'app',repo:'https://github.com/example/app'}];
test('a visible miss returns immediately, coalesces and throttles failed lookups',async()=>{
 let count=0,release;
 const lookup=new PrCardLookup({fetchPull:()=>{count++;return new Promise(resolve=>release=resolve);}});
 const peek=visible=>lookup.peek('example/app',2,projects,visible);
 assert.equal(peek(false),undefined);assert.equal(count,0);
 for(let i=0;i<10;i++)assert.equal(peek(true),undefined);
 assert.equal(count,1);release(null);
 await new Promise(resolve=>setImmediate(resolve));
 peek(true);assert.equal(count,1);
 assert.throws(()=>lookup.peek('other/repo',2,projects,true));
});
test('scoped snapshot returns without a slow issues read',async()=>{
 const issues={parseRepo:()=>({slug:'example/app'}),snapshot:()=>[{slug:'example/app',id:'app',issues:[]}],
   read:()=>new Promise(()=>{})};
 const result=await new Queues('/nonexistent/queues.json').run({projectIds:['app'],action:'read'},projects,issues,null,true);
 assert.equal(result.queues[0].id,'app');
});
test('joined sweeps satisfy visible misses and reopen supersedes cached closure',async()=>{
 let listed=null,reads=0;
 const lookup=new PrCardLookup({snapshot:()=>listed,fetchPull:async()=>{reads++;}});
 const peek=()=>lookup.peek('example/app',2,projects,true);
 const sweep=lookup.sweep('example/app',async()=>{
   listed={state:'open',number:2,checkedAt:new Date().toISOString()};
   return {ok:true,enriched:true};
 });
 assert.equal(peek(),undefined);
 await sweep;
 assert.equal(peek().pr,listed);
 lookup.cache.set('example/app#2',{at:Date.now(),value:{pr:{state:'closed',number:2}}});
 await lookup.sweep('example/app',async()=>({ok:true}));
 assert.equal(lookup.peek('example/app',2,projects).pr,listed);
 assert.equal(lookup.cache.size,0);
 assert.equal(reads,0);
});
test('different pending scope does not suppress or duplicate title warmup',async()=>{
 let count=0,release;
 const pending=new Promise(resolve=>release=resolve);
 const issues={pending,parseRepo:()=>({slug:'example/app'}),snapshot:()=>[],
   read:async()=>{count++; await pending;return [];}};
 const queues=new Queues('/nonexistent/queues.json');
 for(let i=0;i<3;i++)await queues.run({projectIds:['app'],action:'read'},projects,issues,null,true);
 assert.equal(count,1);release();
});
