import {test} from 'node:test';
import assert from 'node:assert/strict';
import {PrCardLookup, completeThreads, readGraphPr, verifiedDetails} from './pr-card-lookup.mjs';
import fs from 'node:fs';
import vm from 'node:vm';
import './public/pr-card-shared.js';
const projects=[{id:'p',repo:'https://github.com/owner/repo'}];
test('exact PR lookup distinguishes merged/closed, coalesces reads and expires cached state',async()=>{
 let now=1000,calls=0,merged=false;
 const lookup=new PrCardLookup({now:()=>now,ttl:30,fetchPull:async(repo,number)=>{calls++;return {number,html_url:`https://github.com/${repo}/pull/${number}`,title:'Actual title',state:'closed',merged_at:merged?'2026-10-19T14:00:00Z':null};}});
 const results=await Promise.all([lookup.get('owner/repo',114,projects),lookup.get('owner/repo',114,projects)]);
 assert.equal(calls,1);assert.equal(results[0].pr.state,'closed');
 merged=true;now+=31;assert.equal((await lookup.get('owner/repo',114,projects)).pr.state,'merged');assert.equal(calls,2);
 await assert.rejects(lookup.get('other/repo',114,projects),/not registered/);assert.equal(calls,2);
});
test('lookup rejects mismatched identities and does not cache failures',async()=>{
 let calls=0;const lookup=new PrCardLookup({fetchPull:async()=>{calls++;return {number:115,html_url:'https://github.com/owner/repo/pull/115'};}});
 for(let i=0;i<2;i++)await assert.rejects(lookup.get('owner/repo',114,projects),/different PR/);
 assert.equal(calls,2);
});
test('dashboard and widget share human-review gating and terminal display rules',()=>{
 const ui=globalThis.DashboardPrUI;
 const pr={mergeBlock:'review',ci:'passing',cr:{state:'clear'}};
 assert.equal(ui.prPresentation(pr).mergeBlock.label,'Needs your review');
 assert.equal(ui.prPresentation({...pr,ci:'running'}).mergeBlock,null);
 assert.equal(ui.prPresentation({...pr,ci:'running'},{quietCi:true}).mergeBlock.kind,'review');
 assert.equal(ui.prPresentation({...pr,state:'merged'}).mergeBlock,null);
 assert.equal(ui.prPresentation({...pr,state:'merged'}).lifecycle,'Merged');
 assert.equal(ui.prPresentation({...pr,state:'closed'}).lifecycle,'Closed');
});

