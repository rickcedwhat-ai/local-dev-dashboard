import assert from 'node:assert/strict';
import test from 'node:test';
import {Readable} from 'node:stream';
import {localDashboardHandler} from './local-request.mjs';
import {projectEventWindow,serveProjectEvents} from './project-events.mjs';

const event={protocol:2,projectId:'realm-cyberswe',event:'trial.completed',entityId:'trial-04',status:'needs-review'};
function fixture(){
  let now=10_000;
  const seen=[];
  const projects=[{id:event.projectId},{id:'other'}];
  const deliver=projectEventWindow(()=>now);
  async function post(changes={},opts={}){
    const handle=localDashboardHandler(4000,(req,res)=>serveProjectEvents(req,res,projects,
      opts.publish || (hint=>seen.push(hint)),{protocol:opts.protocol??2,deliver}));
    const req=Object.assign(Readable.from(opts.chunks??[Buffer.from(JSON.stringify({...event,...changes}))]),{
      method:opts.method??'POST',url:'/api/project-events',socket:{remoteAddress:opts.address??'127.0.0.1'},
      headers:{host:'127.0.0.1:4000','content-type':'application/json',...opts.headers}
    });
    const res={
      writeHead(code,headers){this.code=code;this.headers=headers;},
      end(data){this.data=this.code===403?data:JSON.parse(data);}
    };
    await handle(req,res);
    return res;
  }
  return {post,seen,advance:ms=>{now+=ms;}};
}

test('local producers broadcast only the constrained change hint',async()=>{
  const {post,seen}=fixture();
  const res=await post({}, {headers:{'content-type':'application/json; charset=utf-8'}});
  assert.equal(res.code,200);
  assert.equal(res.headers['Cache-Control'],'no-store');
  assert.deepEqual(res.data,{published:true});
  assert.deepEqual(seen,[{kind:'project',projectId:'realm-cyberswe',event:'trial.completed',entityId:'trial-04',status:'needs-review'}]);
  for(const [event,status] of [['tests.completed','passed'],['deployment.completed','succeeded'],
    ['environment.changed','healthy'],['inbox.changed','updated'],['task.changed','waiting']]){
    assert.equal((await post({event,status})).data.published,true);
  }
});

test('loopback, origin, request format and size are enforced before broadcast',async()=>{
  const {post,seen}=fixture();
  for(const [options,status] of [
    [{address:'192.0.2.2'},403],[{headers:{origin:'https://other.invalid'}},403],
    [{headers:{host:'other.invalid:4000'}},403],[{headers:{'sec-fetch-site':'cross-site'}},403],
    [{method:'GET'},405],[{headers:{'content-type':'text/plain'}},415],
    [{headers:{'content-encoding':'gzip'}},415],[{headers:{'content-length':'2049'}},413],
    [{chunks:[Buffer.alloc(1024),Buffer.alloc(1025)]},413],
    [{chunks:[Buffer.from('{')]},400],[{chunks:[Buffer.from([0xff])]},400]
  ])assert.equal((await post({},options)).code,status);
  assert.equal(seen.length,0);
});

test('invalid or stale reports produce redacted responses and cannot publish',async()=>{
  const {post,seen}=fixture();
  for(const change of [
    {status:['failed']},{status:'healthy'},{event:'run.command'},{event:'trial.completed\n'},
    {kind:'pr'},{content:'private-test'},{entityId:'https://private-test.invalid'},
    {entityId:'../private-test'},{entityId:'a'.repeat(65)},{entityId:'ghp_private-test'},
    {entityId:''},{entityId:undefined},{entityId:{id:'trial-04'}},{projectId:'../private-test'}
  ]){
    const res=await post(change);
    assert.equal(res.code,400);
    assert.doesNotMatch(JSON.stringify(res.data),/private-test/);
  }
  assert.equal((await post({projectId:'missing'})).code,404);
  const stale=await post({},{protocol:3});
  assert.equal(stale.code,409);
  assert.deepEqual(stale.data,{stale:true,protocol:3,protocolUrl:'/api/agent-protocol'});
  assert.equal(seen.length,0);
});

test('deduplication preserves transitions, other projects, expiration and retries',async()=>{
  const {post,seen,advance}=fixture();
  const error=await post({}, {publish:()=>{throw Error('private-test');}});
  assert.equal(error.code,503);
  assert.doesNotMatch(JSON.stringify(error.data),/private-test/);
  assert.equal((await post()).data.published,true);
  advance(1999);
  assert.equal((await post()).data.published,false);
  assert.equal((await post({projectId:'other'})).data.published,true);
  advance(1);
  assert.equal((await post()).data.published,true);
  assert.equal((await post({status:'passed'})).data.published,true);
  assert.equal((await post()).data.published,true);
  assert.equal(seen.length,5);
});

test('rolling publication budget is isolated by project and expires',async()=>{
  const {post,seen,advance}=fixture();
  for(let i=0;i<30;i++)assert.equal((await post({entityId:'run-'+i})).data.published,true);
  assert.equal((await post({entityId:'run-0'})).data.published,false);
  advance(9999);
  const limited=await post();
  assert.equal(limited.code,429);
  assert.equal(limited.headers['Retry-After'],'10');
  assert.equal((await post({projectId:'other'})).data.published,true);
  advance(1);
  assert.equal((await post()).data.published,true);
  assert.equal(seen.length,32);
});

test('accepted project events reach SSE once with only validated metadata',async()=>{
  const {dashboardEvents}=await import('./dashboard-events.mjs');
  const {EventEmitter}=await import('node:events');
  const stream=dashboardEvents(),frames=[];
  const subscriber=Object.assign(new EventEmitter(),{
    writeHead(code){assert.equal(code,200);},
    write(frame){frames.push(frame);return true;}
  });
  stream.serve({method:'GET'},subscriber);
  const {post}=fixture();
  const publish=stream.publish;
  try{
    await post({note:'private'},{publish});
    await post({},{publish});
    await post({},{publish});
    assert.equal(frames.length,2);
    assert.equal(frames[1].split('\n')[0],'event: change');
    const {protocol,...expected}=event;
    assert.deepEqual(JSON.parse(frames[1].split('data: ')[1]),{kind:'project',...expected});
  }finally{subscriber.emit('close');}
});
