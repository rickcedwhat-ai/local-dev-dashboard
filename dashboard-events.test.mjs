import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {dashboardEvents,PrSnapshots} from './dashboard-events.mjs';
import {watchDashboard} from './public/dashboard-events.js';
import {Queues} from './queues.mjs';

class Response extends EventEmitter {
  frames=[];
  writeHead(code,headers){this.code=code;this.headers=headers;}
  write(frame){this.frames.push(frame);return !this.slow;}
  end(){this.emit('close');}
  destroy(){this.destroyed=true;this.end();}
}
test('SSE filters data, bounds clients, drops stalled writers and starts fresh',()=>{
  const stream=dashboardEvents({maxClients:2});
  function connect(method='GET'){
    const res=new Response();
    stream.serve({method},res);
    return res;
  }
  assert.equal(connect('POST').code,405);
  const a=connect(),b=connect();
  assert.equal(a.headers['Content-Type'],'text/event-stream');
  assert.equal(connect().code,503);
  a.slow=true;
  stream.publish({kind:'agent',projectId:'app',summary:'private',chatId:'private'});
  assert.equal(a.destroyed,true);
  assert.equal(b.frames[1],'event: change\ndata: {"kind":"agent","projectId":"app"}\n\n');
  b.end();
  stream.publish({kind:'queue'});
  assert.equal(b.frames.length,2);
  const c=connect();
  assert.equal(c.frames.length,1);
  c.end();
});
test('PR opening, closure and review changes notify, observation time alone does not',()=>{
  const pr={number:4,headSha:'a',checkedAt:'first',cr:{state:'reviewing'}};
  const events=[],rows=new PrSnapshots(slug=>events.push(slug));
  rows.set('o/r',[pr]);
  rows.set('o/r',[{...pr,checkedAt:'second'}]);
  assert.deepEqual(events,['o/r']);
  rows.set('o/r',[{...pr,cr:{state:'actionable'}}]);
  rows.set('o/r',[{...pr,cr:{state:'actionable'},unresolvedCrThreads:1}]);
  rows.set('o/r',[]);
  assert.equal(events.length,4);
  assert.deepEqual(rows.get('o/r'),[]);
});
test('queue publishes only after persistence, including reconciliation',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'event-queues-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'data.json'),seen=[];
  const queues=new Queues(file,slug=>seen.push([slug,new Queues(file).get(slug).version]));
  queues.save({'o/r':{version:1,keys:['o/r#1']}});
  await queues.reconcile(['o/r'],{completed:async()=>['o/r#1']});
  assert.deepEqual(seen,[['o/r',1],['o/r',2]]);
});
test('visibility, reconnect, coalescing and events arriving mid-read',async()=>{
  const host=new EventTarget(),sources=[],timeouts=new Set(),calls=[];
  host.document=new EventTarget();
  host.EventSource=class extends EventTarget{
    constructor(path){super();sources.push(this);this.path=path;}
    emit(kind){this.dispatchEvent(new MessageEvent('change',{data:JSON.stringify({kind})}));}
    close(){this.closed=true;}
  };
  host.setTimeout=f=>{timeouts.add(f);return f;};
  host.clearTimeout=f=>timeouts.delete(f);
  const tick=()=>{const [fn]=timeouts;assert.equal(timeouts.size,1);timeouts.delete(fn);return fn();};
  let blocker;
  const stop=watchDashboard({host,status:()=>{calls.push('status');return blocker;},queue:()=>calls.push('queue')});
  const [a]=sources;
  assert.equal(a.path,'/api/events');
  a.onopen();a.emit('agent');a.emit('services');
  await tick();
  assert.deepEqual(calls,['status','queue']);
  const gate=Promise.withResolvers();
  blocker=gate.promise;
  a.emit('prs');a.emit('prs');
  const reading=tick();
  a.emit('queue');
  assert.equal(timeouts.size,0);
  gate.resolve();await reading;await tick();
  assert.deepEqual(calls,['status','queue','status','queue']);
  a.emit('agent');
  host.document.hidden=true;
  host.document.dispatchEvent(new Event('visibilitychange'));
  assert.ok(a.closed);
  assert.equal(timeouts.size,0);
  host.document.hidden=false;
  host.document.dispatchEvent(new Event('visibilitychange'));
  a.emit('agent');
  assert.equal(timeouts.size,0);
  sources[1].onopen();await tick();
  assert.deepEqual(calls.slice(4),['status','queue']);
  stop();assert.ok(sources[1].closed);
});