const fresh = {fresh:true};
const raw = {number:42, html_url:'https://github.com/owner/repo/pull/42',state:'open',head:{sha:'abc'}};
const thread = (id, isResolved, login='coderabbitai') => ({
  id:String(id),isResolved,comments:{nodes:[{author:{login}}]}
});
function graph(nodes, totalCount=nodes.length, cursor=null) {
  return {
    number:42,state:'OPEN',headRefOid:'abc',
    reviews:{nodes:[]},comments:{nodes:[]},earlyComments:{nodes:[]},
    reviewThreads:{nodes,totalCount,pageInfo:{hasNextPage:!!cursor,endCursor:cursor}},
    commits:{nodes:[{commit:{oid:'abc',checkSuites:{nodes:[],pageInfo:{hasNextPage:false}},
      status:{contexts:[{context:'build',state:'SUCCESS'}]}}}]}
  };
}
test('older open PR paginates by exact identity, counting only unresolved threads across pages',async()=>{
  const first=graph(Array.from({length:50},(_,i)=>thread(i,true)),52,'next');
  const pr=await completeThreads(first,async cursor=>(await readGraphPr(async args=>{
    assert.ok(args.includes('cursor=next') && args.includes('number=42'));
    return {ok:true,data:{repository:{nameWithOwner:'owner/repo',
      pullRequest:graph([thread(50,false),thread(51,false,'human')],52)}}};
  },'owner/repo',42,cursor)).pullRequest);
  assert.equal(pr.reviewThreads.nodes.length,52);
  const classify=p=>verifiedDetails(p,a=>a==='coderabbitai');
  assert.deepEqual(classify(pr),{ci:'passing',unresolvedThreads:2,unresolvedCrThreads:1,partialReason:null});
  assert.equal(classify(await completeThreads(graph([]))).unresolvedThreads,0);
  pr.commits.nodes[0].commit.checkSuites.pageInfo.hasNextPage=true;
  assert.equal(classify(pr).ci,null);
  assert.equal(classify(pr).partialReason,'Incomplete CI checks');
});
test('missing threads, repeated ids and a new head during pagination cannot establish a zero',async()=>{
  const first=graph([thread(1,true)],2,'next');
  for (const last of [graph([],2), graph([thread(1,true)],2), {...graph([thread(2,true)],2),headRefOid:'def'}]) {
    await assert.rejects(completeThreads(first,async()=>last),/changed|Incomplete/);
  }
  await assert.rejects(completeThreads(graph([thread(1,null)])),/Incomplete/);
  await assert.rejects(completeThreads({}),/Incomplete/);
  await assert.rejects(readGraphPr(async()=>({ok:true,data:{repository:{
    nameWithOwner:'elsewhere/repo',pullRequest:graph([])}}}),'owner/repo',42),/Incomplete/);
});
test('manual refresh bypasses the TTL, shares work across clients, and publishes a merge immediately',async()=>{
  let calls=0, details=0, merged=false;
  const published=[];
  const lookup=new PrCardLookup({
    fetchPull:async()=>{calls++;return merged ? {...raw,state:'closed',merged:true} : raw;},
    fetchDetails:async()=>{details++;return {ci:'passing',cr:{state:'clear'},unresolvedThreads:0};},
    publish:(slug,card)=>published.push(card)
  });
  const get=options=>lookup.get('Owner/Repo',42,projects,options);
  assert.equal((await get()).pr.unresolvedThreads,0);
  merged=true;
  assert.equal((await get()).pr.state,'open');
  const [a,b]=await Promise.all([get(fresh),lookup.get('owner/repo',42,projects,fresh)]);
  assert.equal(a.pr.state,'merged');
  assert.equal(b.pr,published.at(-1));
  assert.equal((await get()).pr.state,'merged');
  assert.deepEqual([calls,details,published.length],[2,1,2]);
});
test('throttling preserves age and evidence, supports retry and never reuses another head’s counts',async()=>{
  let now=100000, calls=0, sha='abc', mode='ok';
  const lookup=new PrCardLookup({now:()=>now,
    fetchPull:async()=>{
      calls++;
      if(mode==='offline')throw Error('GitHub unavailable');
      return {...raw,head:{sha}};
    },
    fetchDetails:async()=>{
      if(mode==='limited')throw Object.assign(Error('GitHub rate limit'),{retryAt:new Date(now+90000).toISOString()});
      return {ci:'passing',cr:{state:'actionable',actionable:2},unresolvedThreads:2,unresolvedCrThreads:2};
    }
  });
  const get=async()=> (await lookup.get('owner/repo',42,projects,fresh)).pr;
  const initial=await get();
  mode='limited';now+=60000;
  const partial=await get();
  assert.equal(partial.checkedAt,initial.checkedAt);
  assert.equal(partial.unresolvedCrThreads,2);
  assert.equal(partial.ci,'passing');
  const ui=globalThis.DashboardPrUI.freshness(partial,now);
  assert.match(ui.label,/Partial · 1m ago · Retry at/);
  assert.equal(ui.retry,true);
  await get();assert.equal(calls,2);
  now+=90001;mode='offline';
  const stale=await get();
  assert.equal(stale.staleReason,'GitHub unavailable');
  assert.equal(stale.checkedAt,initial.checkedAt);
  mode='limited';sha='def';
  const changed=await get();
  assert.equal(changed.checkedAt,null);
  assert.equal(changed.unresolvedThreads,null);
  assert.equal(changed.cr.state,'pending');
  now+=90001;mode='ok';
  assert.equal((await get()).checkedAt,new Date(now).toISOString());
});

test('dashboard button checks just its PR once and does not open the card',async()=>{
  const html=fs.readFileSync(new URL('./public/index.html',import.meta.url),'utf8');
  const start=html.indexOf('const refreshingPrs =');
  const end=html.indexOf('function panelPrsHtml',start);
  assert.ok(start>0 && end>start);
  let reads=0, renders=0, stopped=0;
  const ctx=vm.createContext({
    URL,URLSearchParams,DashboardPrUI:globalThis.DashboardPrUI,escapeHtml:s=>s,
    fetch:async url=>{
      const params=new URL(url,'http://localhost').searchParams;
      assert.deepEqual(Object.fromEntries(params),{repository:'owner/repo',number:'42',fresh:'1'});
      reads++;
      return {ok:true,json:async()=>({pr:{state:'open',number:42}})};
    },
    fetchStatus:async()=>{renders++;},
    showToast:msg=>assert.fail(msg)
  });
  vm.runInContext(html.slice(start,end),ctx);
  const button={dataset:{url:raw.html_url},textContent:'Just now · Refresh',isConnected:true};
  const click=()=>ctx.refreshPr({currentTarget:button,stopPropagation(){stopped++;}});
  const first=click();
  assert.match(ctx.prRefreshButton({url:raw.html_url}),/disabled.*Refreshing/);
  await Promise.all([first,click()]);
  assert.deepEqual([reads,renders,stopped,button.disabled],[1,1,2,false]);
});

test('a failed in-flight request cannot roll the list back to an earlier commit',async()=>{
  let row={number:42,headSha:'abc'};
  let rejectRead;
  const lookup=new PrCardLookup({
    snapshot:()=>row, publish:card=>assert.fail('Must preserve the newer result'),
    fetchPull:()=>new Promise((_,reject)=>{rejectRead=reject;})
  });
  const pending=lookup.get('owner/repo',42,projects,fresh);
  row={...row,headSha:'def',unresolvedThreads:0};
  rejectRead(Error('GitHub unavailable'));
  assert.equal((await pending).pr,row);
});

test('joined dashboard and widget refreshes reuse a complete sweep but retry partial evidence',async()=>{
  let row={number:42,headSha:'abc'}, reads=0;
  const lookup=new PrCardLookup({snapshot:()=>row,fetchPull:async()=>{reads++;return raw;},
    fetchDetails:async()=>({ci:'passing'})});
  const refresh=()=>lookup.get('owner/repo',42,projects,fresh);
  for (const partial of [false,true]) {
    const batch=lookup.sweep('Owner/Repo',async()=>{
      row={...row,checkedAt:new Date().toISOString(),partialReason:partial?'Incomplete':null};
      return {ok:true,enriched:true};
    });
    const [a,b]=await Promise.all([refresh(),refresh(),batch]);
    assert.equal(a.pr,b.pr);
    assert.equal(reads,partial?1:0);
  }
});

test('two concurrent head versions never share results or overwrite a newer commit',async()=>{
  let row={number:42,headSha:'abc'};
  const pending=[];
  const lookup=new PrCardLookup({snapshot:()=>row,fetchPull:()=>new Promise(resolve=>pending.push(resolve)),
    fetchDetails:async(_,base)=>({title:base.headSha}),publish:(_,pr)=>{row=pr;}});
  const read=()=>lookup.get('owner/repo',42,projects,fresh);
  const old=read();
  row={...row,headSha:'def'};
  const latest=read();
  assert.equal(pending.length,2);
  pending[1]({...raw,head:{sha:'def'}});
  assert.equal((await latest).pr.headSha,'def');
  pending[0](raw);
  assert.equal((await old).pr.headSha,'def');
  assert.equal(row.headSha,'def');
});

test('a pending exact read finishes before discovery, and a missing card invalidates the open TTL',async()=>{
  let resolvePull,reads=0,row={number:42,headSha:'abc'};
  const lookup=new PrCardLookup({
    snapshot:()=>row,publish:(_,card)=>{row=card;},
    fetchPull:async()=>++reads===1 ? new Promise(r=>{resolvePull=r;}) : {...raw,state:'closed',merged:true},
    fetchDetails:async()=>({ci:'passing'})
  });
  const get=()=>lookup.get('owner/repo',42,projects);
  const reading=get();
  const sweep=lookup.sweep('Owner/Repo',async joined=>{
    assert.equal(joined.get(42),row);
    assert.equal(row.ci,'passing');
    row=null;
    return {ok:true};
  });
  resolvePull(raw);
  await Promise.all([reading,sweep]);
  assert.equal((await get()).pr.state,'merged');
  assert.equal(reads,2);
});

test('surface the actual failing check and first unresolved bot location only',()=>{
  const pr=graph([
    {...thread(1,true),path:'resolved.js'},
    {...thread(2,false,'human'),path:'human.js'},
    {...thread(3,false),path:'src/test.ts',line:42}
  ]);
  pr.commits.nodes[0].commit.checkSuites.nodes=[
    {app:{name:'CodeRabbit'},checkRuns:{pageInfo:{hasNextPage:false},nodes:[{name:'Review',conclusion:'FAILURE'}]}},
    {app:{name:'Actions'},checkRuns:{pageInfo:{hasNextPage:false},nodes:[
      {name:'enable-automerge',conclusion:'FAILURE'},
      {name:'Chromium',conclusion:'FAILURE'},
      {name:'Firefox',conclusion:'TIMED_OUT'}]}}
  ];
  const result=verifiedDetails(pr,login=>login==='coderabbitai');
  assert.equal(result.checkSummary,'Chromium +1');
  assert.equal(result.reviewLocation,'src/test.ts:42');
  assert.equal(result.unresolvedCrThreads,1);
});
